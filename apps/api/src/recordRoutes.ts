/**
 * `/api/bridge/records/*`, the server half of `records.*`.
 *
 * Reached only from the bridge section of `identityRoutes.ts`, after an act
 * token has been verified, and handed the token's claims rather than the
 * request, exactly as `storageRoutes.ts` is. Which creation is writing, for
 * which resident, in which town, and under which grants all come from the
 * token. Nothing in a body or a query string can name any of them.
 *
 *   GET   /api/bridge/records/:type                ?since&limit&cursor&includeStale
 *   GET   /api/bridge/records/:type/:id
 *   GET   /api/bridge/records/:type/:id/history
 *   POST  /api/bridge/records/:type                { data }
 *   PATCH /api/bridge/records/:type/:id            { patch, expectedVersion?, status? }
 *   POST  /api/bridge/records/:type/:id/report     { reason, detail? }
 *
 * The host checked the manifest too, before the call left the page. That check
 * is a fast error message for the builder; this one is the boundary.
 */

import type { ServerResponse } from 'node:http'
import type { ActClaims, IdentityStore } from '@townsquare/identity'
import { RecordError, type RecordActor, type TownRecords } from '@townsquare/contributions'
import { ReviewError, type ReportReason, type Reports } from '@townsquare/review'
import { sendJson } from './http.js'
import type { WriteConsentStore } from './persistence/writeConsent.js'

const STATUS: Record<RecordError['code'], number> = {
  unauthenticated: 401,
  not_verified: 403,
  permission_denied: 403,
  forbidden: 403,
  not_found: 404,
  invalid_record: 422,
  invalid_request: 400,
  conflict: 409,
  too_large: 413,
  rate_limited: 429,
}

/** Record kinds are snake_case; ids are uuids. Neither is ever a path. */
const PATH =
  /^\/api\/bridge\/records\/([a-z][a-z0-9_]{2,39})(?:\/([A-Za-z0-9-]{1,64})(\/history|\/report)?)?$/

export interface RecordsRouteConfig {
  records: TownRecords
  store: IdentityStore
  /** The creation's display name, for the history ("using Camera Map"). */
  creationName(creationId: string): string | null
  /** Per-app permission to write for a resident. Absent means nobody is asked. */
  consent?: WriteConsentStore
  /** Where a reported record goes (issue #7, question 10). Absent means reporting is off. */
  reports?: Reports
}

export interface RecordsRequest {
  method: string
  path: string
  claims: ActClaims
  query: URLSearchParams
  body: Record<string, unknown> | null
}

/** @returns false when the path is not a records path, so the caller can 404. */
export async function handleRecords(
  cfg: RecordsRouteConfig,
  res: ServerResponse,
  req: RecordsRequest,
): Promise<boolean> {
  const match = PATH.exec(req.path)
  if (!match) return false
  const type = match[1]!
  const id = match[2] ?? null
  const isHistory = match[3] === '/history'
  const isReport = match[3] === '/report'
  const { claims } = req

  try {
    if (isReport) {
      if (req.method !== 'POST' || id === null) {
        throw new RecordError('invalid_request', 'Report a record with POST.')
      }
      sendJson(res, await report(cfg, claims, type, id, req.body ?? {}))
      return true
    }

    if (req.method === 'GET' && !isReport) {
      // Declaring write implies read, which `advisoryGrants` already folded
      // into `gr.read` when the token was minted.
      if (!claims.gr.read.includes(type)) {
        throw new RecordError('permission_denied', `This creation did not declare "${type}" under \`permissions.read\`.`)
      }
      cfg.records.meterRead(`${claims.cre} ${claims.sub ?? `visit:${claims.jti}`}`)

      if (id === null) {
        const limit = req.query.get('limit')
        const result = await cfg.records.list(claims.town, type, {
          ...(req.query.has('since') ? { since: req.query.get('since')! } : {}),
          ...(limit !== null ? { limit: Number(limit) } : {}),
          ...(req.query.has('cursor') ? { cursor: req.query.get('cursor')! } : {}),
          includeStale: req.query.get('includeStale') === 'true',
        })
        sendJson(res, result)
        return true
      }
      if (isHistory) {
        sendJson(res, await cfg.records.history(claims.sub ? { userId: claims.sub } : null, claims.town, type, id))
        return true
      }
      sendJson(res, { record: await cfg.records.get(claims.town, type, id) })
      return true
    }

    if ((req.method === 'POST' && id === null) || (req.method === 'PATCH' && id !== null && !isHistory)) {
      if (!claims.gr.write.includes(type)) {
        throw new RecordError('permission_denied', `This creation did not declare "${type}" under \`permissions.write\`.`)
      }
      const actor = await actorFor(cfg.store, claims.sub)
      const via = {
        creationId: claims.cre,
        creationName: cfg.creationName(claims.cre) ?? 'an app',
      }
      // Asked once per app (see `WriteConsentStore`). Only a verified resident
      // can write at all, so only they are asked; everyone else hears why they
      // cannot write from the service, which is the more useful answer.
      if (actor?.verified && cfg.consent && !(await cfg.consent.allowed(actor.userId, claims.cre))) {
        throw new RecordError(
          'permission_denied',
          `You have not allowed ${via.creationName} to add to the town's records for you.`,
          { consent: 'required' },
        )
      }
      const body = req.body ?? {}

      if (req.method === 'POST') {
        sendJson(res, await cfg.records.create(actor, via, claims.town, type, body['data']), 201)
        return true
      }

      const expectedVersion = body['expectedVersion']
      const status = body['status']
      if (expectedVersion !== undefined && typeof expectedVersion !== 'number') {
        throw new RecordError('invalid_request', 'expectedVersion must be a number')
      }
      if (status !== undefined && status !== 'active' && status !== 'stale') {
        throw new RecordError('invalid_request', 'status must be "active" or "stale"')
      }
      sendJson(
        res,
        await cfg.records.update(actor, via, claims.town, type, id!, body['patch'] ?? {}, {
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          ...(status !== undefined ? { status } : {}),
        }),
      )
      return true
    }

    sendJson(res, { error: 'invalid_request', message: `Unsupported method: ${req.method}` }, 400)
    return true
  } catch (err) {
    if (err instanceof RecordError) {
      sendJson(
        res,
        {
          error: err.code,
          message: err.message,
          ...(err.details?.issues ? { details: err.details.issues } : {}),
          ...(err.details?.consent ? { details: { consent: err.details.consent } } : {}),
          ...(err.details?.retryAfter !== undefined ? { retryAfter: err.details.retryAfter } : {}),
        },
        STATUS[err.code],
      )
      return true
    }
    throw err
  }
}

/**
 * A resident reports a record they saw in an app (issue #7, question 10).
 *
 * Who reported it and why goes to the reports queue, beside reports about apps;
 * the record itself is flagged so it also shows on the flagged-records list.
 */
async function report(
  cfg: RecordsRouteConfig,
  claims: ActClaims,
  type: string,
  id: string,
  body: Record<string, unknown>,
): Promise<{ reported: true; duplicate: boolean }> {
  if (!cfg.reports) throw new RecordError('invalid_request', 'Reporting records is not available here.')
  if (!claims.gr.read.includes(type)) {
    throw new RecordError('permission_denied', `This creation did not declare "${type}" under \`permissions.read\`.`)
  }
  const actor = await actorFor(cfg.store, claims.sub)
  if (!actor) throw new RecordError('unauthenticated', 'Sign in to report a record.')

  const seen = await cfg.records.seen(claims.town, type, id)
  if (!seen) throw new RecordError('not_found', 'No such record.')
  const { record, kindLabel } = seen

  const reason = body['reason']
  const detail = body['detail']
  if (typeof reason !== 'string') throw new RecordError('invalid_request', 'Say why: reason is required.')
  if (detail !== undefined && detail !== null && typeof detail !== 'string') {
    throw new RecordError('invalid_request', 'detail must be text')
  }

  const app = cfg.creationName(claims.cre) ?? 'an app'
  let filed
  try {
    filed = await cfg.reports.fileRecord(
      { userId: actor.userId, handle: actor.handle, verified: actor.verified },
      {
        townId: claims.town,
        recordId: record.id,
        // What a moderator reads in the queue: "Flock camera, seen in Camera Map".
        label: `${kindLabel}, seen in ${app}`,
        version: record.currentVersion,
        reason: reason as ReportReason,
        detail: (detail as string | null | undefined) ?? null,
      },
    )
  } catch (err) {
    if (!(err instanceof ReviewError)) throw err
    // The reports service speaks its own codes; the guest hears the SDK's.
    const code =
      err.code === 'forbidden'
        ? 'not_verified'
        : err.code === 'conflict'
          ? 'rate_limited'
          : err.code === 'not_found'
            ? 'not_found'
            : 'invalid_request'
    throw new RecordError(code, err.message)
  }
  if (!filed.duplicate) {
    await cfg.records.flagReported(claims.town, type, id, `Reported as ${reason} by a resident`)
  }
  return { reported: true, duplicate: filed.duplicate }
}

/**
 * The acting resident, read fresh from the account rather than from the token.
 *
 * The token's `vr` was true when it was minted, up to fifteen minutes ago. A
 * write is durable and attributed, so it is checked against the account as it
 * stands now: a resident whose standing was withdrawn a minute ago cannot keep
 * writing on an old token.
 */
async function actorFor(store: IdentityStore, sub: string | null): Promise<RecordActor | null> {
  if (sub === null) return null
  const user = await store.userById(sub)
  if (!user) return null
  return { userId: user.id, handle: user.handle, verified: user.verifiedResident }
}
