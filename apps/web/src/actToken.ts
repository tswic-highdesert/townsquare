/**
 * The act token, held in a closure and nowhere else.
 *
 * Not React state, not a module-level global, not `localStorage`. State trees
 * get serialized into debug tools and error reports, globals are reachable
 * from any code running on this page, and storage survives the tab. A closure
 * variable is reachable only by the functions defined beside it, which is the
 * smallest surface this value can have while still being usable.
 *
 * The token is minted per mounted creation, so it names one creation, one
 * approved version, one user, and the exact grants that version was approved
 * with. It expires in fifteen minutes and is refreshed at thirteen.
 *
 * The token itself is never passed into the frame. What crosses the port is
 * only ever an answer: `{ handle, verified }` as the *server* projected it, or
 * a value out of the creation's own storage scope.
 */

import {
  BridgeCallError,
  type IdentitySource,
  type RecordsSource,
  type StorageSource,
} from '@townsquare/host'
import { isErrorCode, wireError, type WireError } from '@townsquare/shared'

export interface ActTokenHolder {
  identity: IdentitySource
  storage: StorageSource
  records: RecordsSource
  /** Called on teardown. In-flight refreshes stop mattering after this. */
  dispose(): void
}

interface MintedToken {
  token: string
  expiresAt: number
}

/** Refreshed this long before it lapses, so a call never races the expiry. */
const REFRESH_MARGIN_MS = 2 * 60 * 1000

/** What the resident is shown when asked whether an app may write for them. */
export interface WriteConsentRequest {
  mode: 'create' | 'update'
  type: string
  /** The record for a create, the changed fields for an update. */
  data: Record<string, unknown>
}

export interface ActTokenOptions {
  /**
   * Ask the resident whether this app may write records for them. Called when
   * the server answers a write with "consent required"; resolves to their
   * answer. Without it, the write simply fails with `permission_denied`.
   */
  askWriteConsent?(request: WriteConsentRequest): Promise<boolean>
}

export function createActTokenHolder(creationSlug: string, options: ActTokenOptions = {}): ActTokenHolder {
  let current: MintedToken | null = null
  let inFlight: Promise<MintedToken | null> | null = null
  let disposed = false

  async function mint(): Promise<MintedToken | null> {
    const res = await fetch(`/api/creations/${encodeURIComponent(creationSlug)}/act`, {
      method: 'POST',
      // The session cookie goes to the mint endpoint and only to the mint
      // endpoint. This is the exchange: an account credential in, a
      // creation-scoped grant out.
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    if (!res.ok) return null
    const body = (await res.json()) as { token: string; expiresAt: number }
    return { token: body.token, expiresAt: body.expiresAt }
  }

  async function token(): Promise<string | null> {
    if (disposed) return null
    if (current && Date.now() < current.expiresAt - REFRESH_MARGIN_MS) return current.token

    // One mint in flight at a time. A creation that calls `user.current()` in
    // a render loop would otherwise mint a token per call.
    inFlight ??= mint().finally(() => {
      inFlight = null
    })
    current = await inFlight
    return current?.token ?? null
  }

  /**
   * One authenticated call to the bridge API.
   *
   * A 401 drops the token and reports itself rather than retrying here: an
   * invisible retry loop against an API that is refusing us is much worse to
   * debug than one clear failure the guest can see.
   */
  async function call(path: string, init: RequestInit = {}): Promise<unknown> {
    const bearer = await token()
    if (!bearer) throw new BridgeCallError(wireError('unavailable', 'Town Square could not sign this request.'))

    const res = await fetch(path, {
      // No cookie, ever. The bridge answers to the act token alone.
      credentials: 'omit',
      ...init,
      headers: { ...(init.headers ?? {}), Authorization: `Bearer ${bearer}` },
    })

    if (res.status === 401) current = null
    if (!res.ok) throw new BridgeCallError(await toWireError(res))
    return res.status === 204 ? null : res.json()
  }

  const identity: IdentitySource = {
    async current() {
      const bearer = await token()
      if (!bearer) return null

      const res = await fetch('/api/bridge/me', {
        // No cookie, ever. The bridge answers to the act token alone, and a
        // bridge route that accepted a session would have quietly turned a
        // fifteen-minute creation-scoped grant back into an account session.
        credentials: 'omit',
        headers: { Authorization: `Bearer ${bearer}` },
      })

      if (res.status === 401) {
        // The token was rejected — expired against a restarted API, most
        // often. Drop it and let the next call mint a fresh one rather than
        // retrying here, where a loop would be invisible.
        current = null
        return null
      }
      if (!res.ok) throw new BridgeCallError(await toWireError(res))
      return (await res.json()) as { handle: string; verified: boolean } | null
    },
  }

  const storage: StorageSource = {
    async get(key) {
      const body = (await call(`/api/bridge/storage?key=${encodeURIComponent(key)}`)) as {
        found: boolean
        value: unknown
      }
      // JSON cannot carry `undefined`, so absence arrives as a flag and is
      // turned back into `undefined` here — the guest never has to tell an
      // unset key apart from a stored null by inspecting a wrapper.
      return body.found ? body.value : undefined
    },

    async set(key, value) {
      await call('/api/bridge/storage', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        // A `set(key, undefined)` is a removal, and `JSON.stringify` dropping
        // the property is exactly how that reaches the server.
        body: JSON.stringify({ key, value }),
      })
    },
  }

  const recordsPath = (type: string, id?: string) =>
    `/api/bridge/records/${encodeURIComponent(type)}${id === undefined ? '' : `/${encodeURIComponent(id)}`}`
  const sendJson = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  const records: RecordsSource = {
    async list(type, opts = {}) {
      const q = new URLSearchParams()
      for (const [k, v] of Object.entries(opts)) if (v !== undefined) q.set(k, String(v))
      const qs = q.toString()
      return call(recordsPath(type) + (qs ? `?${qs}` : ''))
    },
    async get(type, id) {
      // A missing record is `null`, not an error (issue #7, T3).
      const body = (await call(recordsPath(type, id))) as { record: unknown }
      return body.record
    },
    create: (type, data) => call(recordsPath(type), sendJson('POST', { data })),
    update: (type, id, patch, opts = {}) => call(recordsPath(type, id), sendJson('PATCH', { patch, ...opts })),
    history: (type, id) => call(`${recordsPath(type, id)}/history`),
    report: (type, id, reason, detail) =>
      call(`${recordsPath(type, id)}/report`, sendJson('POST', { reason, ...(detail === undefined ? {} : { detail }) })),
  }

  // A write the resident has not yet allowed this app to make is asked about
  // once, in the shell, and then tried again. Only once: a second refusal is
  // the answer, not a reason to ask again.
  const write = records.create
  const rewrite = records.update
  records.create = (type, data) => withConsent({ mode: 'create', type, data }, () => write(type, data))
  records.update = (type, id, patch, opts) =>
    withConsent({ mode: 'update', type, data: patch }, () => rewrite(type, id, patch, opts))

  // "Not this one" holds for the rest of this visit, so an app cannot answer a
  // no by asking again in a loop. A fresh visit asks fresh.
  let declined = false

  async function withConsent<T>(request: WriteConsentRequest, attempt: () => Promise<T>): Promise<T> {
    try {
      return await attempt()
    } catch (err) {
      if (!needsConsent(err) || !options.askWriteConsent || declined) throw err
      const allowed = await options.askWriteConsent(request)
      if (disposed) throw err
      if (!allowed) {
        declined = true
        throw err
      }
      const res = await fetch(`/api/creations/${encodeURIComponent(creationSlug)}/write-consent`, {
        method: 'POST',
        // The answer is the resident's, so it rides their session from the
        // shell, never the guest's act token.
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allow: true }),
      })
      if (!res.ok) throw err
      return attempt()
    }
  }

  return {
    identity,
    storage,
    records,
    dispose() {
      disposed = true
      current = null
    },
  }
}

function needsConsent(err: unknown): boolean {
  if (!(err instanceof BridgeCallError) || err.wire.code !== 'permission_denied') return false
  const details = err.wire.details as { consent?: unknown } | undefined
  return details?.consent === 'required'
}

/**
 * Turn an API failure into the wire error the guest should see.
 *
 * Only codes that are already part of the SDK's documented vocabulary pass
 * through; anything else becomes `unavailable`, so a new server-side code
 * cannot leak an undocumented string into generated code that branches on it.
 */
async function toWireError(res: Response): Promise<WireError> {
  const body = (await res.json().catch(() => null)) as {
    error?: string
    message?: string
    retryAfter?: unknown
    details?: unknown
  } | null
  const code = body?.error

  if (isErrorCode(code)) {
    // `retryAfter` and the field-by-field `details` of an `invalid_record`
    // are part of the answer, so they cross too.
    return wireError(code, body?.message ?? 'Town Square refused that request.', {
      ...(typeof body?.retryAfter === 'number' ? { retryAfter: body.retryAfter } : {}),
      ...(body?.details !== undefined ? { details: body.details } : {}),
    })
  }
  return wireError('unavailable', 'Town Square could not complete that request.')
}
