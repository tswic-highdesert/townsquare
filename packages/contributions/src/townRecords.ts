/**
 * Records: what a resident's app adds to the town for the next app to use.
 *
 * The example is the Flock camera map. One app lets neighbours pin the
 * license-plate cameras they spot; each pin is a record of the kind
 * `flock_camera`. A later "routes that avoid cameras" app reads the same pins.
 *
 * Records live in the same store as directory corrections (issue #7, T1), so
 * moderators have one history and one undo for everything. The settled shape:
 * nothing is ever deleted, any verified resident can correct any record, every
 * change carries the resident and the app they used, kinds belong to the town,
 * and a moderator's undo is a new version that puts an old one back.
 *
 * The answers on issue #7 that shape this file, by number:
 *
 *   1  visitors can read records         2  history needs a signed-in viewer
 *   3  people are named by handle        4  history names the app used
 *   5  orgs and imports appear by name   6  out-of-date is left out of lists
 *   7  hidden is as if it never existed  8  any resident can mark out of date
 *   9  a shut-off app's records are flagged, and stay visible
 *  11  an edit changes only its fields  12  a racing edit is turned away
 *  13  only optional fields can blank   14  10 writes a minute, per app
 *  24  moderators can pause one kind    T3 a missing record is null
 *  T4  `since` includes out-of-date     T5 50 a page, up to 200
 *  T6  records carry no author          T7 reads are limited too, generously
 *  T11 the version check is optional    T12 apps act for residents only
 *
 * This class does not know about manifests. Whether a creation declared a kind
 * is decided from its act token's grants at the route, the same way storage
 * is; this class decides everything about the record itself.
 */

import { applyPatch, checkRecord, type FieldIssue } from './kinds.js'
import {
  VersionConflictError,
  type Attribution,
  type RecordKindDirectory,
  type RecordStatus,
  type RecordStore,
  type RecordVersion,
  type TownRecord,
} from './model.js'

export const DEFAULT_PAGE = 50
export const MAX_PAGE = 200

/** Writes per resident, per app, per window (issue #7, question 14). */
export const WRITE_LIMIT = { count: 10, windowMs: 60_000 }

/** Generous: enough for any real app, not for one stuck in a loop (T7). */
export const READ_LIMIT = { count: 600, windowMs: 60_000 }

export type RecordErrorCode =
  | 'unauthenticated'
  | 'not_verified'
  | 'permission_denied'
  | 'not_found'
  | 'invalid_record'
  | 'invalid_request'
  | 'conflict'
  | 'too_large'
  | 'rate_limited'
  | 'forbidden'

/** Codes match the SDK's error vocabulary, so a route passes them straight on. */
export class RecordError extends Error {
  constructor(
    readonly code: RecordErrorCode,
    message: string,
    readonly details?: { issues?: FieldIssue[]; retryAfter?: number; consent?: 'required' },
  ) {
    super(message)
    this.name = 'RecordError'
  }
}

/** What an app sees of a record. Who wrote it lives in the history (T6). */
export interface PublicRecord {
  id: string
  type: string
  version: number
  status: 'active' | 'stale'
  data: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

/** One line of a record's history, as a signed-in resident sees it. */
export interface PublicVersion {
  version: number
  data: Record<string, unknown>
  status: 'active' | 'stale' | 'hidden'
  /** `handle` is set for a resident; `name` is always printable. */
  author: { handle: string | null; name: string }
  /** The app the change came through, by name, or null (question 4). */
  app: string | null
  /** The version this one put back, when it was an undo. */
  revertedFrom: number | null
  note: string | null
  createdAt: string
}

/** The acting resident, read fresh for every write. */
export interface RecordActor {
  userId: string
  handle: string
  verified: boolean
}

/** The creation a write comes through, from the act token, never the body. */
export interface RecordVia {
  creationId: string
  creationName: string
}

export interface RecordModerator {
  userId: string
  handle: string
  role: 'user' | 'moderator' | 'admin'
}

export interface ListOptions {
  /** ISO 8601. Records changed after this, out-of-date ones included (T4). */
  since?: string
  limit?: number
  cursor?: string
  /** Ask for out-of-date records in an ordinary listing (question 6). */
  includeStale?: boolean
}

export interface UpdateOptions {
  /** The version this edit started from; a newer record turns it away (T11). */
  expectedVersion?: number
  /** Mark out of date, or back in date (question 8). */
  status?: 'active' | 'stale'
}

export interface TownRecordsOptions {
  records: RecordStore
  kinds: RecordKindDirectory
  now?: () => number
}

export class TownRecords {
  private readonly now: () => number
  private readonly writes = new SlidingWindow(WRITE_LIMIT.count, WRITE_LIMIT.windowMs)
  private readonly reads = new SlidingWindow(READ_LIMIT.count, READ_LIMIT.windowMs)

  constructor(private readonly opts: TownRecordsOptions) {
    this.now = opts.now ?? (() => Date.now())
  }

  // ── reading ───────────────────────────────────────────────────────────────

  /**
   * Count one read against a caller.
   *
   * The key is the route's to choose (an app and a resident, or an app and an
   * anonymous visit), because only the route knows who is calling.
   */
  meterRead(key: string): void {
    const wait = this.reads.take(key, this.now())
    if (wait !== null) {
      throw new RecordError('rate_limited', 'Too many record reads. Slow down.', {
        retryAfter: Math.ceil(wait / 1000),
      })
    }
  }

  async list(
    townId: string,
    type: string,
    options: ListOptions = {},
  ): Promise<{ items: PublicRecord[]; nextCursor?: string }> {
    const limit = options.limit ?? DEFAULT_PAGE
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
      throw new RecordError('invalid_request', `limit must be between 1 and ${MAX_PAGE}`)
    }
    let since: number | undefined
    if (options.since !== undefined) {
      since = Date.parse(options.since)
      if (Number.isNaN(since)) {
        throw new RecordError('invalid_request', 'since must be a date and time, like 2026-08-01T00:00:00Z')
      }
    }
    const after = options.cursor !== undefined ? decodeCursor(options.cursor) : undefined

    // One extra row tells us whether there is a next page without a count.
    const rows = await this.opts.records.page(townId, type, {
      ...(since !== undefined ? { since } : {}),
      ...(after ? { after } : {}),
      // "What changed since I last checked" has to include what went out of
      // date, or a nightly sync would never learn to remove a camera (T4).
      includeStale: options.includeStale === true || since !== undefined,
      limit: limit + 1,
    })
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    return {
      items: page.map(toPublic),
      ...(rows.length > limit && last ? { nextCursor: encodeCursor(last) } : {}),
    }
  }

  /** One record, or null when there is no such record of this kind (T3). */
  async get(townId: string, type: string, id: string): Promise<PublicRecord | null> {
    const record = await this.visible(townId, type, id)
    return record ? toPublic(record) : null
  }

  /**
   * Every version, oldest first, for a signed-in viewer (question 2).
   *
   * Visitors see the records themselves, but not the trail of who changed
   * what: on something like a camera map, a public "added by @maria" invites
   * trouble.
   */
  async history(
    viewer: { userId: string } | null,
    townId: string,
    type: string,
    id: string,
  ): Promise<PublicVersion[]> {
    if (!viewer) {
      throw new RecordError('unauthenticated', 'Sign in to see who changed a record.')
    }
    const record = await this.visible(townId, type, id)
    if (!record) throw new RecordError('not_found', 'No such record.')
    return (await this.opts.records.versions(record.id)).map(toPublicVersion)
  }

  // ── writing ───────────────────────────────────────────────────────────────

  async create(
    actor: RecordActor | null,
    via: RecordVia,
    townId: string,
    type: string,
    data: unknown,
  ): Promise<PublicRecord> {
    const who = requireResident(actor)
    const kind = await this.writableKind(townId, type)
    const checked = check(kind.schema, asObject(data, 'data'))
    this.meterWrite(who, via)

    const { record } = await this.opts.records.create(
      {
        townId,
        type,
        data: checked,
        sourceRef: null,
        author: attribution(who, via),
        contributionId: null,
      },
      this.now(),
    )
    return toPublic(record)
  }

  async update(
    actor: RecordActor | null,
    via: RecordVia,
    townId: string,
    type: string,
    id: string,
    patch: unknown,
    options: UpdateOptions = {},
  ): Promise<PublicRecord> {
    const who = requireResident(actor)
    const kind = await this.writableKind(townId, type)
    const changes = asObject(patch, 'patch')
    if (options.status !== undefined && options.status !== 'active' && options.status !== 'stale') {
      throw new RecordError('invalid_request', 'status must be "active" or "stale"')
    }
    if (options.expectedVersion !== undefined && !Number.isInteger(options.expectedVersion)) {
      throw new RecordError('invalid_request', 'expectedVersion must be a whole number')
    }

    let record = await this.visible(townId, type, id)
    if (!record) throw new RecordError('not_found', 'No such record.')
    if (options.expectedVersion !== undefined && options.expectedVersion !== record.currentVersion) {
      throw conflict()
    }
    if (Object.keys(changes).length === 0 && (options.status === undefined || options.status === record.status)) {
      throw new RecordError('invalid_request', 'This edit changes nothing.')
    }
    this.meterWrite(who, via)

    // The store re-checks the version inside its own write. When the caller
    // named a version, losing that race is their conflict. When they did not,
    // their patch only touches its own fields, so it is re-applied on top of
    // whatever landed first: both neighbours' fixes survive (question 11).
    for (let attempt = 0; attempt < 3; attempt++) {
      const data = check(kind.schema, applyPatch(record.data, changes))
      try {
        await this.opts.records.addVersion(
          record.id,
          {
            data,
            author: attribution(who, via),
            revertedFrom: null,
            contributionId: null,
            ...(options.status !== undefined ? { status: options.status } : {}),
            expectedVersion: record.currentVersion,
          },
          this.now(),
        )
        const after = await this.opts.records.byId(record.id)
        if (!after) throw new RecordError('not_found', 'No such record.')
        return toPublic(after)
      } catch (err) {
        if (!(err instanceof VersionConflictError) || options.expectedVersion !== undefined) {
          throw err instanceof VersionConflictError ? conflict() : err
        }
        const fresh = await this.visible(townId, type, id)
        if (!fresh) throw new RecordError('not_found', 'No such record.')
        record = fresh
      }
    }
    throw conflict()
  }

  // ── moderating ────────────────────────────────────────────────────────────

  /** Flagged records, for the same review screen as corrections (question 23). */
  async flagged(moderator: RecordModerator, townId: string): Promise<TownRecord[]> {
    requireModerator(moderator)
    return this.opts.records.flagged(townId)
  }

  /** Every version, unprojected, for a moderator. Hidden records included. */
  async moderatorHistory(
    moderator: RecordModerator,
    recordId: string,
  ): Promise<{ record: TownRecord; versions: RecordVersion[] }> {
    requireModerator(moderator)
    const record = await this.opts.records.byId(recordId)
    if (!record) throw new RecordError('not_found', 'No such record.')
    return { record, versions: await this.opts.records.versions(recordId) }
  }

  /** Hide, or put a hidden record back. A version like any other, with a note. */
  async setHidden(
    moderator: RecordModerator,
    recordId: string,
    hidden: boolean,
    note: string,
  ): Promise<RecordVersion> {
    requireModerator(moderator)
    const reason = requireNote(note)
    const record = await this.opts.records.byId(recordId)
    if (!record) throw new RecordError('not_found', 'No such record.')
    if ((record.status === 'hidden') === hidden) {
      throw new RecordError('conflict', hidden ? 'This record is already hidden.' : 'This record is not hidden.')
    }
    let status: RecordStatus = 'active'
    if (!hidden) {
      // Back to however it stood before it was hidden.
      const versions = await this.opts.records.versions(recordId)
      const before = [...versions].reverse().find((v) => (v.status ?? 'active') !== 'hidden')
      status = before?.status ?? 'active'
    }
    const version = await this.opts.records.addVersion(
      recordId,
      {
        data: record.data,
        author: MODERATOR,
        revertedFrom: null,
        contributionId: null,
        status: hidden ? 'hidden' : status,
        note: reason,
      },
      this.now(),
    )
    if (record.flag) await this.opts.records.setFlag(recordId, null)
    return version
  }

  /**
   * Undo: put an earlier version back as a new version (forward only).
   *
   * The version being replaced stays in the history, and undoing this costs one
   * more forward write.
   */
  async revert(
    moderator: RecordModerator,
    recordId: string,
    toVersion: number,
    note: string,
  ): Promise<RecordVersion> {
    requireModerator(moderator)
    const reason = requireNote(note)
    const record = await this.opts.records.byId(recordId)
    if (!record) throw new RecordError('not_found', 'No such record.')
    const versions = await this.opts.records.versions(recordId)
    const target = versions.find((v) => v.version === toVersion)
    if (!target) throw new RecordError('not_found', 'No such version of this record.')
    if (target.version === record.currentVersion) {
      throw new RecordError('conflict', 'That version is already the one on the record.')
    }
    const version = await this.opts.records.addVersion(
      recordId,
      {
        data: target.data,
        author: MODERATOR,
        revertedFrom: target.version,
        contributionId: null,
        status: target.status ?? 'active',
        note: reason,
      },
      this.now(),
    )
    if (record.flag) await this.opts.records.setFlag(recordId, null)
    return version
  }

  /** Reviewed, and left as it is. */
  async clearFlag(moderator: RecordModerator, recordId: string): Promise<void> {
    requireModerator(moderator)
    const record = await this.opts.records.byId(recordId)
    if (!record) throw new RecordError('not_found', 'No such record.')
    await this.opts.records.setFlag(recordId, null)
  }

  /** Pause or resume adding and editing one kind. Reading carries on (question 24). */
  async setKindOpen(
    moderator: RecordModerator,
    townId: string,
    type: string,
    open: boolean,
  ): Promise<void> {
    requireModerator(moderator)
    const kind = await this.opts.kinds.get(townId, type)
    if (!kind) throw new RecordError('not_found', 'No such kind of record in this town.')
    await this.opts.kinds.setWriteOpen(townId, type, open)
  }

  /**
   * Flag everything that came through a creation that was just shut off.
   *
   * Called by moderation after a block, which has already checked the role. The
   * records stay visible: residents should not lose their contributions because
   * an app went bad, and a moderator looks at them (question 9).
   */
  async flagCreation(creationId: string, reason: string): Promise<number> {
    const ids = await this.opts.records.touchedByCreation(creationId)
    const at = this.now()
    for (const id of ids) {
      const record = await this.opts.records.byId(id)
      if (!record || record.flag) continue
      await this.opts.records.setFlag(id, { reason, creationId, at })
    }
    return ids.length
  }

  /**
   * Put a record a resident reported in front of a moderator (question 10).
   *
   * Who reported it, and why, is kept by the reports queue; the flag only puts
   * the record on the flagged list. A record already flagged keeps its first
   * reason, so the oldest problem is the one a moderator reads first.
   *
   * @returns the record as reported, or null when the resident could not see it.
   */
  async flagReported(
    townId: string,
    type: string,
    id: string,
    reason: string,
  ): Promise<TownRecord | null> {
    const record = await this.visible(townId, type, id)
    if (!record) return null
    if (!record.flag) {
      await this.opts.records.setFlag(id, { reason, creationId: null, at: this.now() })
    }
    return record
  }

  /**
   * The record a resident is looking at and its kind's name, or null, for
   * checks made before a report.
   */
  async seen(
    townId: string,
    type: string,
    id: string,
  ): Promise<{ record: TownRecord; kindLabel: string } | null> {
    const record = await this.visible(townId, type, id)
    if (!record) return null
    const kind = await this.opts.kinds.get(townId, type)
    return { record, kindLabel: kind?.label ?? type }
  }

  // ── internals ─────────────────────────────────────────────────────────────

  /** The record if it exists, is this kind, is in this town and is not hidden. */
  private async visible(townId: string, type: string, id: string): Promise<TownRecord | null> {
    const record = await this.opts.records.byId(id)
    if (!record || record.townId !== townId || record.type !== type || record.status === 'hidden') {
      return null
    }
    return record
  }

  private async writableKind(townId: string, type: string) {
    const kind = await this.opts.kinds.get(townId, type)
    if (!kind) {
      throw new RecordError(
        'invalid_request',
        `There is no "${type}" kind of record in this town yet. It is created when an app that defines it is published.`,
      )
    }
    if (!kind.writeOpen) {
      throw new RecordError(
        'permission_denied',
        `Moderators have paused adding and changing ${kind.label} records for now. Reading them still works.`,
      )
    }
    return kind
  }

  private meterWrite(who: RecordActor, via: RecordVia): void {
    const wait = this.writes.take(`${who.userId} ${via.creationId}`, this.now())
    if (wait !== null) {
      throw new RecordError('rate_limited', 'Too many changes in a minute. Try again shortly.', {
        retryAfter: Math.ceil(wait / 1000),
      })
    }
  }
}

/** A moderator acts as a role, not a name, in the public history. */
const MODERATOR: Attribution = { kind: 'source', label: 'a moderator' }

function requireResident(actor: RecordActor | null): RecordActor {
  if (!actor) throw new RecordError('unauthenticated', 'Sign in to add to the town.')
  if (!actor.verified) {
    throw new RecordError(
      'not_verified',
      'Only verified residents can add or change records. Ask a verified resident to vouch for you.',
    )
  }
  return actor
}

function requireModerator(who: RecordModerator): void {
  if (who.role !== 'moderator' && who.role !== 'admin') {
    throw new RecordError('forbidden', 'Moderating records is a moderator role.')
  }
}

function requireNote(note: string): string {
  const trimmed = note.trim()
  if (!trimmed) throw new RecordError('invalid_request', 'Say why: residents read this in the history.')
  return trimmed
}

/** Apps act for individual residents only (T12). */
function attribution(who: RecordActor, via: RecordVia): Attribution {
  return {
    kind: 'resident_via_creation',
    userId: who.userId,
    handle: who.handle,
    creationId: via.creationId,
    creationName: via.creationName,
  }
}

function asObject(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RecordError('invalid_request', `${name} must be an object of fields`)
  }
  return value as Record<string, unknown>
}

function check(schema: Record<string, unknown>, data: Record<string, unknown>): Record<string, unknown> {
  const result = checkRecord(schema, data)
  if (result.ok) return result.data
  if (result.reason === 'too_large') {
    throw new RecordError('too_large', `This record is ${result.bytes} bytes; a record holds about a page of text.`)
  }
  throw new RecordError(
    'invalid_record',
    result.issues.map((i) => i.message).join('; '),
    { issues: result.issues },
  )
}

function conflict(): RecordError {
  return new RecordError(
    'conflict',
    'Someone just changed this record. Load it again, take a look, and try again.',
  )
}

function toPublic(record: TownRecord): PublicRecord {
  return {
    id: record.id,
    type: record.type,
    version: record.currentVersion,
    status: record.status === 'stale' ? 'stale' : 'active',
    data: { ...record.data },
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
  }
}

function toPublicVersion(v: RecordVersion): PublicVersion {
  return {
    version: v.version,
    data: { ...v.data },
    status: v.status ?? 'active',
    ...describeAuthor(v.author),
    revertedFrom: v.revertedFrom,
    note: v.note ?? null,
    createdAt: new Date(v.createdAt).toISOString(),
  }
}

/** Handles for people, names for organisations and sources (questions 3–5). */
export function describeAuthor(a: Attribution): Pick<PublicVersion, 'author' | 'app'> {
  switch (a.kind) {
    case 'resident':
      return { author: { handle: a.handle, name: `@${a.handle}` }, app: null }
    case 'resident_via_creation':
      return { author: { handle: a.handle, name: `@${a.handle}` }, app: a.creationName }
    case 'organisation':
      return { author: { handle: null, name: a.orgName }, app: null }
    case 'creation':
      return { author: { handle: null, name: a.creationName }, app: a.creationName }
    case 'source':
      return { author: { handle: null, name: a.label }, app: null }
  }
}

function encodeCursor(record: TownRecord): string {
  return Buffer.from(JSON.stringify([record.updatedAt, record.id]), 'utf8').toString('base64url')
}

function decodeCursor(cursor: string): { updatedAt: number; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'number' &&
      typeof parsed[1] === 'string'
    ) {
      return { updatedAt: parsed[0], id: parsed[1] }
    }
  } catch {
    // fall through
  }
  throw new RecordError('invalid_request', 'That cursor is not one Town Square gave out.')
}

/** Count events per key over a rolling window. Rolling, never calendar. */
class SlidingWindow {
  private readonly hits = new Map<string, number[]>()

  constructor(private readonly count: number, private readonly windowMs: number) {}

  /** @returns null when allowed, or how many ms until the next slot opens. */
  take(key: string, now: number): number | null {
    const recent = (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs)
    if (recent.length >= this.count) {
      this.hits.set(key, recent)
      return (recent[0] ?? now) + this.windowMs - now
    }
    recent.push(now)
    this.hits.set(key, recent)
    // Forget idle callers, so the map does not grow with every visit forever.
    if (this.hits.size > 10_000) {
      for (const [k, times] of this.hits) {
        if ((times[times.length - 1] ?? 0) <= now - this.windowMs) this.hits.delete(k)
      }
    }
    return null
  }
}
