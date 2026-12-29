import type { RecordKindDirectory } from '@townsquare/contributions'
import type { RecordTypeRow, RecordTypeStore } from '@townsquare/review'
import { LocalDatabase, SqliteMap } from './database.js'

/**
 * The town's kinds of record, on the persistent volume.
 *
 * Kinds outlive the creations that introduced them (issue #7, question 18), so
 * they have to survive a restart along with the records that use them. One row
 * per kind, keyed by town and type, matching the `record_types` table in
 * `packages/db`, with `write_open` as the moderators' pause switch.
 *
 * Serves two ports: the review queue registers and grows kinds through
 * `RecordTypeStore`, and the records service reads them through
 * `RecordKindDirectory`.
 */
export class SqliteRecordTypeStore implements RecordTypeStore, RecordKindDirectory {
  private readonly rows: SqliteMap<Omit<RecordTypeRow, 'recordCount'>>

  constructor(database: LocalDatabase) {
    this.rows = new SqliteMap(database, 'recordTypes')
  }

  private key(townId: string, type: string): string {
    return `${townId} ${type}`
  }

  async list(townId: string): Promise<RecordTypeRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.townId === townId)
      .sort((a, b) => a.type.localeCompare(b.type))
      // Counting means reading every record. Nothing reads the count yet, and
      // the Postgres store answers it with one indexed query.
      .map((r) => ({ ...r, recordCount: 0 }))
  }

  async get(townId: string, type: string): Promise<RecordTypeRow | null> {
    const row = this.rows.get(this.key(townId, type))
    return row ? { ...row, recordCount: 0 } : null
  }

  async define(row: Omit<RecordTypeRow, 'recordCount' | 'writeOpen'>, _now: number): Promise<void> {
    const key = this.key(row.townId, row.type)
    // First definer wins and owns nothing; a second definition is a no-op.
    if (this.rows.has(key)) return
    this.rows.set(key, { ...row, writeOpen: true })
  }

  async extend(townId: string, type: string, schema: Record<string, unknown>, _now: number): Promise<void> {
    const key = this.key(townId, type)
    const row = this.rows.get(key)
    if (row) this.rows.set(key, { ...row, schema })
  }

  async setWriteOpen(townId: string, type: string, open: boolean): Promise<void> {
    const key = this.key(townId, type)
    const row = this.rows.get(key)
    if (row) this.rows.set(key, { ...row, writeOpen: open })
  }
}
