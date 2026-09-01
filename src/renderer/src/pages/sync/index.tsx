import {
  SYNC_DIRECTION,
  TSyncDirection,
  TSyncFilter,
  TSyncJob,
  TSyncRelay,
  isSyncJobRunning
} from '@common/sync'
import { Button } from '@renderer/components/ui/button'
import { Card } from '@renderer/components/ui/card'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@renderer/components/ui/radio-group'
import { Separator } from '@renderer/components/ui/separator'
import dayjs from 'dayjs'
import { RefreshCw, Trash } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import SyncFilterForm from './components/SyncFilterForm'
import SyncJobCard from './components/SyncJobCard'

const DIRECTION_LABEL: Record<TSyncDirection, string> = {
  [SYNC_DIRECTION.BOTH]: 'Both',
  [SYNC_DIRECTION.DOWN]: 'Download only',
  [SYNC_DIRECTION.UP]: 'Upload only'
}

export default function Sync(): JSX.Element {
  const [job, setJob] = useState<TSyncJob | null>(null)
  const [dismissedJobId, setDismissedJobId] = useState<string | null>(null)
  const [relays, setRelays] = useState<TSyncRelay[]>([])

  const [url, setUrl] = useState('')
  const [direction, setDirection] = useState<TSyncDirection>(SYNC_DIRECTION.BOTH)
  const [filter, setFilter] = useState<TSyncFilter | null>({})
  const [filterError, setFilterError] = useState<string | null>(null)
  // Remounts the filter form when a recent relay is loaded into it
  const [formKey, setFormKey] = useState(0)
  const [initialFilter, setInitialFilter] = useState<TSyncFilter>({})
  const [startError, setStartError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)

  const loadRelays = useCallback(async () => {
    setRelays(await window.api.sync.listRelays())
  }, [])

  // Pick up a job that is already running, so closing and reopening the
  // window still shows its progress
  useEffect(() => {
    window.api.sync.getCurrentJob().then(setJob)
    loadRelays()

    const listener = (_: Electron.IpcRendererEvent, update: TSyncJob) => {
      setJob(update)
      if (!isSyncJobRunning(update.status)) loadRelays()
    }
    window.api.sync.onUpdate(listener)
    return () => window.api.sync.removeUpdateListener(listener)
  }, [loadRelays])

  const running = !!job && isSyncJobRunning(job.status)

  const handleStart = async () => {
    if (!filter) return
    setStarting(true)
    setStartError(null)
    const result = await window.api.sync.start(url, direction, filter)
    if (!result.success) setStartError(result.error ?? 'Failed to start the sync')
    else setDismissedJobId(null)
    setStarting(false)
  }

  const handleLoadRelay = (relay: TSyncRelay) => {
    setUrl(relay.url)
    setDirection(relay.direction)
    setInitialFilter(relay.filter)
    setFormKey((key) => key + 1)
  }

  const handleRemoveRelay = async (relayUrl: string) => {
    await window.api.sync.removeRelay(relayUrl)
    await loadRelays()
  }

  return (
    <div className="space-y-4">
      {job && job.id !== dismissedJobId && (
        <SyncJobCard
          job={job}
          onCancel={() => window.api.sync.cancel()}
          onDismiss={() => setDismissedJobId(job.id)}
        />
      )}

      <Card className="p-4 space-y-4">
        <div className="space-y-1">
          <Label htmlFor="sync-url">Relay</Label>
          <Input
            id="sync-url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            disabled={running}
            placeholder="wss://relay.example.com"
          />
          <p className="text-sm text-muted-foreground">
            The relay must support NIP-77 negentropy syncing.
          </p>
        </div>

        <div className="space-y-2">
          <Label>Direction</Label>
          <RadioGroup
            value={direction}
            onValueChange={(value) => setDirection(value as TSyncDirection)}
            disabled={running}
            className="flex gap-4"
          >
            {Object.values(SYNC_DIRECTION).map((value) => (
              <div key={value} className="flex items-center gap-2">
                <RadioGroupItem value={value} id={`sync-direction-${value}`} />
                <Label htmlFor={`sync-direction-${value}`} className="font-normal">
                  {DIRECTION_LABEL[value]}
                </Label>
              </div>
            ))}
          </RadioGroup>
        </div>

        <Separator />

        <SyncFilterForm
          key={formKey}
          initialFilter={initialFilter}
          disabled={running}
          onChange={(newFilter, error) => {
            setFilter(newFilter)
            setFilterError(error)
          }}
        />

        {startError && <p className="text-sm text-destructive">{startError}</p>}

        <div className="flex justify-end">
          <Button onClick={handleStart} disabled={running || starting || !!filterError || !url}>
            <RefreshCw />
            Start sync
          </Button>
        </div>
      </Card>

      <Card className="p-4 space-y-2">
        <div className="font-semibold">Recent relays</div>
        {relays.length === 0 ? (
          <p className="text-sm text-muted-foreground">Relays you sync with will show up here.</p>
        ) : (
          <div className="divide-y">
            {relays.map((relay) => (
              <div key={relay.url} className="flex items-center justify-between gap-2 py-2">
                <div className="min-w-0">
                  <div className="truncate">{relay.url}</div>
                  <div className="text-sm text-muted-foreground">
                    {relay.lastSyncedAt
                      ? `synced ${dayjs(relay.lastSyncedAt).format('YYYY-MM-DD HH:mm')} · ↑${relay.lastUploaded} ↓${relay.lastDownloaded}`
                      : 'never synced'}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Button variant="outline" size="sm" onClick={() => handleLoadRelay(relay)}>
                    Sync again
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => handleRemoveRelay(relay.url)}
                    disabled={running && job?.url === relay.url}
                  >
                    <Trash className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  )
}
