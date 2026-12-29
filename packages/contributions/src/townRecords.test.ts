import { beforeEach, describe, expect, it } from 'vitest'
import { MemoryRecordStore } from './memory.js'
import type { RecordKind, RecordKindDirectory } from './model.js'
import { RecordError, TownRecords, type RecordActor, type RecordVia } from './townRecords.js'

const TOWN = 'russellville-ar'
const T = 'flock_camera'

class Kinds implements RecordKindDirectory {
  rows = new Map<string, RecordKind>()
  async get(townId: string, type: string) {
    const row = this.rows.get(`${townId}:${type}`)
    return row ? { ...row } : null
  }
  async setWriteOpen(townId: string, type: string, open: boolean) {
    const row = this.rows.get(`${townId}:${type}`)
    if (row) row.writeOpen = open
  }
}

const maria: RecordActor = { userId: 'u-maria', handle: 'maria', verified: true }
const dev: RecordActor = { userId: 'u-dev', handle: 'dev', verified: true }
const newcomer: RecordActor = { userId: 'u-new', handle: 'newcomer', verified: false }
const cameraMap: RecordVia = { creationId: 'c-map', creationName: 'Camera Map' }
const mod = { userId: 'u-mod', handle: 'mod', role: 'moderator' as const }

let clock: number
let store: MemoryRecordStore
let kinds: Kinds
let records: TownRecords

beforeEach(() => {
  clock = Date.parse('2026-08-01T12:00:00Z')
  store = new MemoryRecordStore()
  kinds = new Kinds()
  kinds.rows.set(`${TOWN}:${T}`, {
    townId: TOWN,
    type: T,
    label: 'Flock camera',
    writeOpen: true,
    schema: {
      where: { type: 'location', required: true },
      note: { type: 'string', maxLength: 500 },
      facing: { type: 'choice', options: ['north', 'south', 'east', 'west'] },
      working: { type: 'boolean' },
      confirmed_on: { type: 'date' },
    },
  })
  records = new TownRecords({ records: store, kinds, now: () => clock })
})

const tick = (ms = 1000) => {
  clock += ms
}

async function pin(note = 'by the Kroger', who = maria) {
  tick()
  return records.create(who, cameraMap, TOWN, T, { where: { lat: 35.27, lng: -93.13 }, note })
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (err) {
    if (err instanceof RecordError) return err.code
    throw err
  }
  return 'ok'
}

describe('adding', () => {
  it('creates a record at version 1, with no author on the record itself (T6)', async () => {
    const r = await pin()
    expect(r).toMatchObject({ type: T, version: 1, status: 'active', data: { note: 'by the Kroger' } })
    expect(r).not.toHaveProperty('author')
  })

  it('requires a signed-in, verified resident', async () => {
    expect(await code(records.create(null, cameraMap, TOWN, T, { where: { lat: 1, lng: 1 } }))).toBe('unauthenticated')
    expect(await code(records.create(newcomer, cameraMap, TOWN, T, { where: { lat: 1, lng: 1 } }))).toBe('not_verified')
  })

  it('refuses an unknown field rather than dropping it (T10)', async () => {
    const err = await records
      .create(maria, cameraMap, TOWN, T, { where: { lat: 1, lng: 1 }, colour: 'grey' })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RecordError)
    expect((err as RecordError).code).toBe('invalid_record')
    expect((err as RecordError).details?.issues?.[0]?.field).toBe('colour')
  })

  it('checks yes/no, pick-from-a-list, location and date fields (question 21)', async () => {
    const bad = [
      { where: { lat: 100, lng: 0 } },
      { where: { lat: 1 } },
      { where: { lat: 1, lng: 1 }, facing: 'up' },
      { where: { lat: 1, lng: 1 }, working: 'yes' },
      { where: { lat: 1, lng: 1 }, confirmed_on: '2026-02-30' },
    ]
    for (const data of bad) expect(await code(records.create(maria, cameraMap, TOWN, T, data))).toBe('invalid_record')
    const ok = await records.create(maria, cameraMap, TOWN, T, {
      where: { lat: 1, lng: 1 },
      facing: 'north',
      working: true,
      confirmed_on: '2026-07-04',
    })
    expect(ok.data).toMatchObject({ facing: 'north', working: true })
  })

  it('caps a record at about a page of text (question 15)', async () => {
    kinds.rows.get(`${TOWN}:${T}`)!.schema['long'] = { type: 'string', maxLength: 10_000 }
    const data = { where: { lat: 1, lng: 1 }, long: 'x'.repeat(5000) }
    expect(await code(records.create(maria, cameraMap, TOWN, T, data))).toBe('too_large')
  })

  it('refuses a kind the town does not have', async () => {
    expect(await code(records.create(maria, cameraMap, TOWN, 'speed_bump', { a: 1 }))).toBe('invalid_request')
  })

  it('limits each resident to 10 changes a minute per app (question 14)', async () => {
    for (let i = 0; i < 10; i++) await records.create(maria, cameraMap, TOWN, T, { where: { lat: 1, lng: 1 } })
    const err = (await records
      .create(maria, cameraMap, TOWN, T, { where: { lat: 1, lng: 1 } })
      .catch((e: unknown) => e)) as RecordError
    expect(err.code).toBe('rate_limited')
    expect(err.details?.retryAfter).toBeGreaterThan(0)
    // Another app, and another resident, are counted separately.
    await records.create(maria, { creationId: 'c-other', creationName: 'Other' }, TOWN, T, { where: { lat: 1, lng: 1 } })
    await records.create(dev, cameraMap, TOWN, T, { where: { lat: 1, lng: 1 } })
    tick(60_000)
    await records.create(maria, cameraMap, TOWN, T, { where: { lat: 1, lng: 1 } })
  })

  it('refuses writes while moderators have paused the kind, but still reads (question 24)', async () => {
    const r = await pin()
    await records.setKindOpen(mod, TOWN, T, false)
    expect(await code(pin())).toBe('permission_denied')
    expect(await code(records.update(dev, cameraMap, TOWN, T, r.id, { note: 'x' }))).toBe('permission_denied')
    expect(await records.get(TOWN, T, r.id)).not.toBeNull()
    await records.setKindOpen(mod, TOWN, T, true)
    await pin()
  })
})

describe('editing', () => {
  it('lets any verified resident edit, changing only the fields they touched (question 11)', async () => {
    const r = await pin()
    tick()
    const a = await records.update(dev, cameraMap, TOWN, T, r.id, { note: 'moved to the light' })
    tick()
    const b = await records.update(maria, cameraMap, TOWN, T, r.id, { facing: 'east' })
    expect(a.version).toBe(2)
    expect(b.version).toBe(3)
    expect(b.data).toEqual({ where: { lat: 35.27, lng: -93.13 }, note: 'moved to the light', facing: 'east' })
  })

  it('turns away an edit that started from an old version (question 12, T11)', async () => {
    const r = await pin()
    await records.update(dev, cameraMap, TOWN, T, r.id, { note: 'first' }, { expectedVersion: 1 })
    expect(await code(records.update(maria, cameraMap, TOWN, T, r.id, { note: 'second' }, { expectedVersion: 1 }))).toBe(
      'conflict',
    )
  })

  it('blanks optional fields with null, never required ones (question 13)', async () => {
    const r = await pin()
    const blanked = await records.update(dev, cameraMap, TOWN, T, r.id, { note: null })
    expect(blanked.data).not.toHaveProperty('note')
    expect(await code(records.update(dev, cameraMap, TOWN, T, r.id, { where: null }))).toBe('invalid_record')
  })

  it('answers not_found for an id of another kind, and for a hidden record', async () => {
    const r = await pin()
    expect(await code(records.update(dev, cameraMap, TOWN, 'other_kind', r.id, { note: 'x' }))).toBe('invalid_request')
    await records.setHidden(mod, r.id, true, 'doxxing a house')
    expect(await code(records.update(dev, cameraMap, TOWN, T, r.id, { note: 'x' }))).toBe('not_found')
  })
})

describe('reading', () => {
  it('returns null for a missing record, a hidden one, or a type/id mismatch (T3, question 7)', async () => {
    const r = await pin()
    expect(await records.get(TOWN, T, 'nope')).toBeNull()
    expect(await records.get(TOWN, 'other_kind', r.id)).toBeNull()
    await records.setHidden(mod, r.id, true, 'not a camera')
    expect(await records.get(TOWN, T, r.id)).toBeNull()
  })

  it('leaves out-of-date records out of lists unless asked, and any resident can mark one (6, 8)', async () => {
    const a = await pin('a')
    const b = await pin('b')
    tick()
    const marked = await records.update(dev, cameraMap, TOWN, T, b.id, {}, { status: 'stale' })
    expect(marked.status).toBe('stale')
    expect((await records.list(TOWN, T)).items.map((i) => i.id)).toEqual([a.id])
    expect((await records.list(TOWN, T, { includeStale: true })).items).toHaveLength(2)
    // A record asked for by id is still there, labelled.
    expect((await records.get(TOWN, T, b.id))?.status).toBe('stale')
  })

  it('reports out-of-date records to "what changed since" (T4), but never hidden ones', async () => {
    const a = await pin('a')
    const b = await pin('b')
    const since = new Date(clock).toISOString()
    tick()
    await records.update(dev, cameraMap, TOWN, T, a.id, {}, { status: 'stale' })
    tick()
    await records.setHidden(mod, b.id, true, 'spam')
    const c = await pin('c')
    const changed = await records.list(TOWN, T, { since })
    expect(changed.items.map((i) => [i.id, i.status])).toEqual([
      [a.id, 'stale'],
      [c.id, 'active'],
    ])
  })

  it('pages 50 by default, up to 200, with a bookmark (T5)', async () => {
    for (let i = 0; i < 60; i++) {
      await store.create(
        { townId: TOWN, type: T, data: { where: { lat: 1, lng: 1 } }, sourceRef: null, author: { kind: 'source', label: 'test' }, contributionId: null },
        clock + i,
      )
    }
    const first = await records.list(TOWN, T)
    expect(first.items).toHaveLength(50)
    expect(first.nextCursor).toBeDefined()
    const rest = await records.list(TOWN, T, { cursor: first.nextCursor! })
    expect(rest.items).toHaveLength(10)
    expect(rest.nextCursor).toBeUndefined()
    expect(new Set([...first.items, ...rest.items].map((i) => i.id)).size).toBe(60)
    expect(await code(records.list(TOWN, T, { limit: 201 }))).toBe('invalid_request')
    expect(await code(records.list(TOWN, T, { cursor: 'garbage' }))).toBe('invalid_request')
  })

  it('meters reads generously per caller (T7)', () => {
    for (let i = 0; i < 600; i++) records.meterRead('c-map anon')
    expect(() => records.meterRead('c-map anon')).toThrow(RecordError)
    records.meterRead('c-map u-maria')
  })
})

describe('history', () => {
  it('needs a signed-in viewer (question 2)', async () => {
    const r = await pin()
    expect(await code(records.history(null, TOWN, T, r.id))).toBe('unauthenticated')
  })

  it('names people by handle and the app they used, and moderators as a role (3, 4, 5)', async () => {
    const r = await pin()
    tick()
    await records.update(dev, cameraMap, TOWN, T, r.id, { note: 'wrong' })
    tick()
    await records.revert(mod, r.id, 1, 'put the original note back')
    const versions = await records.history({ userId: 'u-sam' }, TOWN, T, r.id)
    expect(versions.map((v) => [v.version, v.author.name, v.app, v.revertedFrom])).toEqual([
      [1, '@maria', 'Camera Map', null],
      [2, '@dev', 'Camera Map', null],
      [3, 'a moderator', null, 1],
    ])
    expect(versions[2]?.note).toBe('put the original note back')
    expect(versions[2]?.data['note']).toBe('by the Kroger')
  })
})

describe('moderating', () => {
  it('is a moderator role', async () => {
    const r = await pin()
    const user = { userId: 'u-x', handle: 'x', role: 'user' as const }
    expect(await code(records.setHidden(user, r.id, true, 'x'))).toBe('forbidden')
    expect(await code(records.revert(user, r.id, 1, 'x'))).toBe('forbidden')
    expect(await code(records.setKindOpen(user, TOWN, T, false))).toBe('forbidden')
  })

  it('hides and restores as versions, keeping out-of-date status across a hide', async () => {
    const r = await pin()
    await records.update(dev, cameraMap, TOWN, T, r.id, {}, { status: 'stale' })
    await records.setHidden(mod, r.id, true, 'checking a report')
    await records.setHidden(mod, r.id, false, 'report was wrong')
    expect((await records.get(TOWN, T, r.id))?.status).toBe('stale')
    const { versions } = await records.moderatorHistory(mod, r.id)
    expect(versions.map((v) => v.status)).toEqual(['active', 'stale', 'hidden', 'stale'])
  })

  it('flags, but keeps visible, what came through a shut-off app (question 9)', async () => {
    const r = await pin()
    const other = await records.create(dev, { creationId: 'c-other', creationName: 'Other' }, TOWN, T, {
      where: { lat: 2, lng: 2 },
    })
    expect(await records.flagCreation('c-map', 'Camera Map was blocked')).toBe(1)
    const flagged = await records.flagged(mod, TOWN)
    expect(flagged.map((f) => f.id)).toEqual([r.id])
    expect(flagged[0]?.flag).toMatchObject({ creationId: 'c-map', reason: 'Camera Map was blocked' })
    expect(await records.get(TOWN, T, r.id)).not.toBeNull()
    expect(await records.get(TOWN, T, other.id)).not.toBeNull()
    await records.clearFlag(mod, r.id)
    expect(await records.flagged(mod, TOWN)).toEqual([])
  })
})
