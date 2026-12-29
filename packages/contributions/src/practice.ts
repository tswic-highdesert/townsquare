/**
 * Practice records, for building and testing on your own computer (issue #7, T14).
 *
 * In development, records of app-defined kinds go to a memory store that is
 * filled with a few made-up records at startup and emptied on every restart.
 * A builder can add, edit, mark out of date and page through records without
 * touching anything real, and without setting anything up.
 *
 * Built-in kinds (businesses, collections and the rest) keep going to the real
 * store, because residents' corrections land there and a developer's local
 * corrections should survive a restart the way they do today.
 */

import type { FieldSpec } from '@townsquare/manifest'
import type {
  NewRecord,
  NewVersion,
  RecordFlag,
  RecordPageQuery,
  RecordStore,
  RecordVersion,
  TownRecord,
} from './model.js'

/** Where practice map pins land when a town has no centre of its own. */
const DEFAULT_CENTRE = { lat: 35.2784, lng: -93.1338 }

/**
 * Routes each record to the practice store or the real one.
 *
 * Writes go by kind. Reads by id ask the practice store first; ids are random
 * uuids, so the two stores never share one.
 */
export class PracticeRecordStore implements RecordStore {
  constructor(
    private readonly real: RecordStore,
    private readonly practice: RecordStore,
    private readonly isPractice: (type: string) => boolean,
  ) {}

  private by(type: string): RecordStore {
    return this.isPractice(type) ? this.practice : this.real
  }

  private async owner(recordId: string): Promise<RecordStore> {
    return (await this.practice.byId(recordId)) ? this.practice : this.real
  }

  async byId(id: string): Promise<TownRecord | null> {
    return (await this.practice.byId(id)) ?? this.real.byId(id)
  }

  bySourceRef(townId: string, sourceRef: string): Promise<TownRecord | null> {
    // Source refs belong to imported listings, which are never practice.
    return this.real.bySourceRef(townId, sourceRef)
  }

  create(input: NewRecord, now: number) {
    return this.by(input.type).create(input, now)
  }

  async addVersion(recordId: string, input: NewVersion, now: number): Promise<RecordVersion> {
    return (await this.owner(recordId)).addVersion(recordId, input, now)
  }

  async versions(recordId: string): Promise<RecordVersion[]> {
    return (await this.owner(recordId)).versions(recordId)
  }

  list(townId: string, type: string): Promise<TownRecord[]> {
    return this.by(type).list(townId, type)
  }

  page(townId: string, type: string, query: RecordPageQuery): Promise<TownRecord[]> {
    return this.by(type).page(townId, type, query)
  }

  async setFlag(recordId: string, flag: RecordFlag | null): Promise<void> {
    return (await this.owner(recordId)).setFlag(recordId, flag)
  }

  async flagged(townId: string): Promise<TownRecord[]> {
    const both = [...(await this.real.flagged(townId)), ...(await this.practice.flagged(townId))]
    return both.sort((a, b) => (a.flag?.at ?? 0) - (b.flag?.at ?? 0))
  }

  async touchedByCreation(creationId: string): Promise<string[]> {
    return [
      ...(await this.real.touchedByCreation(creationId)),
      ...(await this.practice.touchedByCreation(creationId)),
    ]
  }
}

/**
 * Made-up data for one record of a kind. Every field is filled, optional ones
 * included, and every value passes `checkRecord`, so a builder sees each field
 * type in use.
 */
export function practiceData(
  label: string,
  schema: Record<string, unknown>,
  index: number,
  now: number,
  centre: { lat: number; lng: number } = DEFAULT_CENTRE,
): Record<string, unknown> {
  const data: Record<string, unknown> = {}
  for (const [field, raw] of Object.entries(schema)) {
    const spec = raw as FieldSpec
    switch (spec.type) {
      case 'string': {
        const text = `Practice ${label.toLowerCase()} ${index + 1}: ${field}`
        data[field] = text.slice(0, spec.maxLength ?? text.length)
        break
      }
      case 'url': {
        const url = `https://example.com/practice/${index + 1}`
        if (url.length <= (spec.maxLength ?? url.length)) data[field] = url
        break
      }
      case 'number':
        data[field] = index + 1
        break
      case 'boolean':
        data[field] = index % 2 === 0
        break
      case 'date':
        data[field] = new Date(now + index * 86_400_000).toISOString().slice(0, 10)
        break
      case 'choice': {
        const options = spec.options ?? []
        if (options.length > 0) data[field] = options[index % options.length]
        break
      }
      case 'location':
        // A small spiral around the centre, so pins do not stack.
        data[field] = {
          lat: round(centre.lat + 0.004 * (index + 1) * Math.cos(index * 2.4)),
          lng: round(centre.lng + 0.004 * (index + 1) * Math.sin(index * 2.4)),
        }
        break
    }
  }
  return data
}

/** Fill one kind with `count` practice records. */
export async function seedPractice(
  store: RecordStore,
  kind: { townId: string; type: string; label: string; schema: Record<string, unknown> },
  count: number,
  now: number,
): Promise<void> {
  for (let i = 0; i < count; i++) {
    await store.create(
      {
        townId: kind.townId,
        type: kind.type,
        data: practiceData(kind.label, kind.schema, i, now),
        sourceRef: null,
        author: { kind: 'source', label: 'practice data' },
        contributionId: null,
      },
      now,
    )
  }
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6
}
