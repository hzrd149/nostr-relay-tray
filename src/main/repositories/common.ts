import { ColumnType, Generated, Selectable } from 'kysely'
import { TRuleAction } from '../../common/rule'
import { TConfigKey } from '../../common/config'
import { TSyncDirection } from '../../common/sync'

export interface IDatabase {
  rule: IRuleTable
  config: IConfigTable
  sync_relay: ISyncRelayTable
}

export interface IRuleTable {
  id: Generated<number>
  name: string
  description?: string
  action: TRuleAction
  enabled: number
  conditions: string
}
export type TRuleRow = Selectable<IRuleTable>

export interface IConfigTable {
  key: ColumnType<TConfigKey>
  value: string
}
export type TConfigRow = Selectable<IConfigTable>

export interface ISyncRelayTable {
  url: string
  direction: ColumnType<TSyncDirection>
  filter: string
  last_synced_at: number | null
  last_uploaded: number
  last_downloaded: number
}
export type TSyncRelayRow = Selectable<ISyncRelayTable>
