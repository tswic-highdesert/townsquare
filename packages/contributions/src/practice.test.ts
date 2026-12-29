import { describe, expect, it } from 'vitest'
import { checkRecord } from './kinds.js'
import { MemoryRecordStore } from './memory.js'
import { PracticeRecordStore, practiceData, seedPractice } from './practice.js'

const SCHEMA = {
  name: { type: 'string', required: true, maxLength: 12 },
  count: { type: 'number' },
  open: { type: 'boolean' },
  since: { type: 'date' },
  site: { type: 'url' },
  size: { type: 'choice', options: ['small', 'large'] },
  where: { type: 'location', required: true },
}
const NOW = Date.UTC(2026, 6, 4)

describe('practice records (issue #7, T14)', () => {
  it('makes data that passes the kind\'s own checks, every field filled', () => {
    for (let i = 0; i < 10; i++) {
      const data = practiceData('Flock camera', SCHEMA, i, NOW)
      expect(Object.keys(data).sort()).toEqual(Object.keys(SCHEMA).sort())
      expect(checkRecord(SCHEMA, data)).toMatchObject({ ok: true })
    }
  })

  it('keeps practice kinds apart from the real store', async () => {
    const real = new MemoryRecordStore()
    const practice = new MemoryRecordStore()
    const store = new PracticeRecordStore(real, practice, (type) => type !== 'business')
    await seedPractice(store, { townId: 't', type: 'flock_camera', label: 'Flock camera', schema: SCHEMA }, 3, NOW)
    const listing = await store.create(
      {
        townId: 't',
        type: 'business',
        data: { name: 'Real' },
        sourceRef: 'biz-1',
        author: { kind: 'source', label: 'directory' },
        contributionId: null,
      },
      NOW,
    )

    expect(await practice.list('t', 'flock_camera')).toHaveLength(3)
    expect(await real.list('t', 'flock_camera')).toHaveLength(0)
    expect(await real.byId(listing.record.id)).not.toBeNull()

    const [first] = await store.list('t', 'flock_camera')
    await store.addVersion(first!.id, { data: first!.data, author: { kind: 'source', label: 'x' }, revertedFrom: null, contributionId: null }, NOW + 1)
    expect((await store.versions(first!.id)).map((v) => v.version)).toEqual([1, 2])
    expect(await real.byId(first!.id)).toBeNull()
  })
})
