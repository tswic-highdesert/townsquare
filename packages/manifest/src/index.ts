/**
 * The `townsquare.json` contract.
 *
 * This schema is the reviewer's whole job: reading a valid manifest should tell
 * you what a creation can reach without reading a line of its code. Everything
 * is default-deny and must be declared, and the runtime bridge enforces the
 * declaration, so an undeclared capability fails closed no matter what the code
 * says.
 *
 * Authoritative spec: docs `spec-manifest-and-sdk.md`.
 */

import { z } from 'zod'

export const MANIFEST_VERSION = 1
export const SDK_MAJOR = 1

/** Per creation, per user. Small on purpose: this is for preferences, not data. */
export const STORAGE_QUOTA_BYTES = 64 * 1024

/**
 * Reserved so a map app has somewhere to ask later without breaking SDK 1.
 * Must be empty at launch.
 */
export const DEVICE_PERMISSIONS = ['geolocation'] as const

const SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/
const RECORD_TYPE = /^[a-z][a-z0-9_]{2,39}$/
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/**
 * A bare hostname. Deliberately strict: no scheme, no port, no path, no
 * wildcard. A declared host is only reviewable if it is unambiguous, and every
 * one of those affordances is a way to smuggle a broader grant past a reviewer.
 *
 * The final label must be alphabetic, which is what rejects a bare IP literal
 * such as `127.0.0.1`. Without that clause an IP parses as a valid hostname and
 * slips past a denylist that only knows the string `localhost`.
 */
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/**
 * Hosts a creation may never declare. Loopback and internal-only suffixes are
 * refused because a creation that can reach them is reaching something the
 * reviewer cannot see, and `.onion` because we will not proxy for it.
 */
const DENIED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
  '.onion',
  '.test',
  '.invalid',
]
const DENIED_HOSTS = new Set(['localhost', 'metadata.google.internal'])

/** Relative POSIX path inside the bundle. No traversal, no absolute, no dotfiles. */
const bundlePath = z
  .string()
  .min(1)
  .max(255)
  .refine((p) => !p.startsWith('/'), { message: 'must be relative, not absolute' })
  .refine((p) => !p.split('/').includes('..'), { message: 'must not contain ".."' })
  .refine((p) => !p.split('/').some((seg) => seg.startsWith('.')), {
    message: 'must not contain dotfiles',
  })
  .refine((p) => !p.includes('\\'), { message: 'must use POSIX separators' })

/**
 * The kinds of detail a record can hold.
 *
 * Small and readable on purpose (issue #7, T8): a moderator should be able to
 * read a kind's shape without knowing JSON Schema. `boolean` is yes/no,
 * `choice` is pick-one-from-a-list and names its `options`, and `location` is a
 * map point held as `{ lat, lng }`. These three were added before launch
 * (issue #7, question 21) because a field's format cannot change afterwards.
 */
export const FIELD_TYPES = ['string', 'number', 'boolean', 'date', 'url', 'choice', 'location'] as const
export type FieldType = (typeof FIELD_TYPES)[number]

const CHOICE_OPTION = /^[a-z0-9][a-z0-9_-]{0,39}$/

const fieldSchema = z
  .object({
    type: z.enum(FIELD_TYPES),
    required: z.boolean().optional(),
    maxLength: z.number().int().positive().max(10_000).optional(),
    /** Only on `choice`: the values a resident can pick from. */
    options: z
      .array(z.string().regex(CHOICE_OPTION, 'lowercase, digits, - and _; up to 40 chars'))
      .min(2)
      .max(50)
      .optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    if (f.type === 'choice') {
      if (!f.options) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'], message: 'a choice field lists its options' })
      } else if (new Set(f.options).size !== f.options.length) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'], message: 'options must be distinct' })
      }
    } else if (f.options) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'], message: 'only a choice field has options' })
    }
    if (f.maxLength !== undefined && f.type !== 'string' && f.type !== 'url') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['maxLength'], message: 'only string and url fields have a maxLength' })
    }
  })

export type FieldSpec = z.infer<typeof fieldSchema>

/**
 * The town's built-in kinds, which apps cannot define, write or claim.
 *
 * Apps read these through `town.*` with no declaration, and they are changed
 * only through the existing correction flow (issue #7, question 22).
 */
export const BUILT_IN_KINDS: readonly string[] = Object.freeze([
  'event',
  'notice',
  'story',
  'business',
  'collection',
  'photo',
])

const recordTypeName = z
  .string()
  .regex(RECORD_TYPE, 'snake_case, 3 to 40 chars')
  .refine((t) => !BUILT_IN_KINDS.includes(t), {
    message: 'this is one of the town\'s built-in kinds: read it through `town.*`; it is changed only through corrections',
  })

/**
 * A record type this creation introduces to the town.
 *
 * Types are town-wide and the definer holds no claim over them: ownership of a
 * shared fact is a strange thing to assert, and a claim would let an abandoned
 * creation hold a town's data hostage. Evolution is additive only, enforced
 * outside this schema where the existing town types are known.
 */
const definesSchema = z.object({
  type: recordTypeName,
  label: z.string().min(1).max(60),
  schema: z.record(fieldSchema).refine((s) => Object.keys(s).length > 0, {
    message: 'a defined type needs at least one field',
  }),
})

const permissionsSchema = z
  .object({
    /**
     * There is deliberately no level above `handle`. An email or a real name
     * should not be reachable from a creation at all, so the escalation simply
     * does not exist rather than being guarded.
     */
    identity: z.enum(['none', 'handle']).default('none'),

    /**
     * Record types only, and note what is absent: ingested town content
     * (events, notices, businesses) is read through `town.*` and needs no
     * declaration. An earlier draft mixed both namespaces here, which matters
     * because models copy examples.
     */
    read: z.array(recordTypeName).max(20).default([]),
    write: z.array(recordTypeName).max(10).default([]),

    network: z
      .array(
        z
          .string()
          .regex(HOSTNAME, 'bare https hostname: no scheme, port, path or wildcard')
          .refine((h) => !DENIED_HOSTS.has(h), { message: 'host is not allowed' })
          .refine((h) => !DENIED_HOST_SUFFIXES.some((s) => h.endsWith(s)), {
            message: 'internal and loopback hosts are not allowed',
          }),
      )
      .max(10)
      .default([]),

    storage: z.boolean().default(false),

    device: z
      .array(z.enum(DEVICE_PERMISSIONS))
      .max(0, 'device permissions are reserved and must be empty at launch')
      .default([]),
  })
  .strict()

/**
 * Note `.strict()` on every object. A typo'd `permisions` block must fail loudly
 * rather than silently mean "no permissions", which would look like a
 * well-behaved app to both the validator and the reviewer.
 */
export const manifestSchema = z
  .object({
    manifest_version: z.literal(MANIFEST_VERSION),
    sdk: z.literal(SDK_MAJOR),

    name: z.string().min(1).max(60),
    tagline: z.string().min(1).max(100),
    description: z.string().min(1).max(2000),
    version: z.string().regex(SEMVER, 'semver, e.g. 1.2.0'),
    tags: z.array(z.string().regex(/^[a-z][a-z0-9-]{1,23}$/)).max(5).default([]),

    entry: bundlePath,
    icon: bundlePath,

    display: z
      .object({
        surface: z.enum(['full', 'card']).default('full'),
        height: z.union([z.literal('auto'), z.number().int().min(200).max(4000)]).default('auto'),
      })
      .strict()
      .default({ surface: 'full', height: 'auto' }),

    permissions: permissionsSchema.default({}),

    defines: z.array(definesSchema).max(5).default([]),

    /**
     * Echoed back by the platform on versions after the first. Present so a
     * builder can confirm which creation they are updating; never used as the
     * source of truth.
     */
    slug: z.string().regex(SLUG).optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    // `author` and `id` are impersonation holes wearing different hats: one
    // claims who made it, the other claims which creation it *is*. Both are
    // platform-assigned. A manifest asserting either is an attempt, not a typo,
    // so this is an error rather than a stripped field.
    for (const forbidden of ['author', 'id'] as const) {
      if (forbidden in (m as Record<string, unknown>)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [forbidden],
          message: `\`${forbidden}\` is assigned by the platform and must not appear in the manifest`,
        })
      }
    }

    // Writing a type you neither define nor declare readable is almost always a
    // mistake in generated code, and it is cheap to catch here.
    const defined = new Set(m.defines.map((d) => d.type))
    for (const t of m.permissions.write) {
      if (!defined.has(t) && !m.permissions.read.includes(t)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['permissions', 'write'],
          message: `writes "${t}" but neither defines it nor declares it under read`,
        })
      }
    }

    // A defined type nobody can reach is dead weight in the review.
    for (const d of m.defines) {
      if (!m.permissions.read.includes(d.type) && !m.permissions.write.includes(d.type)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['defines'],
          message: `defines "${d.type}" but never reads or writes it`,
        })
      }
    }
  })

export type Manifest = z.infer<typeof manifestSchema>
export type Permissions = Manifest['permissions']
export type Defines = Manifest['defines'][number]

export type ParseResult =
  | { ok: true; manifest: Manifest }
  | { ok: false; issues: Array<{ path: string; message: string }> }

/** Parse without throwing, because every caller wants the issue list. */
export function parseManifest(input: unknown): ParseResult {
  const result = manifestSchema.safeParse(input)
  if (result.success) return { ok: true, manifest: result.data }
  return {
    ok: false,
    issues: result.error.issues.map((i) => ({
      path: i.path.join('.') || '(root)',
      message: i.message,
    })),
  }
}

/**
 * Additive-only evolution against the types a town already has.
 *
 * First definer wins on the original shape. A later creation may add optional
 * fields and may never retype, narrow, or remove an existing one, so an app
 * built against the old shape keeps working. Residents will not maintain their
 * creations, which is exactly why the platform has to guarantee this.
 */
export function checkDefinesCompatible(
  proposed: Defines,
  existing: Defines | undefined,
): Array<{ path: string; message: string }> {
  if (!existing) return []
  const issues: Array<{ path: string; message: string }> = []

  for (const [field, prev] of Object.entries(existing.schema)) {
    const next = proposed.schema[field]
    if (!next) {
      issues.push({
        path: `defines.${proposed.type}.${field}`,
        message: `removes existing field "${field}"; town types are additive only`,
      })
      continue
    }
    if (next.type !== prev.type) {
      issues.push({
        path: `defines.${proposed.type}.${field}`,
        message: `retypes "${field}" from ${prev.type} to ${next.type}; town types are additive only`,
      })
    }
    if (next.required && !prev.required) {
      issues.push({
        path: `defines.${proposed.type}.${field}`,
        message: `makes existing field "${field}" required, which invalidates existing rows`,
      })
    }
    // A choice may gain options and never lose one: an existing record holding
    // the removed option would stop validating the next time anyone edited it.
    for (const option of prev.options ?? []) {
      if (next.type === prev.type && !(next.options ?? []).includes(option)) {
        issues.push({
          path: `defines.${proposed.type}.${field}`,
          message: `removes option "${option}" from "${field}"; existing records may hold it`,
        })
      }
    }
    if (prev.maxLength !== undefined && (next.maxLength ?? Infinity) < prev.maxLength) {
      issues.push({
        path: `defines.${proposed.type}.${field}`,
        message: `narrows maxLength on "${field}" from ${prev.maxLength}; existing rows may not fit`,
      })
    }
  }

  // New fields must be optional, or every existing row is instantly invalid.
  for (const [field, next] of Object.entries(proposed.schema)) {
    if (!existing.schema[field] && next.required) {
      issues.push({
        path: `defines.${proposed.type}.${field}`,
        message: `adds required field "${field}"; new fields on an existing type must be optional`,
      })
    }
  }

  return issues
}

/**
 * The kind as it stands after a compatible later definition is published.
 *
 * Kinds grow for everyone (issue #7, question 19): a field a later creation
 * adds becomes part of the town's kind, and every creation reading the kind
 * sees it. Existing fields keep their type and requiredness; a choice gains any
 * new options and a text field keeps the larger of the two limits. The label
 * stays the first definer's, because renaming a shared kind under everybody is
 * not an additive change.
 *
 * Call only after `checkDefinesCompatible` has returned no issues.
 */
export function mergeDefines(existing: Defines, proposed: Defines): Defines {
  const schema: Record<string, FieldSpec> = {}
  for (const [field, prev] of Object.entries(existing.schema)) {
    const next = proposed.schema[field]
    const merged: FieldSpec = { ...prev }
    if (prev.options || next?.options) {
      merged.options = [...new Set([...(prev.options ?? []), ...(next?.options ?? [])])]
    }
    if (prev.maxLength !== undefined) {
      merged.maxLength = Math.max(prev.maxLength, next?.maxLength ?? prev.maxLength)
    } else if (next && next.maxLength === undefined) {
      delete merged.maxLength
    }
    schema[field] = merged
  }
  for (const [field, next] of Object.entries(proposed.schema)) {
    if (!schema[field]) schema[field] = { ...next, required: false }
  }
  return { type: existing.type, label: existing.label, schema }
}

/**
 * Existing kinds that look like the same thing as a new one (issue #7, T15).
 *
 * A near-duplicate kind splits the town's data between two names forever, and
 * there is no merge. This is a hint for the builder and the reviewer, never a
 * refusal: `license_plate_camera` beside `flock_camera` is very likely the same
 * fact, but `bus_stop` beside `bike_stop` is not, and only a person can tell.
 *
 * Two kinds look alike when their names share a meaningful word (`camera`),
 * their labels do, or at least half the fields of the smaller one have the same
 * name in the other.
 */
export function similarKinds(
  proposed: Defines,
  existing: Iterable<Defines>,
): Array<{ type: string; why: string }> {
  const out: Array<{ type: string; why: string }> = []
  const nameWords = words(proposed.type.split('_'))
  const labelWords = words(proposed.label.toLowerCase().split(/[^a-z0-9]+/))
  const fields = Object.keys(proposed.schema)

  for (const other of existing) {
    if (other.type === proposed.type) continue
    const sharedName = [...words(other.type.split('_'))].filter((w) => nameWords.has(w))
    if (sharedName.length > 0) {
      out.push({ type: other.type, why: `its name also has "${sharedName.join('", "')}"` })
      continue
    }
    const sharedLabel = [...words(other.label.toLowerCase().split(/[^a-z0-9]+/))].filter((w) =>
      labelWords.has(w),
    )
    if (sharedLabel.length > 0) {
      out.push({ type: other.type, why: `its label also has "${sharedLabel.join('", "')}"` })
      continue
    }
    const otherFields = Object.keys(other.schema)
    const sharedFields = fields.filter((f) => otherFields.includes(f))
    const smaller = Math.min(fields.length, otherFields.length)
    if (sharedFields.length >= 2 && sharedFields.length * 2 >= smaller) {
      out.push({ type: other.type, why: `it has the same fields: ${sharedFields.join(', ')}` })
    }
  }
  return out
}

/** Words too general to say two kinds are about the same thing. */
const GENERIC_WORDS = new Set([
  'a', 'an', 'and', 'the', 'of', 'in', 'on', 'at', 'for', 'to', 'my', 'our', 'town', 'local',
  'item', 'items', 'record', 'records', 'thing', 'things', 'info', 'data', 'list', 'entry', 'log',
  'report', 'spot', 'place', 'location', 'point', 'type', 'kind',
])

function words(parts: string[]): Set<string> {
  const out = new Set<string>()
  for (const raw of parts) {
    if (raw.length < 3 || GENERIC_WORDS.has(raw)) continue
    // "cameras" and "camera" are the same word for this purpose.
    out.add(raw.endsWith('s') && raw.length > 3 ? raw.slice(0, -1) : raw)
  }
  return out
}
