import { z } from 'zod'

export const SYNC_DIRECTION = {
  DOWN: 'down',
  UP: 'up',
  BOTH: 'both'
} as const
export type TSyncDirection = (typeof SYNC_DIRECTION)[keyof typeof SYNC_DIRECTION]

export const SYNC_JOB_STATUS = {
  CONNECTING: 'connecting',
  RECONCILING: 'reconciling',
  TRANSFERRING: 'transferring',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled'
} as const
export type TSyncJobStatus = (typeof SYNC_JOB_STATUS)[keyof typeof SYNC_JOB_STATUS]

export function isSyncJobRunning(status: TSyncJobStatus) {
  return (
    status === SYNC_JOB_STATUS.CONNECTING ||
    status === SYNC_JOB_STATUS.RECONCILING ||
    status === SYNC_JOB_STATUS.TRANSFERRING
  )
}

const hex64 = z.string().regex(/^[0-9a-f]{64}$/, 'must be a 64 character hex string')

/**
 * The subset of NIP-01 filter fields supported by a sync job. Generic tag
 * filters (`#e`, `#p`, ...) are allowed through the catchall.
 */
export const syncFilterSchema = z
  .object({
    ids: z.array(hex64).nonempty().optional(),
    authors: z.array(hex64).nonempty().optional(),
    kinds: z.array(z.number().int().min(0)).nonempty().optional(),
    since: z.number().int().min(0).optional(),
    until: z.number().int().min(0).optional()
  })
  .catchall(z.array(z.string()))
  .refine(
    (filter) =>
      Object.keys(filter).every(
        (key) =>
          ['ids', 'authors', 'kinds', 'since', 'until'].includes(key) || /^#[a-zA-Z]$/.test(key)
      ),
    { message: 'Unknown filter field. Generic tag filters must look like "#e"' }
  )
  .refine((filter) => !filter.since || !filter.until || filter.since <= filter.until, {
    message: '"since" must be before "until"'
  })

export type TSyncFilter = z.infer<typeof syncFilterSchema>

export type TSyncJob = {
  id: string
  url: string
  direction: TSyncDirection
  filter: TSyncFilter
  status: TSyncJobStatus
  startedAt: number
  endedAt?: number
  /** number of local events matching the filter */
  localCount: number
  /** ids discovered that we have and the remote needs */
  have: number
  /** ids discovered that the remote has and we need */
  need: number
  uploaded: number
  downloaded: number
  /** uploads rejected by the remote, or downloaded events that failed validation */
  failed: number
  error?: string
}

export type TSyncRelay = {
  url: string
  direction: TSyncDirection
  filter: TSyncFilter
  lastSyncedAt: number | null
  lastUploaded: number
  lastDownloaded: number
}

/** Normalizes a relay url, throws if it is not a valid websocket url */
export function normalizeRelayUrl(input: string) {
  const trimmed = input.trim()
  if (!trimmed) throw new Error('Relay URL is required')

  // Accept a bare host, and be forgiving about a pasted http(s) url
  const scheme = trimmed.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1].toLowerCase()
  let withProtocol: string
  if (!scheme) withProtocol = `wss://${trimmed}`
  else if (scheme === 'ws' || scheme === 'wss') withProtocol = trimmed
  else if (scheme === 'http') withProtocol = trimmed.replace(/^http:\/\//i, 'ws://')
  else if (scheme === 'https') withProtocol = trimmed.replace(/^https:\/\//i, 'wss://')
  else throw new Error('Relay URL must start with ws:// or wss://')

  let url: URL
  try {
    url = new URL(withProtocol)
  } catch {
    throw new Error(`"${input}" is not a valid relay URL`)
  }

  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error('Relay URL must start with ws:// or wss://')
  }

  // Normalize through URL so the same relay is never stored twice, then drop
  // the trailing slash URL adds back for an empty path
  return url.toString().replace(/\/$/, '')
}
