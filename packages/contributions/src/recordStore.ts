/**
 * The record store, written once over any synchronous key-value map.
 *
 * The memory store (tests, the MCP process) and the SQLite store (the API's
 * persistent volume) used to be two copies of the same loops. Both hold rows in
 * something with `get`, `set` and `values`, so the logic lives here and each
 * backend supplies only its map and its transaction. The Postgres store will be
 * real SQL against `packages/db`'s `records` and `record_versions`; it
 * implements the same `RecordStore` interface and is held to the same tests.
 *
 * Every write that touches both a record and its history runs inside one
 * `transaction` call, and the version check for `expectedVersion` happens
 * inside it too, so two edits cannot both start from version 3 and both land.
 */

import { randomUUID } from 'node:crypto'
import {
  VersionConflictError,
  type NewRecord,
  type NewVersion,
  type RecordFlag,
  type RecordPageQuery,
  type RecordStore,
  type RecordVersion,
  type TownRecord,
} from './model.js'

/** The slice of `Map` (and of `SqliteMap`) this store needs. */
export interface SyncKeyValue<T> {
  get(key: string): T | undefined
  set(key: string, value: T): unknown
  values(): Iterable<T>
}

export interface KeyedRecordStoreOptions {
  records: SyncKeyValue<TownRecord>
  history: SyncKeyValue<RecordVersion[]>
  /** Runs `write` atomically. The callback is synchronous by contract. */
  transaction?: <T>(write: () => T) => T
}

export class KeyedRecordStore implements RecordStore {
  private readonly records: SyncKeyValue<TownRecord>
  private readonly history: SyncKeyValue<RecordVersion[]>
  private readonly transaction: <T>(write: () => T) => T

  constructor(opts: KeyedRecordStoreOptions) {
    this.records = opts.records
    this.history = opts.history
    this.transaction = opts.transaction ?? ((write) => write())
  }

  async byId(id: string): Promise<TownRecord | null> {
    const row = this.records.get(id)
    return row ? clone(row) : null
  }

  async bySourceRef(townId: string, sourceRef: string): Promise<TownRecord | null> {
    for (const row of this.records.values()) {
      if (row.townId === townId && row.sourceRef === sourceRef) return clone(row)
    }
    return null
  }

  async create(
    input: NewRecord,
    now: number,
  ): Promise<{ record: TownRecord; version: RecordVersion }> {
    const record: TownRecord = {
      id: randomUUID(),
      townId: input.townId,
      type: input.type,
      data: input.data,
      currentVersion: 1,
      status: 'active',
      flag: null,
      sourceRef: input.sourceRef,
      createdAt: now,
      updatedAt: now,
    }
    const version: RecordVersion = {
      id: randomUUID(),
      recordId: record.id,
      version: 1,
      data: input.data,
      author: input.author,
      revertedFrom: null,
      contributionId: input.contributionId,
      status: 'active',
      note: null,
      createdAt: now,
    }
    this.transaction(() => {
      this.records.set(record.id, record)
      this.history.set(record.id, [version])
    })
    return { record: clone(record), version: { ...version } }
  }

  async addVersion(recordId: string, input: NewVersion, now: number): Promise<RecordVersion> {
    return this.transaction(() => {
      const record = this.records.get(recordId)
      if (!record) throw new Error(`no record ${recordId}`)
      if (input.expectedVersion !== undefined && input.expectedVersion !== record.currentVersion) {
        throw new VersionConflictError(recordId, input.expectedVersion, record.currentVersion)
      }
      const versions = this.history.get(recordId) ?? []
      const status = input.status ?? record.status

      const version: RecordVersion = {
        id: randomUUID(),
        recordId,
        version: record.currentVersion + 1,
        data: input.data,
        author: input.author,
        revertedFrom: input.revertedFrom,
        contributionId: input.contributionId,
        status,
        note: input.note ?? null,
        createdAt: now,
      }
      // Appended. The one before it stays exactly where it is, which is the
      // difference between a history and a current value with a rumour attached.
      versions.push(version)
      this.history.set(recordId, versions)
      this.records.set(recordId, {
        ...record,
        data: input.data,
        status,
        currentVersion: version.version,
        updatedAt: now,
      })
      return { ...version }
    })
  }

  async versions(recordId: string): Promise<RecordVersion[]> {
    return (this.history.get(recordId) ?? []).map((v) => ({ ...v }))
  }

  async list(townId: string, type: string): Promise<TownRecord[]> {
    return [...this.records.values()]
      .filter((r) => r.townId === townId && r.type === type && r.status === 'active')
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(clone)
  }

  async page(townId: string, type: string, query: RecordPageQuery): Promise<TownRecord[]> {
    const { since, includeStale, limit, after } = query
    return [...this.records.values()]
      .filter(
        (r) =>
          r.townId === townId &&
          r.type === type &&
          r.status !== 'hidden' &&
          (includeStale || r.status === 'active') &&
          (since === undefined || r.updatedAt > since) &&
          (after === undefined ||
            r.updatedAt > after.updatedAt ||
            (r.updatedAt === after.updatedAt && r.id > after.id)),
      )
      .sort((a, b) => a.updatedAt - b.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, limit)
      .map(clone)
  }

  async setFlag(recordId: string, flag: RecordFlag | null): Promise<void> {
    this.transaction(() => {
      const record = this.records.get(recordId)
      if (!record) throw new Error(`no record ${recordId}`)
      this.records.set(recordId, { ...record, flag })
    })
  }

  async flagged(townId: string): Promise<TownRecord[]> {
    return [...this.records.values()]
      .filter((r) => r.townId === townId && r.flag)
      .sort((a, b) => (a.flag?.at ?? 0) - (b.flag?.at ?? 0))
      .map(clone)
  }

  async touchedByCreation(creationId: string): Promise<string[]> {
    const out: string[] = []
    for (const record of this.records.values()) {
      const versions = this.history.get(record.id) ?? []
      if (
        versions.some(
          (v) =>
            (v.author.kind === 'resident_via_creation' || v.author.kind === 'creation') &&
            v.author.creationId === creationId,
        )
      ) {
        out.push(record.id)
      }
    }
    return out
  }
}

function clone(record: TownRecord): TownRecord {
  return { ...record, data: { ...record.data }, flag: record.flag ? { ...record.flag } : null }
}
