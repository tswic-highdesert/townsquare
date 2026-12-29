/**
 * Checking a record against its kind.
 *
 * The rules come from the answers on issue #7:
 *
 * - **The whole record is checked as it will look after the edit** (T9). An
 *   edit that fixes a note on an old pin still has to leave a valid pin, so
 *   nothing saved can ever break the kind's rules.
 * - **An unknown field is refused, not dropped** (T10). A builder who sends
 *   `colour` on a Flock camera hears about it straight away instead of losing
 *   the data without noticing.
 * - **Optional fields can be blanked, required ones cannot** (question 13). An
 *   edit blanks a field by sending `null` for it.
 * - **About a page of text per record** (question 15), measured as JSON.
 */

import type { FieldSpec } from '@townsquare/manifest'

/**
 * Largest record, in bytes of JSON.
 *
 * "Roughly a page of text." Kept deliberately small, because raising a limit
 * later is an addition every existing app survives and lowering one is not.
 */
export const MAX_RECORD_BYTES = 4 * 1024

/** A text field with no `maxLength` of its own still cannot exceed this. */
export const DEFAULT_TEXT_MAX = 2000

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/

export interface FieldIssue {
  field: string
  message: string
}

export type RecordCheck =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; reason: 'invalid'; issues: FieldIssue[] }
  | { ok: false; reason: 'too_large'; bytes: number }

/**
 * Apply a patch to the current data: only the fields the patch names change.
 *
 * `null` blanks a field. Two neighbours fixing different fields of the same pin
 * therefore both keep their fix (issue #7, question 11).
 */
export function applyPatch(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current }
  for (const [field, value] of Object.entries(patch)) {
    if (value === null) delete next[field]
    else next[field] = value
  }
  return next
}

/** Check full record data against a kind's schema. */
export function checkRecord(
  schema: Record<string, unknown>,
  data: Record<string, unknown>,
): RecordCheck {
  const fields = schema as Record<string, FieldSpec>
  const issues: FieldIssue[] = []
  const out: Record<string, unknown> = {}

  for (const field of Object.keys(data)) {
    if (!Object.prototype.hasOwnProperty.call(fields, field)) {
      issues.push({ field, message: `"${field}" is not a field of this kind` })
    }
  }

  for (const [field, spec] of Object.entries(fields)) {
    const value = Object.prototype.hasOwnProperty.call(data, field) ? data[field] : undefined
    if (value === undefined || value === null) {
      if (spec.required) issues.push({ field, message: `"${field}" is required and cannot be blank` })
      continue
    }
    const problem = checkValue(spec, value)
    if (problem) issues.push({ field, message: `"${field}" ${problem}` })
    else out[field] = normalise(spec, value)
  }

  if (issues.length > 0) return { ok: false, reason: 'invalid', issues }

  const bytes = Buffer.byteLength(JSON.stringify(out), 'utf8')
  if (bytes > MAX_RECORD_BYTES) return { ok: false, reason: 'too_large', bytes }
  return { ok: true, data: out }
}

function checkValue(spec: FieldSpec, value: unknown): string | null {
  switch (spec.type) {
    case 'string': {
      if (typeof value !== 'string') return 'must be text'
      const max = spec.maxLength ?? DEFAULT_TEXT_MAX
      return value.length > max ? `must be at most ${max} characters` : null
    }
    case 'url': {
      if (typeof value !== 'string') return 'must be a web address'
      const max = spec.maxLength ?? DEFAULT_TEXT_MAX
      if (value.length > max) return `must be at most ${max} characters`
      try {
        const u = new URL(value)
        return u.protocol === 'https:' || u.protocol === 'http:' ? null : 'must be an http or https address'
      } catch {
        return 'must be a web address'
      }
    }
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? null : 'must be a number'
    case 'boolean':
      return typeof value === 'boolean' ? null : 'must be true or false'
    case 'date': {
      if (typeof value !== 'string') return 'must be a date like 2026-07-04'
      const m = DATE.exec(value)
      if (!m) return 'must be a date like 2026-07-04'
      const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
      return d.toISOString().slice(0, 10) === value ? null : 'is not a real date'
    }
    case 'choice':
      return typeof value === 'string' && (spec.options ?? []).includes(value)
        ? null
        : `must be one of ${(spec.options ?? []).join(', ')}`
    case 'location': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return 'must be a location like { lat: 35.27, lng: -93.13 }'
      }
      const keys = Object.keys(value)
      const { lat, lng } = value as { lat?: unknown; lng?: unknown }
      if (keys.length !== 2 || typeof lat !== 'number' || typeof lng !== 'number') {
        return 'must be a location like { lat: 35.27, lng: -93.13 }'
      }
      if (!(lat >= -90 && lat <= 90) || !(lng >= -180 && lng <= 180)) {
        return 'is not a real place on the map'
      }
      return null
    }
  }
}

/** A fresh copy, so nothing the caller still holds is stored by reference. */
function normalise(spec: FieldSpec, value: unknown): unknown {
  if (spec.type === 'location') {
    const { lat, lng } = value as { lat: number; lng: number }
    return { lat, lng }
  }
  return value
}
