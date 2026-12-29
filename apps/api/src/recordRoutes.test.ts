/**
 * `/api/bridge/records/*` over a real socket.
 *
 * The service is tested in `packages/contributions`. These tests are about the
 * boundary: the act token decides the town, the creation and the grants, the
 * resident is read fresh from the account, and every refusal reaches the shell
 * as a code it can pass to the guest.
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { parseManifest } from '@townsquare/manifest'
import {
  Identity,
  MemoryIdentityStore,
  mintActToken,
  type ChallengeDelivery,
  type User,
} from '@townsquare/identity'
import { MemoryRecordStore, TownRecords } from '@townsquare/contributions'
import { MemoryRecordTypeStore, MemoryReportStore, Reports } from '@townsquare/review'
import type { CatalogueEntry } from '@townsquare/sandbox'
import { CreationStorage, MemoryStorageStore } from '@townsquare/storage'
import { createIdentityRoutes, type IdentityRoutesConfig } from './identityRoutes.js'
import { MemoryWriteConsentStore } from './persistence/writeConsent.js'

class Captured implements ChallengeDelivery {
  last = ''
  async deliver(input: { token: string }): Promise<void> {
    this.last = input.token
  }
}

const SECRET = 'test-act-secret'
const TOWN = 'russellville-ar'

const parsed = parseManifest({
  manifest_version: 1,
  sdk: 1,
  name: 'Camera Map',
  tagline: 'Where the plate readers are',
  description: 'A map of the licence plate cameras around town, kept up by residents.',
  version: '1.0.0',
  entry: 'index.html',
  icon: 'icon.png',
  permissions: { read: ['flock_camera'], write: ['flock_camera'] },
})
if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))

const CREATIONS: CatalogueEntry[] = [
  {
    originKey: 'a7k2m9x4',
    creationId: 'creation-1',
    versionId: 'version-1',
    townId: TOWN,
    name: 'Camera Map',
    slug: 'camera-map',
    manifest: parsed.manifest,
    status: 'active',
  },
]

let server: Server
let base: string
let routes: ReturnType<typeof createIdentityRoutes>
let store: MemoryIdentityStore
let kinds: MemoryRecordTypeStore
let resident: User
let config: IdentityRoutesConfig
let delivery: Captured
let jti = 0

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    void routes(req, res, url).then((handled) => {
      if (!handled) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end('{"error":"not_found"}')
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(() => {
  server.close()
})

beforeEach(async () => {
  store = new MemoryIdentityStore()
  kinds = new MemoryRecordTypeStore()
  await kinds.define(
    {
      townId: TOWN,
      type: 'flock_camera',
      label: 'Flock camera',
      schema: {
        where: { type: 'location', required: true },
        note: { type: 'string', maxLength: 200 },
      },
      definedByCreationId: 'creation-1',
    },
    0,
  )
  resident = await store.createUser({ handle: 'tswic', email: 'tal@example.com', emailConfirmed: true }, 0)
  resident = await store.updateUser(resident.id, { verifiedResident: true }, 0)
  delivery = new Captured()
  config = {
    identity: new Identity({ store, delivery }),
    store,
    storage: new CreationStorage({ store: new MemoryStorageStore() }),
    records: new TownRecords({ records: new MemoryRecordStore(), kinds }),
    creations: () => CREATIONS,
    shellOrigin: 'http://townsquare.localhost:5173',
    townId: TOWN,
    actSecret: SECRET,
  }
  routes = createIdentityRoutes(config)
})

function token(sub: string | null, grants: { read?: string[]; write?: string[] } = {}): string {
  return mintActToken(SECRET, {
    sub,
    cre: 'creation-1',
    cv: 'version-1',
    town: TOWN,
    vr: true,
    grants: {
      identity: 'none',
      read: grants.read ?? ['flock_camera'],
      write: grants.write ?? ['flock_camera'],
      storage: false,
    },
    jti: `jti-${++jti}`,
    now: Date.now(),
  }).token
}

function call(bearer: string, path: string, init: RequestInit = {}) {
  return fetch(`${base}/api/bridge/records/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
  })
}

const CAMERA = { where: { lat: 35.27, lng: -93.13 }, note: 'Pole on Arkansas Ave' }

describe('records over the bridge', () => {
  it('creates, reads, edits and shows history', async () => {
    const t = token(resident.id)
    const created = await call(t, 'flock_camera', { method: 'POST', body: JSON.stringify({ data: CAMERA }) })
    expect(created.status).toBe(201)
    const record = (await created.json()) as { id: string; version: number }
    expect(record.version).toBe(1)

    const got = (await (await call(t, `flock_camera/${record.id}`)).json()) as { record: { data: unknown } }
    expect(got.record.data).toEqual(CAMERA)

    const edited = await call(t, `flock_camera/${record.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ patch: { note: null }, expectedVersion: 1 }),
    })
    expect(edited.status).toBe(200)
    expect(((await edited.json()) as { data: unknown }).data).toEqual({ where: CAMERA.where })

    const history = (await (await call(t, `flock_camera/${record.id}/history`)).json()) as Array<{
      author: { handle: string }
      app: string
    }>
    expect(history).toHaveLength(2)
    expect(history[1]).toMatchObject({ author: { handle: 'tswic' }, app: 'Camera Map' })

    const list = (await (await call(t, 'flock_camera')).json()) as { items: unknown[] }
    expect(list.items).toHaveLength(1)
  })

  it('returns null for a record that does not exist', async () => {
    const res = await call(token(resident.id), 'flock_camera/no-such-id')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ record: null })
  })

  it('takes grants from the token, not the request', async () => {
    const res = await call(token(resident.id, { read: [], write: [] }), 'flock_camera')
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ error: 'permission_denied' })
  })

  it('reads the resident from the account, not from the token', async () => {
    await store.updateUser(resident.id, { verifiedResident: false }, 0)
    const res = await call(token(resident.id), 'flock_camera', {
      method: 'POST',
      body: JSON.stringify({ data: CAMERA }),
    })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ error: 'not_verified' })
  })

  it('lets a visitor read records but not their history', async () => {
    await call(token(resident.id), 'flock_camera', { method: 'POST', body: JSON.stringify({ data: CAMERA }) })
    const visitor = token(null)
    const list = (await (await call(visitor, 'flock_camera')).json()) as { items: Array<{ id: string }> }
    expect(list.items).toHaveLength(1)
    const history = await call(visitor, `flock_camera/${list.items[0]!.id}/history`)
    expect(history.status).toBe(401)
  })

  it('passes field problems through as details', async () => {
    const res = await call(token(resident.id), 'flock_camera', {
      method: 'POST',
      body: JSON.stringify({ data: { ...CAMERA, colour: 'grey' } }),
    })
    expect(res.status).toBe(422)
    const body = (await res.json()) as { error: string; details: Array<{ field: string }> }
    expect(body.error).toBe('invalid_record')
    expect(body.details.map((d) => d.field)).toContain('colour')
  })

  it('answers a stale expectedVersion with conflict', async () => {
    const t = token(resident.id)
    const { id } = (await (
      await call(t, 'flock_camera', { method: 'POST', body: JSON.stringify({ data: CAMERA }) })
    ).json()) as { id: string }
    await call(t, `flock_camera/${id}`, { method: 'PATCH', body: JSON.stringify({ patch: { note: 'a' } }) })
    const res = await call(t, `flock_camera/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ patch: { note: 'b' }, expectedVersion: 1 }),
    })
    expect(res.status).toBe(409)
  })

  it('refuses writes to a paused kind', async () => {
    await kinds.setWriteOpen(TOWN, 'flock_camera', false)
    const res = await call(token(resident.id), 'flock_camera', {
      method: 'POST',
      body: JSON.stringify({ data: CAMERA }),
    })
    expect(res.status).toBe(403)
  })

  it('rate-limits writes per resident per app', async () => {
    const t = token(resident.id)
    const statuses: number[] = []
    for (let i = 0; i < 11; i++) {
      const res = await call(t, 'flock_camera', { method: 'POST', body: JSON.stringify({ data: CAMERA }) })
      statuses.push(res.status)
      if (res.status === 429) expect(await res.json()).toMatchObject({ retryAfter: expect.any(Number) })
    }
    expect(statuses.slice(0, 10).every((s) => s === 201)).toBe(true)
    expect(statuses[10]).toBe(429)
  })
})

describe('asking before an app writes for a resident', () => {
  let reportStore: MemoryReportStore

  beforeEach(() => {
    reportStore = new MemoryReportStore()
    config = {
      ...config,
      writeConsent: new MemoryWriteConsentStore(),
      reports: new Reports({
        reports: reportStore,
        targets: { async creationBySlug() { return null } },
      }),
    }
    routes = createIdentityRoutes(config)
  })

  async function signIn(): Promise<string> {
    const started = await config.identity.requestSignIn({ email: 'tal@example.com' })
    if (!started.ok) throw new Error('sign-in did not start')
    const confirmed = await config.identity.confirmChallenge(delivery.last)
    if (!confirmed.ok) throw new Error('confirm failed')
    return `tsq_session=${encodeURIComponent(confirmed.session)}`
  }

  function answer(cookie: string | null, allow: unknown) {
    return fetch(`${base}/api/creations/camera-map/write-consent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://townsquare.localhost:5173',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify({ allow }),
    })
  }

  it('refuses the first write until the resident allows this app', async () => {
    const t = token(resident.id)
    const first = await call(t, 'flock_camera', { method: 'POST', body: JSON.stringify({ data: CAMERA }) })
    expect(first.status).toBe(403)
    expect(await first.json()).toMatchObject({ error: 'permission_denied', details: { consent: 'required' } })

    expect((await answer(await signIn(), true)).status).toBe(200)

    const second = await call(t, 'flock_camera', { method: 'POST', body: JSON.stringify({ data: CAMERA }) })
    expect(second.status).toBe(201)
  })

  it('keeps refusing after the resident says no', async () => {
    await answer(await signIn(), false)
    const res = await call(token(resident.id), 'flock_camera', {
      method: 'POST',
      body: JSON.stringify({ data: CAMERA }),
    })
    expect(res.status).toBe(403)
  })

  it('takes the answer only from a signed-in resident on the shell origin', async () => {
    expect((await answer(null, true)).status).toBe(401)
    const cookie = await signIn()
    const wrongOrigin = await fetch(`${base}/api/creations/camera-map/write-consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', Cookie: cookie },
      body: JSON.stringify({ allow: true }),
    })
    expect(wrongOrigin.status).toBe(403)
    expect((await answer(cookie, 'yes')).status).toBe(400)
  })

  it('does not ask someone who cannot write anyway', async () => {
    await store.updateUser(resident.id, { verifiedResident: false }, 0)
    const res = await call(token(resident.id), 'flock_camera', {
      method: 'POST',
      body: JSON.stringify({ data: CAMERA }),
    })
    expect(await res.json()).toMatchObject({ error: 'not_verified' })
  })

  it('files a report on a record and flags it for moderators', async () => {
    await answer(await signIn(), true)
    const t = token(resident.id)
    const { id } = (await (
      await call(t, 'flock_camera', { method: 'POST', body: JSON.stringify({ data: CAMERA }) })
    ).json()) as { id: string }

    const res = await call(t, `flock_camera/${id}/report`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'wrong', detail: 'Taken down in March' }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ reported: true, duplicate: false })

    const again = await call(t, `flock_camera/${id}/report`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'wrong' }),
    })
    expect(await again.json()).toEqual({ reported: true, duplicate: true })

    const flagged = await config.records!.flagged({ userId: 'm', handle: 'mod', role: 'moderator' }, TOWN)
    expect(flagged.map((r) => r.id)).toContain(id)
    const filed = await reportStore.open(TOWN)
    expect(filed).toHaveLength(1)
    expect(filed[0]).toMatchObject({
      targetType: 'record',
      targetId: id,
      targetLabel: 'Flock camera, seen in Camera Map',
      targetVersion: '1',
      reason: 'wrong',
      detail: 'Taken down in March',
    })
  })

  it('refuses reports from visitors, on missing records and with unknown reasons', async () => {
    await answer(await signIn(), true)
    const t = token(resident.id)
    const { id } = (await (
      await call(t, 'flock_camera', { method: 'POST', body: JSON.stringify({ data: CAMERA }) })
    ).json()) as { id: string }

    const visitor = await call(token(null), `flock_camera/${id}/report`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'spam' }),
    })
    expect(visitor.status).toBe(401)

    const missing = await call(t, 'flock_camera/nope/report', {
      method: 'POST',
      body: JSON.stringify({ reason: 'spam' }),
    })
    expect(missing.status).toBe(404)

    const badReason = await call(t, `flock_camera/${id}/report`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'broken' }),
    })
    expect(badReason.status).toBe(400)
  })
})
