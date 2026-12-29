/**
 * The shell's half of write consent: a write the server refuses for want of
 * consent is asked about once, and retried only after a yes.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createActTokenHolder } from './actToken.js'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const CONSENT_REQUIRED = { error: 'permission_denied', message: 'Ask first.', details: { consent: 'required' } }

function server(writes: Array<() => Response>) {
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit = {}) => {
      calls.push(`${init.method ?? 'GET'} ${path}`)
      if (path.endsWith('/act')) return json({ token: 't', expiresAt: Date.now() + 15 * 60_000 })
      if (path.endsWith('/write-consent')) return json({ allowed: true })
      const next = writes.shift()
      if (!next) throw new Error(`unexpected ${path}`)
      return next()
    }),
  )
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('write consent in the shell', () => {
  it('asks, records the yes, and retries the write once', async () => {
    const calls = server([() => json(CONSENT_REQUIRED, 403), () => json({ id: 'r1', version: 1 }, 201)])
    const ask = vi.fn(async () => true)
    const act = createActTokenHolder('camera-map', { askWriteConsent: ask })

    await expect(act.records.create('flock_camera', { note: 'x' })).resolves.toEqual({ id: 'r1', version: 1 })
    expect(ask).toHaveBeenCalledWith({ mode: 'create', type: 'flock_camera', data: { note: 'x' } })
    expect(calls.filter((c) => c.includes('write-consent'))).toEqual([
      'POST /api/creations/camera-map/write-consent',
    ])
  })

  it('stops asking for the rest of the visit after a no', async () => {
    server([() => json(CONSENT_REQUIRED, 403), () => json(CONSENT_REQUIRED, 403)])
    const ask = vi.fn(async () => false)
    const act = createActTokenHolder('camera-map', { askWriteConsent: ask })

    await expect(act.records.create('flock_camera', {})).rejects.toMatchObject({
      wire: { code: 'permission_denied' },
    })
    await expect(act.records.update('flock_camera', 'r1', { note: null })).rejects.toMatchObject({
      wire: { code: 'permission_denied' },
    })
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('passes other refusals straight through without asking', async () => {
    server([() => json({ error: 'not_verified', message: 'Vouches first.' }, 403)])
    const ask = vi.fn(async () => true)
    const act = createActTokenHolder('camera-map', { askWriteConsent: ask })

    await expect(act.records.create('flock_camera', {})).rejects.toMatchObject({ wire: { code: 'not_verified' } })
    expect(ask).not.toHaveBeenCalled()
  })
})
