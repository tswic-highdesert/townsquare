# Starter creation

The smallest creation that works, written to be copied. `burrito-index` next
door is a finished app; this one is the blank page.

## Use it

1. Copy this folder. While you work locally, put the copy next to it in
   `apps/sandbox/examples/` (for example `apps/sandbox/examples/my-creation/`)
   so the sandbox loads it at startup. Your team's real copy lives in your own
   repo; see CONTRIBUTING.md at the repo root.
2. In `townsquare.json`, change `name`, `tagline`, `description` and `tags`.
   Leave `manifest_version` and `sdk` at `1`.
3. Replace `icon.png` with your own square PNG, SVG or WebP.
4. Restart `pnpm dev` (or `pnpm dev:sandbox` and `pnpm dev:api`). Examples are
   read once, at startup, through the same validator a real upload hits. If
   your folder would be rejected in production, the sandbox terminal says why
   and skips it.
5. Open http://townsquare.localhost:5173, then Browse, and open your creation.

## The files

| File | What it is |
|---|---|
| `townsquare.json` | The manifest. Strict: an unknown key is an error, not ignored |
| `index.html` | The entry document, named by `entry` in the manifest |
| `icon.png` | Named by `icon`. Must be square |
| `README.md` | This file. A bundle may carry `.md`, `.txt`, `.json` and the usual web files |

Everything the creation loads must be a file in this folder. No CDN, no npm at
runtime, no remote scripts: the sandbox serves it with `script-src 'self'`.

## Permissions: declare exactly what you use

This starter declares one permission, `"identity": "handle"`, because it calls
`user.current()`. Everything under `town.*` needs no declaration. A reviewer
reads the permissions block before the code, so an unused permission is a
reason to send a submission back.

What the other entries look like when you need them:

```json
"permissions": {
  "identity": "handle",
  "storage": true,
  "network": ["api.weather.gov"],
  "read": ["senior_service"],
  "write": ["senior_service"]
},
"defines": [
  {
    "type": "senior_service",
    "label": "Senior service",
    "schema": {
      "name": { "type": "string", "required": true, "maxLength": 120 },
      "phone": { "type": "string" },
      "website": { "type": "url" }
    }
  }
]
```

- `storage: true` unlocks `storage.get` and `storage.set`: 64 KB per resident,
  private to your creation. See `burrito-index` for a working example.
- `network` is a list of bare https hostnames (no scheme, port, path or
  wildcard). Each one is compiled into the frame's CSP.
- `read`, `write` and `defines` are for shared town records (`records.*`).

## Two limits to know about

### town.thisWeek answers empty in the local shell

`town.info`, `town.items`, `town.item` and `town.businesses` return real town
data, paged with `nextCursor`. `town.thisWeek` is documented and allowed, but
the shell's data source in `apps/web/src/townData.ts` still answers it with
empty lists. Until it is built, read events with
`town.items({ type: 'event' })` and bucket them yourself.

### Records use practice data locally

`records.*` works. To try it, add a kind under `defines` and list it under
`permissions.write`, then restart the API. On your own computer, every kind an
example defines starts with five made-up practice records, and anything you add
or edit is thrown away on restart, so you can experiment freely. Set
`TOWNSQUARE_PRACTICE_RECORDS=0` to keep records between restarts instead.

Writing needs a signed-in, verified resident, and the first write from an app
asks that resident whether the app may add to the town's records for them.

## Read next

- `packages/sdk/generated/AGENTS.md`: every SDK method, what it requires and
  what it throws
- `spec-manifest-and-sdk.md`: the full contract
- `creation-authoring.md`: how a creation is submitted and reviewed
