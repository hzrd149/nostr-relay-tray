import { Client as NostrClient } from '@nostr-relay/common'
import { TSyncFilter, syncFilterSchema } from '../../common/sync'
import { Negentropy, NegentropyStorageVector } from '../lib/negentropy'

/**
 * Negentropy frame size limit for the messages we send. Must be 0 (unlimited)
 * or >= 4096. Hex encoding doubles it, so 60_000 stays well under the 256 KB
 * default `maxPayload` of the websocket server.
 */
const SERVER_FRAME_SIZE_LIMIT = 60_000
/** Refuse to build a storage vector larger than this. ~32 bytes + overhead per item */
const MAX_SYNC_EVENTS = 1_000_000
/** Matches the subscription limit of a client context */
const MAX_SESSIONS_PER_CLIENT = 20
/**
 * The vendored Negentropy implementation has no input hardening, so bound the
 * work a single message can cause by bounding its size.
 */
const MAX_MESSAGE_HEX_LENGTH = 2_097_152
const MAX_SUB_ID_LENGTH = 64
/** Drop sessions belonging to a peer that stopped reconciling */
const SESSION_IDLE_TIMEOUT = 5 * 60_000
const SESSION_SWEEP_INTERVAL = 60_000

const NEG_OPEN = 'NEG-OPEN'
const NEG_MSG = 'NEG-MSG'
const NEG_CLOSE = 'NEG-CLOSE'

export type TNegentropyMessage =
  | [typeof NEG_OPEN, ...unknown[]]
  | [typeof NEG_MSG, ...unknown[]]
  | [typeof NEG_CLOSE, ...unknown[]]

/** The part of RelayService a negentropy session needs */
export interface INegentropyEventSource {
  findEventIdsByFilter(filter: TSyncFilter): Promise<{ id: string; created_at: number }[]>
}

type TSession = {
  storage: NegentropyStorageVector | null
  /** Serializes the async work of a session so messages are processed in order */
  chain: Promise<void>
  lastActivityAt: number
}

/**
 * Returns the message if it is a NIP-77 negentropy frame, otherwise null.
 * Handles both transports: the websocket server passes raw data, while the
 * proxy connector passes an already parsed array.
 */
export function parseNegentropyMessage(data: unknown): TNegentropyMessage | null {
  let message: unknown = data

  if (!Array.isArray(message)) {
    if (data instanceof ArrayBuffer) {
      message = Buffer.from(data)
    }
    if (!Buffer.isBuffer(message)) return null

    // Cheap check before paying for a full parse of every incoming event
    if (!message.subarray(0, 32).toString().includes('NEG-')) return null

    try {
      message = JSON.parse(message.toString())
    } catch {
      return null
    }
    if (!Array.isArray(message)) return null
  }

  const type = message[0]
  if (type !== NEG_OPEN && type !== NEG_MSG && type !== NEG_CLOSE) return null
  return message as TNegentropyMessage
}

/**
 * Serves the relay side of NIP-77 negentropy syncing: it answers NEG-OPEN with
 * a reconciliation of the local event set, and keeps answering NEG-MSG until
 * the initiator is satisfied and sends NEG-CLOSE.
 */
export class NegentropyServerService {
  private sessions = new Map<NostrClient, Map<string, TSession>>()
  private sweepInterval: NodeJS.Timeout | null = null

  constructor(private readonly source: INegentropyEventSource) {
    this.sweepInterval = setInterval(() => this.sweepIdleSessions(), SESSION_SWEEP_INTERVAL)
    this.sweepInterval.unref?.()
  }

  handleMessage(client: NostrClient, message: TNegentropyMessage): void {
    const subId = message[1]
    if (typeof subId !== 'string' || subId.length === 0 || subId.length > MAX_SUB_ID_LENGTH) {
      // Without a usable subscription id there is nothing to address a NEG-ERR to
      return this.send(client, ['NOTICE', 'ERROR: negentropy error: invalid subscription id'])
    }

    switch (message[0]) {
      case NEG_OPEN:
        return this.handleOpen(client, subId, message[2], message[3])
      case NEG_MSG:
        return this.handleNegMessage(client, subId, message[2])
      case NEG_CLOSE:
        return this.closeSession(client, subId)
    }
  }

  /** Drops every session of a client that went away */
  handleDisconnect(client: NostrClient): void {
    this.sessions.delete(client)
  }

  /** Drops every session, e.g. because the websocket server is restarting */
  clearSessions(): void {
    this.sessions.clear()
  }

  destroy(): void {
    if (this.sweepInterval) {
      clearInterval(this.sweepInterval)
      this.sweepInterval = null
    }
    this.sessions.clear()
  }

  private handleOpen(client: NostrClient, subId: string, rawFilter: unknown, payload: unknown) {
    if (typeof payload !== 'string' || payload.length > MAX_MESSAGE_HEX_LENGTH) {
      return this.sendError(client, subId, 'error: invalid initial message')
    }

    const filter = this.parseFilter(rawFilter)
    if (typeof filter === 'string') {
      return this.sendError(client, subId, filter)
    }

    const clientSessions = this.getClientSessions(client)
    // Re-opening the same subscription id replaces the previous session
    if (!clientSessions.has(subId) && clientSessions.size >= MAX_SESSIONS_PER_CLIENT) {
      return this.sendError(client, subId, 'blocked: too many concurrent NEG sessions')
    }

    const session: TSession = {
      storage: null,
      chain: Promise.resolve(),
      lastActivityAt: Date.now()
    }
    clientSessions.set(subId, session)

    this.enqueue(client, subId, session, async () => {
      let events: { id: string; created_at: number }[]
      try {
        events = await this.source.findEventIdsByFilter(filter)
      } catch {
        this.closeSession(client, subId)
        return this.sendError(client, subId, 'error: failed to query events')
      }

      if (events.length > MAX_SYNC_EVENTS) {
        this.closeSession(client, subId)
        return this.sendError(client, subId, 'blocked: too many query results')
      }

      const storage = new NegentropyStorageVector()
      for (const event of events) storage.insert(event.created_at, event.id)
      storage.seal()
      session.storage = storage

      await this.reconcile(client, subId, session, payload)
    })
  }

  private handleNegMessage(client: NostrClient, subId: string, payload: unknown) {
    if (typeof payload !== 'string' || payload.length > MAX_MESSAGE_HEX_LENGTH) {
      return this.sendError(client, subId, 'error: invalid message')
    }

    const session = this.sessions.get(client)?.get(subId)
    if (!session) {
      return this.sendError(client, subId, 'closed: unknown subscription handle')
    }

    this.enqueue(client, subId, session, () => this.reconcile(client, subId, session, payload))
  }

  private async reconcile(
    client: NostrClient,
    subId: string,
    session: TSession,
    payload: string
  ): Promise<void> {
    // The session may have been closed while it was waiting in the chain
    if (!session.storage || this.sessions.get(client)?.get(subId) !== session) return

    // A responder never calls initiate(), so `have` and `need` are always empty
    // and the reply is never null - even the bare version byte gets sent back.
    const negentropy = new Negentropy(session.storage, SERVER_FRAME_SIZE_LIMIT)
    const [reply] = await negentropy.reconcile<string>(payload)
    if (this.sessions.get(client)?.get(subId) !== session) return

    session.lastActivityAt = Date.now()
    this.send(client, [NEG_MSG, subId, reply])
  }

  /**
   * Appends work to the session's chain so a NEG-MSG arriving while the
   * storage vector is still being built is processed after it, not during.
   */
  private enqueue(
    client: NostrClient,
    subId: string,
    session: TSession,
    task: () => Promise<void>
  ) {
    session.chain = session.chain.then(task).catch(() => {
      // A malformed message leaves the protocol state unusable
      this.closeSession(client, subId)
      this.sendError(client, subId, 'PROTOCOL-ERROR')
    })
  }

  /** Returns the parsed filter, or an error message to send back */
  private parseFilter(rawFilter: unknown): TSyncFilter | string {
    if (typeof rawFilter !== 'object' || rawFilter === null || Array.isArray(rawFilter)) {
      return 'error: negentropy filter must be an object'
    }
    if ('search' in rawFilter) {
      return 'error: negentropy filters do not support search'
    }

    // `limit` is meaningless for reconciliation, but clients still send it
    const filter = { ...(rawFilter as Record<string, unknown>) }
    delete filter.limit

    const parsed = syncFilterSchema.safeParse(filter)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const path = issue.path.length ? `${issue.path.join('.')}: ` : ''
      return `error: invalid filter. ${path}${issue.message}`
    }
    return parsed.data
  }

  private getClientSessions(client: NostrClient): Map<string, TSession> {
    let clientSessions = this.sessions.get(client)
    if (!clientSessions) {
      clientSessions = new Map()
      this.sessions.set(client, clientSessions)
    }
    return clientSessions
  }

  private closeSession(client: NostrClient, subId: string) {
    const clientSessions = this.sessions.get(client)
    if (!clientSessions) return
    clientSessions.delete(subId)
    if (clientSessions.size === 0) {
      this.sessions.delete(client)
    }
  }

  private sweepIdleSessions() {
    const deadline = Date.now() - SESSION_IDLE_TIMEOUT
    for (const [client, clientSessions] of this.sessions) {
      for (const [subId, session] of clientSessions) {
        if (session.lastActivityAt < deadline) {
          clientSessions.delete(subId)
        }
      }
      if (clientSessions.size === 0) {
        this.sessions.delete(client)
      }
    }
  }

  private sendError(client: NostrClient, subId: string, message: string) {
    this.send(client, ['NEG-ERR', subId, message])
  }

  private send(client: NostrClient, message: unknown[]) {
    if (client.readyState !== 1) return
    client.send(JSON.stringify(message))
  }
}
