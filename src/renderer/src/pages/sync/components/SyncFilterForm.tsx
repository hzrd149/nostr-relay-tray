import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import { Switch } from '@renderer/components/ui/switch'
import { Textarea } from '@renderer/components/ui/textarea'
import { TSyncFilter, syncFilterSchema } from '@common/sync'
import { nip19 } from 'nostr-tools'
import { useEffect, useState } from 'react'

type SyncFilterFormProps = {
  initialFilter: TSyncFilter
  disabled?: boolean
  onChange: (filter: TSyncFilter | null, error: string | null) => void
}

/** Turns a unix timestamp into the value a datetime-local input expects */
function toDateTimeLocal(timestamp?: number) {
  if (!timestamp) return ''
  const date = new Date(timestamp * 1000)
  const offset = date.getTimezoneOffset() * 60 * 1000
  return new Date(date.getTime() - offset).toISOString().slice(0, 16)
}

function fromDateTimeLocal(value: string) {
  if (!value) return undefined
  const timestamp = new Date(value).getTime()
  return isNaN(timestamp) ? undefined : Math.floor(timestamp / 1000)
}

function parseKinds(input: string) {
  const kinds = input
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((value) => {
      const kind = Number(value)
      if (!Number.isInteger(kind) || kind < 0) throw new Error(`"${value}" is not a valid kind`)
      return kind
    })
  return kinds.length ? kinds : undefined
}

function parseAuthors(input: string) {
  const authors = input
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((value) => {
      if (/^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase()
      try {
        const { type, data } = nip19.decode(value)
        if (type === 'npub') return data as string
        if (type === 'nprofile') return (data as nip19.ProfilePointer).pubkey
      } catch {
        // fall through to the error below
      }
      throw new Error(`"${value}" is not a valid npub or public key`)
    })
  return authors.length ? authors : undefined
}

export default function SyncFilterForm({
  initialFilter,
  disabled,
  onChange
}: SyncFilterFormProps): JSX.Element {
  const [advanced, setAdvanced] = useState(false)
  const [kinds, setKinds] = useState((initialFilter.kinds ?? []).join(', '))
  const [authors, setAuthors] = useState((initialFilter.authors ?? []).join('\n'))
  const [since, setSince] = useState(toDateTimeLocal(initialFilter.since))
  const [until, setUntil] = useState(toDateTimeLocal(initialFilter.until))
  const [json, setJson] = useState(JSON.stringify(initialFilter, null, 2))
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let filter: TSyncFilter
    try {
      if (advanced) {
        const parsed = json.trim() ? JSON.parse(json) : {}
        filter = syncFilterSchema.parse(parsed)
      } else {
        filter = syncFilterSchema.parse({
          kinds: parseKinds(kinds),
          authors: parseAuthors(authors),
          since: fromDateTimeLocal(since),
          until: fromDateTimeLocal(until)
        })
      }
    } catch (e) {
      const message =
        e instanceof Error && 'issues' in e
          ? ((e as any).issues[0]?.message ?? e.message)
          : (e as Error).message
      setError(message)
      onChange(null, message)
      return
    }

    setError(null)
    onChange(filter, null)
  }, [advanced, kinds, authors, since, until, json])

  /** Carry the current filter across when switching between the two editors */
  const handleToggleAdvanced = (checked: boolean) => {
    if (checked) {
      try {
        setJson(
          JSON.stringify(
            {
              kinds: parseKinds(kinds),
              authors: parseAuthors(authors),
              since: fromDateTimeLocal(since),
              until: fromDateTimeLocal(until)
            },
            null,
            2
          )
        )
      } catch {
        // Keep whatever JSON is already there if the simple form is invalid
      }
    } else {
      try {
        const parsed = syncFilterSchema.parse(json.trim() ? JSON.parse(json) : {})
        setKinds((parsed.kinds ?? []).join(', '))
        setAuthors((parsed.authors ?? []).join('\n'))
        setSince(toDateTimeLocal(parsed.since))
        setUntil(toDateTimeLocal(parsed.until))
      } catch {
        // Keep the simple fields as they are if the JSON is invalid
      }
    }
    setAdvanced(checked)
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div>
          <Label>Filter</Label>
          <p className="text-sm text-muted-foreground">
            Leave empty to sync every event in this relay.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor="sync-advanced" className="text-sm text-muted-foreground">
            Advanced
          </Label>
          <Switch
            id="sync-advanced"
            checked={advanced}
            onCheckedChange={handleToggleAdvanced}
            disabled={disabled}
          />
        </div>
      </div>

      {advanced ? (
        <Textarea
          value={json}
          onChange={(e) => setJson(e.target.value)}
          disabled={disabled}
          rows={8}
          spellCheck={false}
          className="font-mono"
          placeholder='{ "kinds": [1], "authors": ["<hex pubkey>"] }'
        />
      ) : (
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="sync-kinds">Kinds</Label>
            <Input
              id="sync-kinds"
              value={kinds}
              onChange={(e) => setKinds(e.target.value)}
              disabled={disabled}
              placeholder="0, 1, 3, 10002"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="sync-authors">Authors</Label>
            <Textarea
              id="sync-authors"
              value={authors}
              onChange={(e) => setAuthors(e.target.value)}
              disabled={disabled}
              rows={3}
              spellCheck={false}
              placeholder="npub1... or hex public keys, one per line"
            />
          </div>
          <div className="flex gap-3">
            <div className="flex-1 space-y-1">
              <Label htmlFor="sync-since">Since</Label>
              <Input
                id="sync-since"
                type="datetime-local"
                value={since}
                onChange={(e) => setSince(e.target.value)}
                disabled={disabled}
              />
            </div>
            <div className="flex-1 space-y-1">
              <Label htmlFor="sync-until">Until</Label>
              <Input
                id="sync-until"
                type="datetime-local"
                value={until}
                onChange={(e) => setUntil(e.target.value)}
                disabled={disabled}
              />
            </div>
          </div>
        </div>
      )}

      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  )
}
