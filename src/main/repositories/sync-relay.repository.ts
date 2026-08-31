import { Kysely } from 'kysely'
import { SYNC_DIRECTION, TSyncFilter, TSyncRelay } from '../../common/sync'
import { IDatabase, TSyncRelayRow } from './common'

export class SyncRelayRepository {
  constructor(private readonly db: Kysely<IDatabase>) {}

  async findAll(): Promise<TSyncRelay[]> {
    const rows = await this.db
      .selectFrom('sync_relay')
      .selectAll()
      .orderBy('last_synced_at', 'desc')
      .execute()
    return rows.map((row) => this.toSyncRelay(row))
  }

  /** Creates or updates the relay entry, keeping the last used direction and filter */
  async upsert(relay: {
    url: string
    direction: TSyncRelay['direction']
    filter: TSyncFilter
  }): Promise<void> {
    await this.db
      .insertInto('sync_relay')
      .values({
        url: relay.url,
        direction: relay.direction,
        filter: JSON.stringify(relay.filter),
        last_synced_at: null,
        last_uploaded: 0,
        last_downloaded: 0
      })
      .onConflict((oc) =>
        oc.column('url').doUpdateSet({
          direction: relay.direction,
          filter: JSON.stringify(relay.filter)
        })
      )
      .execute()
  }

  /** Records the result of a finished sync job */
  async recordSync(url: string, uploaded: number, downloaded: number): Promise<void> {
    await this.db
      .updateTable('sync_relay')
      .set({
        last_synced_at: Date.now(),
        last_uploaded: uploaded,
        last_downloaded: downloaded
      })
      .where('url', '=', url)
      .execute()
  }

  async remove(url: string): Promise<void> {
    await this.db.deleteFrom('sync_relay').where('url', '=', url).execute()
  }

  private toSyncRelay(row: TSyncRelayRow): TSyncRelay {
    let filter: TSyncFilter = {}
    try {
      filter = JSON.parse(row.filter)
    } catch {
      // Fall back to a full sync if the stored filter is corrupt
    }

    return {
      url: row.url,
      direction: row.direction ?? SYNC_DIRECTION.BOTH,
      filter,
      lastSyncedAt: row.last_synced_at,
      lastUploaded: row.last_uploaded,
      lastDownloaded: row.last_downloaded
    }
  }
}
