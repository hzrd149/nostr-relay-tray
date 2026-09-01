import {
  SYNC_DIRECTION,
  SYNC_JOB_STATUS,
  TSyncJob,
  TSyncJobStatus,
  isSyncJobRunning
} from '@common/sync'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { Card } from '@renderer/components/ui/card'
import { Progress } from '@renderer/components/ui/progress'
import dayjs from 'dayjs'
import { Loader2, X } from 'lucide-react'

const STATUS_LABEL: Record<TSyncJobStatus, string> = {
  [SYNC_JOB_STATUS.CONNECTING]: 'Connecting',
  [SYNC_JOB_STATUS.RECONCILING]: 'Reconciling',
  [SYNC_JOB_STATUS.TRANSFERRING]: 'Transferring',
  [SYNC_JOB_STATUS.COMPLETED]: 'Completed',
  [SYNC_JOB_STATUS.FAILED]: 'Failed',
  [SYNC_JOB_STATUS.CANCELLED]: 'Cancelled'
}

function statusVariant(status: TSyncJobStatus) {
  if (status === SYNC_JOB_STATUS.FAILED) return 'destructive' as const
  if (status === SYNC_JOB_STATUS.COMPLETED) return 'default' as const
  return 'secondary' as const
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-lg font-semibold tabular-nums">{value.toLocaleString()}</div>
    </div>
  )
}

export default function SyncJobCard({
  job,
  onCancel,
  onDismiss
}: {
  job: TSyncJob
  onCancel: () => void
  onDismiss: () => void
}): JSX.Element {
  const running = isSyncJobRunning(job.status)
  // Only count the side of the reconciliation this job actually transfers
  const total =
    (job.direction === SYNC_DIRECTION.DOWN ? 0 : job.have) +
    (job.direction === SYNC_DIRECTION.UP ? 0 : job.need)
  const transferred = job.uploaded + job.downloaded + job.failed
  const percent = total > 0 ? Math.min(100, Math.floor((transferred / total) * 100)) : 0

  return (
    <Card className="p-4 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-semibold truncate">{job.url}</div>
          <div className="text-sm text-muted-foreground">
            {job.direction} · started {dayjs(job.startedAt).format('YYYY-MM-DD HH:mm:ss')}
            {job.endedAt && ` · took ${Math.round((job.endedAt - job.startedAt) / 1000)}s`}
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Badge variant={statusVariant(job.status)}>
            {running && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
            {STATUS_LABEL[job.status]}
          </Badge>
          {running ? (
            <Button variant="destructive" size="sm" onClick={onCancel}>
              Cancel
            </Button>
          ) : (
            <Button variant="ghost" size="sm" onClick={onDismiss}>
              <X className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>

      {job.status === SYNC_JOB_STATUS.RECONCILING && (
        <div className="h-2 overflow-hidden rounded-full bg-secondary">
          <div className="h-full w-1/3 animate-pulse rounded-full bg-primary" />
        </div>
      )}
      {job.status === SYNC_JOB_STATUS.TRANSFERRING && <Progress value={percent} />}

      <div className="grid grid-cols-5 gap-2">
        <Stat label="Local" value={job.localCount} />
        <Stat label="They need" value={job.have} />
        <Stat label="We need" value={job.need} />
        <Stat label="Uploaded" value={job.uploaded} />
        <Stat label="Downloaded" value={job.downloaded} />
      </div>

      {job.failed > 0 && (
        <p className="text-sm text-muted-foreground">{job.failed} event(s) could not be synced.</p>
      )}
      {job.error && <p className="text-sm text-destructive">{job.error}</p>}
    </Card>
  )
}
