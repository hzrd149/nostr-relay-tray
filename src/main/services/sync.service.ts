import { ipcMain } from 'electron'
import { WebSocket } from 'ws'
import { RawData } from '@nostr-relay/validator'
import {
  SYNC_DIRECTION,
  SYNC_JOB_STATUS,
  TSyncDirection,
  TSyncFilter,
  TSyncJob,
  TSyncJobStatus,
  isSyncJobRunning,
  normalizeRelayUrl,
  syncFilterSchema
} from '../../common/sync'
import { Negentropy, NegentropyStorageVector } from '../lib/negentropy'
import { SyncRelayRepository } from '../repositories/sync-relay.repository'
import { TSendToRenderer } from '../types'
import { RelayService } from './relay.service'
import { getAgent } from '../utils'

/** Negentropy frame size limit. Must be 0 (unlimited) or >= 4096 */
const FRAME_SIZE_LIMIT = 60_000
/** Refuse to build a storage vector larger than this. ~32 bytes + overhead per item */
const MAX_LOCAL_EVENTS = 1_000_000
/** Refuse a peer that keeps feeding us new ids forever */
const MAX_SYNC_IDS = 5_000_000
/** How many EVENT messages may be awaiting an OK at once */
const MAX_UPLOAD_IN_FLIGHT = 50
/** How many ids to request per REQ */
const DOWNLOAD_BATCH_SIZE = 50
const CONNECT_TIMEOUT = 10_000
/** Fail the job if the relay says nothing for this long */
const IDLE_TIMEOUT = 60_000
const UPDATE_THROTTLE = 250

const NEG_SUB_ID = 'sync'
const REQ_SUB_ID = 'sync-download'

export class SyncService {
  private job: TSyncJob | null = null
  private ws: WebSocket | null = null
  /** The last websocket error, so a close can report why it happened */
  private socketError: string | null = null

  private negentropy: Negentropy | null = null
  private reconcileDone = false
  /** Serializes the async reconcile calls so messages are processed in order */
  private reconcileChain: Promise<void> = Promise.resolve()

  private haveQueue: string[] = []
  private needQueue: string[] = []
  private seenIds = new Set<string>()
  private uploadInFlight = new Set<string>()
  private uploading = false
  private downloadInFlight = false
  private downloadBatch: RawData[] = []
  private persisting = false

  private idleTimer: NodeJS.Timeout | null = null
  private lastUpdateSentAt = 0
  private updateTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly relay: RelayService,
    private readonly syncRelayRepository: SyncRelayRepository,
    private readonly sendToRenderer: TSendToRenderer
  ) {}

  async init() {
    ipcMain.handle('sync:start', (_, url: string, direction: TSyncDirection, filter: unknown) =>
      this.start(url, direction, filter)
    )
    ipcMain.handle('sync:cancel', () => this.cancel())
    ipcMain.handle('sync:getCurrentJob', () => this.job)
    ipcMain.handle('sync:listRelays', () => this.syncRelayRepository.findAll())
    ipcMain.handle('sync:removeRelay', (_, url: string) => this.syncRelayRepository.remove(url))
  }

  /** Aborts a running job, used when the app is quitting */
  destroy() {
    if (this.job && isSyncJobRunning(this.job.status)) {
      this.finish(SYNC_JOB_STATUS.CANCELLED)
    }
  }

  private async start(
    rawUrl: string,
    direction: TSyncDirection,
    rawFilter: unknown
  ): Promise<{ success: boolean; error?: string }> {
    if (this.job && isSyncJobRunning(this.job.status)) {
      return { success: false, error: 'A sync job is already running' }
    }

    let url: string
    try {
      url = normalizeRelayUrl(rawUrl)
    } catch (error) {
      return { success: false, error: (error as Error).message }
    }

    const parsed = syncFilterSchema.safeParse(rawFilter ?? {})
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const path = issue.path.length ? `${issue.path.join('.')}: ` : ''
      return { success: false, error: `Invalid filter. ${path}${issue.message}` }
    }
    const filter: TSyncFilter = parsed.data

    if (!Object.values(SYNC_DIRECTION).includes(direction)) {
      return { success: false, error: `Unknown sync direction "${direction}"` }
    }

    this.resetState()
    this.job = {
      id: Date.now().toString(36),
      url,
      direction,
      filter,
      status: SYNC_JOB_STATUS.CONNECTING,
      startedAt: Date.now(),
      localCount: 0,
      have: 0,
      need: 0,
      uploaded: 0,
      downloaded: 0,
      failed: 0
    }
    this.sendUpdate(true)

    await this.syncRelayRepository.upsert({ url, direction, filter })

    // Run the job in the background so the renderer gets an immediate answer
    this.run().catch((error) => this.finish(SYNC_JOB_STATUS.FAILED, (error as Error).message))

    return { success: true }
  }

  private async run() {
    const job = this.job
    if (!job) return

    const unsupportedReason = await this.checkNip77Support(job.url)
    if (unsupportedReason) return this.finish(SYNC_JOB_STATUS.FAILED, unsupportedReason)
    if (this.job !== job) return

    // Build the local storage vector
    const localEvents = await this.relay.findEventIdsByFilter(job.filter)
    if (this.job !== job) return

    if (localEvents.length > MAX_LOCAL_EVENTS) {
      return this.finish(
        SYNC_JOB_STATUS.FAILED,
        `${localEvents.length.toLocaleString()} local events match this filter (limit is ${MAX_LOCAL_EVENTS.toLocaleString()}). Narrow the filter and try again.`
      )
    }

    const storage = new NegentropyStorageVector()
    for (const event of localEvents) storage.insert(event.created_at, event.id)
    storage.seal()

    job.localCount = localEvents.length
    this.negentropy = new Negentropy(storage, FRAME_SIZE_LIMIT)
    const initialMessage = await this.negentropy.initiate<string>()
    if (this.job !== job) return

    await this.connect(job.url)
    if (this.job !== job) return

    this.setStatus(SYNC_JOB_STATUS.RECONCILING)
    this.send(['NEG-OPEN', NEG_SUB_ID, job.filter, initialMessage])
  }

  /**
   * Reads the relay's NIP-11 document. Returns an error message if the relay
   * explicitly advertises its supported NIPs and 77 is not among them.
   */
  private async checkNip77Support(url: string): Promise<string | null> {
    const httpUrl = url.replace(/^ws/, 'http')
    try {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 5_000)
      const response = await fetch(httpUrl, {
        headers: { Accept: 'application/nostr+json' },
        signal: controller.signal
      })
      clearTimeout(timeout)
      if (!response.ok) return null

      const info = (await response.json()) as { supported_nips?: unknown }
      if (!Array.isArray(info.supported_nips)) return null
      if (info.supported_nips.includes(77)) return null

      return 'This relay does not support NIP-77 negentropy syncing.'
    } catch {
      // No NIP-11 document, or it could not be read. Try the sync anyway.
      return null
    }
  }

  private connect(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      getAgent(url)
        .then((agent) => {
          const ws = new WebSocket(url, { agent })
          this.ws = ws

          const timeout = setTimeout(() => {
            ws.close()
            reject(new Error('Timed out connecting to the relay'))
          }, CONNECT_TIMEOUT)

          ws.on('open', () => {
            clearTimeout(timeout)
            this.touch()
            resolve()
          })
          ws.on('message', (data) => this.handleMessage(data.toString()))
          ws.on('error', (error) => {
            clearTimeout(timeout)
            this.socketError = error.message
            reject(error)
          })
          ws.on('close', () => {
            clearTimeout(timeout)
            if (this.ws !== ws) return
            if (this.job && isSyncJobRunning(this.job.status)) {
              this.finish(
                SYNC_JOB_STATUS.FAILED,
                this.socketError ?? 'The relay closed the connection'
              )
            }
          })
        })
        .catch(reject)
    })
  }

  private handleMessage(raw: string) {
    if (!this.job || !isSyncJobRunning(this.job.status)) return
    this.touch()

    let message: unknown[]
    try {
      message = JSON.parse(raw)
      if (!Array.isArray(message)) return
    } catch {
      return
    }

    switch (message[0]) {
      case 'NEG-MSG':
        if (message[1] !== NEG_SUB_ID) return
        this.queueReconcile(message[2] as string)
        break
      case 'NEG-ERR':
        if (message[1] !== NEG_SUB_ID) return
        this.finish(SYNC_JOB_STATUS.FAILED, `Relay rejected the sync: ${message[2]}`)
        break
      case 'OK':
        this.handleOk(message[1] as string, message[2] as boolean)
        break
      case 'EVENT':
        if (message[1] !== REQ_SUB_ID) return
        this.downloadBatch.push(message[2] as RawData)
        break
      case 'EOSE':
        if (message[1] !== REQ_SUB_ID) return
        this.flushDownloadBatch()
        break
      case 'CLOSED':
        if (message[1] !== REQ_SUB_ID) return
        this.finish(SYNC_JOB_STATUS.FAILED, `Relay closed the download: ${message[2]}`)
        break
    }
  }

  /** Reconcile is async, so process the relay's messages one at a time */
  private queueReconcile(hexMessage: string) {
    this.reconcileChain = this.reconcileChain
      .then(() => this.reconcile(hexMessage))
      .catch((error) => this.finish(SYNC_JOB_STATUS.FAILED, (error as Error).message))
  }

  private async reconcile(hexMessage: string) {
    const job = this.job
    if (!job || !this.negentropy || !isSyncJobRunning(job.status)) return

    const [nextMessage, have, need] = await this.negentropy.reconcile<string>(hexMessage)
    if (this.job !== job) return

    if (this.seenIds.size + have.length + need.length > MAX_SYNC_IDS) {
      return this.finish(SYNC_JOB_STATUS.FAILED, 'The relay returned too many event ids')
    }

    if (job.direction !== SYNC_DIRECTION.DOWN) {
      for (const id of have) {
        if (this.seenIds.has(id)) continue
        this.seenIds.add(id)
        this.haveQueue.push(id)
        job.have++
      }
    } else {
      job.have += have.length
    }

    if (job.direction !== SYNC_DIRECTION.UP) {
      for (const id of need) {
        if (this.seenIds.has(id)) continue
        this.seenIds.add(id)
        this.needQueue.push(id)
        job.need++
      }
    } else {
      job.need += need.length
    }

    if (nextMessage === null) {
      this.reconcileDone = true
      this.send(['NEG-CLOSE', NEG_SUB_ID])
      this.setStatus(SYNC_JOB_STATUS.TRANSFERRING)
    } else {
      this.send(['NEG-MSG', NEG_SUB_ID, nextMessage])
    }

    this.sendUpdate()
    this.pump()
  }

  private handleOk(eventId: string, ok: boolean) {
    if (!this.job || !this.uploadInFlight.has(eventId)) return
    this.uploadInFlight.delete(eventId)
    if (ok) this.job.uploaded++
    else this.job.failed++
    this.sendUpdate()
    this.pump()
  }

  /** Starts any transfers that can run right now, or finishes the job */
  private pump() {
    const job = this.job
    if (!job || !isSyncJobRunning(job.status)) return

    this.pumpUploads()
    this.pumpDownloads()

    if (
      this.reconcileDone &&
      this.haveQueue.length === 0 &&
      this.needQueue.length === 0 &&
      this.uploadInFlight.size === 0 &&
      !this.uploading &&
      !this.downloadInFlight &&
      !this.persisting
    ) {
      this.finish(SYNC_JOB_STATUS.COMPLETED)
    }
  }

  private pumpUploads() {
    const job = this.job
    if (!job || this.uploading) return
    if (job.direction === SYNC_DIRECTION.DOWN) return

    const capacity = MAX_UPLOAD_IN_FLIGHT - this.uploadInFlight.size
    if (capacity <= 0 || this.haveQueue.length === 0) return

    const ids = this.haveQueue.splice(0, capacity)
    this.uploading = true
    this.relay
      .getEventsByIds(ids)
      .then((events) => {
        if (this.job !== job || !isSyncJobRunning(job.status)) return

        const found = new Set(events.map((event) => event.id))
        // Events that vanished between building the vector and uploading
        job.failed += ids.filter((id) => !found.has(id)).length

        for (const event of events) {
          this.uploadInFlight.add(event.id)
          this.send(['EVENT', event])
        }
      })
      .catch(() => {
        job.failed += ids.length
      })
      .finally(() => {
        this.uploading = false
        if (this.job === job) {
          this.sendUpdate()
          this.pump()
        }
      })
  }

  private pumpDownloads() {
    const job = this.job
    if (!job || this.downloadInFlight) return
    if (job.direction === SYNC_DIRECTION.UP) return
    if (this.needQueue.length === 0) return

    const ids = this.needQueue.splice(0, DOWNLOAD_BATCH_SIZE)
    this.downloadInFlight = true
    this.downloadBatch = []
    this.send(['REQ', REQ_SUB_ID, { ids, limit: ids.length }])
  }

  private flushDownloadBatch() {
    const job = this.job
    if (!job) return

    const events = this.downloadBatch
    this.downloadBatch = []
    this.downloadInFlight = false
    this.send(['CLOSE', REQ_SUB_ID])

    this.persisting = true
    this.persistEvents(events)
      .catch(() => {})
      .finally(() => {
        this.persisting = false
        if (this.job === job) {
          this.sendUpdate()
          this.pump()
        }
      })
  }

  private async persistEvents(events: RawData[]) {
    const job = this.job
    if (!job) return

    for (const event of events) {
      if (this.job !== job) return
      try {
        await this.relay.saveEvent(event)
        job.downloaded++
      } catch {
        // Invalid signature, wrong id, or rejected by the validator
        job.failed++
      }
    }
  }

  private cancel() {
    if (!this.job || !isSyncJobRunning(this.job.status)) return false
    this.finish(SYNC_JOB_STATUS.CANCELLED)
    return true
  }

  private finish(status: TSyncJobStatus, error?: string) {
    const job = this.job
    if (!job || !isSyncJobRunning(job.status)) return

    job.status = status
    job.endedAt = Date.now()
    if (error) job.error = error

    this.closeSocket()
    this.clearIdleTimer()

    if (status === SYNC_JOB_STATUS.COMPLETED) {
      this.syncRelayRepository
        .recordSync(job.url, job.uploaded, job.downloaded)
        .catch((err) => console.error('failed to record sync', err))
    }

    this.sendUpdate(true)
  }

  private setStatus(status: TSyncJobStatus) {
    if (!this.job) return
    this.job.status = status
    this.sendUpdate(true)
  }

  private send(message: unknown[]) {
    if (this.ws?.readyState !== WebSocket.OPEN) return
    this.ws.send(JSON.stringify(message))
  }

  private closeSocket() {
    const ws = this.ws
    this.ws = null
    if (!ws) return
    ws.removeAllListeners()
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close()
  }

  private resetState() {
    this.closeSocket()
    this.clearIdleTimer()
    this.socketError = null
    this.negentropy = null
    this.reconcileDone = false
    this.reconcileChain = Promise.resolve()
    this.haveQueue = []
    this.needQueue = []
    this.seenIds = new Set()
    this.uploadInFlight = new Set()
    this.uploading = false
    this.downloadInFlight = false
    this.downloadBatch = []
    this.persisting = false
  }

  /** Resets the idle watchdog. The relay going quiet must not hang the job forever */
  private touch() {
    this.clearIdleTimer()
    this.idleTimer = setTimeout(() => {
      if (!this.job || !isSyncJobRunning(this.job.status)) return
      if (this.reconcileDone) {
        // Reconciliation succeeded, so keep whatever was transferred
        this.finish(SYNC_JOB_STATUS.COMPLETED)
      } else {
        this.finish(SYNC_JOB_STATUS.FAILED, 'The relay stopped responding')
      }
    }, IDLE_TIMEOUT)
  }

  private clearIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private sendUpdate(force = false) {
    if (!this.job) return

    if (this.updateTimer) {
      clearTimeout(this.updateTimer)
      this.updateTimer = null
    }

    const elapsed = Date.now() - this.lastUpdateSentAt
    if (!force && elapsed < UPDATE_THROTTLE) {
      this.updateTimer = setTimeout(() => this.sendUpdate(true), UPDATE_THROTTLE - elapsed)
      return
    }

    this.lastUpdateSentAt = Date.now()
    this.sendToRenderer('sync:update', { ...this.job })
  }
}
