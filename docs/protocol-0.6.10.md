# Keystatic 0.6.10 local editor protocol contract

**Supported version:** exactly `@keystatic/core@0.6.10` (pinned in `spikes/protocol-concurrency/package.json` and `package-lock.json`).

**Status:** Stage 1 protocol feasibility **passed** against the unmodified published package. No Keystatic fork, patch, submodule change, override, or local modification was used. The editor UI in the spike is rendered directly from the installed `@keystatic/core@0.6.10` package.

**Evidence:**

- Published tarball inspected from the npm registry: `https://registry.npmjs.org/@keystatic/core/-/core-0.6.10.tgz`. Relevant code lives in `dist/keystatic-core-ui.js` (browser local fetch calls), `dist/index-9cd2e7e2.js` (tree/blob/draft/tree-key helpers), and `dist/keystatic-core-api-generic.node.js` (the official local-mode API handler used as the compatibility reference).
- Captured real-browser wire fixture (16 exchanges: 4 `GET /tree`, 6 `GET /blob`, 6 `POST /update`):
  `spikes/protocol-concurrency/fixtures/protocol/observed-flow.json`.
- Live browser test that re-runs the flow and requires the wire capture to equal the fixture byte-for-byte:
  `spikes/protocol-concurrency/tests/protocol.spec.ts`.
- Fixture replay and contract tests:
  `spikes/protocol-concurrency/tests/contract.spec.ts`.

The protocol is an undocumented, internal, version-specific compatibility surface of Keystatic's `storage: { kind: 'local' }` mode. It is not a stable public API. The GitHub/cloud storage modes use GitHub's API/GraphQL directly and do **not** use this protocol.

## Transport and authentication assumptions

All three operations are same-origin `fetch()` calls made by the browser editor relative to `/api/keystatic/*`.

| Operation | Method and path                        | Browser request headers (observed)                            |
| --------- | -------------------------------------- | ------------------------------------------------------------- |
| Tree      | `GET /api/keystatic/tree`              | `no-cors: 1`, `accept: */*`                                   |
| Blob      | `GET /api/keystatic/blob/{sha}/{path}` | `no-cors: 1`, `accept: */*`                                   |
| Update    | `POST /api/keystatic/update`           | `no-cors: 1`, `content-type: application/json`, `accept: */*` |

Notes:

- `no-cors: 1` is a custom header name sent by Keystatic, **not** a Fetch `mode: 'no-cors'` request. The observed wire requests are ordinary same-origin requests (`sec-fetch-mode: cors`, `sec-fetch-site: same-origin`). The official local API rejects requests without `no-cors: 1` with `400` and body `Bad Request`.
- Keystatic does not read or validate the `/tree` HTTP status before calling `.json()`; an error response must be plain text and will surface as a runtime error in the UI. `/blob` checks `response.ok` and includes the status plus body text in its error message. `/update` checks `response.ok`, throws `new Error(await res.text())` on failure, and displays that message in a critical Notice while preserving editor state and drafts.
- The browser never needs GitHub credentials. Same-origin cookies/credentials (e.g., site Basic Auth in production) are sent automatically by the browser. Origin/CSRF protection, authentication, and rate limiting belong to the production bridge/Next.js layers; the Stage 1/2 stub deliberately focuses on the protocol and concurrency mechanics.
- The official local API does not set cache headers. The bridge stub sets `cache-control: no-store` on all three operations so the browser cannot serve a stale tree/blob from HTTP cache after the branch changes. The browser adapter also forces `cache: 'no-store'` on these fetches.

## `GET /api/keystatic/tree`

### Request

- `GET /api/keystatic/tree`
- Required header: `no-cors: 1`.
- No query parameters, no body.
- In the unmodified local UI, this is called by `fetchLocalTree('initial')` on mount (and reused from the in-memory tree cache after successful updates; the UI does not refetch `/tree` after a successful `POST /update` because the update response contains the new tree).

### Response

`200 OK`, `content-type: application/json`, body is a JSON **array** of tree entries:

```json
[
  { "path": "content", "mode": "040000", "type": "tree", "sha": "<40-hex>" },
  { "path": "content/posts", "mode": "040000", "type": "tree", "sha": "<40-hex>" },
  { "path": "content/posts/hello-world.json", "mode": "100644", "type": "blob", "sha": "<40-hex>" },
  {
    "path": "public/images/posts/hello-world/cover.png",
    "mode": "100644",
    "type": "blob",
    "sha": "<40-hex>"
  }
]
```

Exact shape and rules verified by fixture and contract tests:

- Every entry has exactly `path`, `mode`, `type`, `sha`.
- `path` is a slash-separated repository path relative to the repository root; no leading slash. The root directory itself is **not** included as an entry.
- Directory entries: `mode: "040000"`, `type: "tree"`. File entries: `mode: "100644"`, `type: "blob"`. Keystatic also understands `120000` as `symlink`; the bridge must reject symlinks/submodules/special modes rather than expose them.
- **Entries must be emitted parent-before-child** (depth-first pre-order): Keystatic's `treeEntriesToTreeNodes()` only attaches a child when its parent directory entry has already created a map. A flat lexicographic sort can put a child before its directory only in limited cases, but arbitrary order can drop entries. The stub emits directories before their descendants and tests assert this invariant for every entry.
- Blob `sha` is the Git blob object id: `sha1("blob " + byteLength + "\0" + contents)` as 40 lowercase hex characters. Keystatic compares these shas to decide whether an addition is unchanged and uses them as blob cache keys.
- Tree/directory `sha` is the Git tree object id computed over the sorted children (the stub computes the standard Git tree hash and Keystatic's `treeSha()` consumes these opaque 40-hex values). Any deterministic 40-hex value that changes when a descendant changes works for tree keys, but standard Git tree shas are used here.
- The official local API returns the whole configured local directory (minus `.gitignore`/`.git`/`node_modules`/`.next`). The production bridge is expected to return only permitted schema-scoped entries; the stub exposes its small fixture repository and supports an optional path allowlist for reads/writes.

### Status and error bodies

| Status | Body          | When                                               |
| ------ | ------------- | -------------------------------------------------- |
| `200`  | JSON array    | Success                                            |
| `400`  | `Bad Request` | Missing `no-cors: 1` (official local API and stub) |
| `404`  | `Not Found`   | Unknown route/method                               |

In guarded mode the same `200` response also carries `x-keystatic-revision` (see `docs/concurrency-gate.md`).

## `GET /api/keystatic/blob/{sha}/{path}`

### Request

The unmodified local UI constructs the URL with a template literal and does **not** call `encodeURIComponent` on the path:

```js
fetch(`/api/keystatic/blob/${oid}/${filepath}`, { headers: { 'no-cors': '1' } });
```

- `oid` is the blob `sha` from the tree entry.
- `filepath` is the full tree entry `path` (e.g. `content/posts/hello-world.json` or `public/images/posts/hello-world/space name.png`).
- Required header: `no-cors: 1`.

### Path parsing, encoding, and lookup rules

The official local handler parses `url.pathname` by stripping `/api/keystatic/`, splitting on `/`, calling `decodeURIComponent` on each segment, and dropping empty segments. The blob handler takes `params[1]` as the expected sha and `params.slice(2).join('/')` as the filepath.

Observed browser behavior (captured in the fixture and contract tests):

| Input path aspect                                  | Wire/URL result                                                                                                        | Server resolution / limitation                                                                                                                                                                                                                                      |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Space in filename (`space name.png`)               | Browser encodes as `space%20name.png`; fixture captures `/blob/<sha>/public/images/posts/hello-world/space%20name.png` | Decodes to `space name.png`; verified `200`                                                                                                                                                                                                                         |
| Non-ASCII UTF-8 (`café image.png`)                 | Browser percent-encodes UTF-8 bytes (`caf%C3%A9%20image.png`)                                                          | `decodeURIComponent` resolves correctly; verified `200`                                                                                                                                                                                                             |
| `?` in filename                                    | Browser treats remainder as query string; `url.pathname` omits it                                                      | Unmodified UI cannot fetch such a file (path is truncated at `?`); schema/bridge must reject or encode                                                                                                                                                              |
| `#` in filename                                    | Browser treats remainder as fragment; fragments are never sent to the server                                           | Unmodified UI cannot fetch such a file; must be rejected                                                                                                                                                                                                            |
| `%` malformed escape                               | `decodeURIComponent` throws                                                                                            | Bridge returns `400 Bad Request` (official handler would throw); reject percent signs in filenames                                                                                                                                                                  |
| Empty segments / trailing slash (`a//b`, `a/`)     | `filter(Boolean)` drops empty segments                                                                                 | Normalized; do not rely on it for path security                                                                                                                                                                                                                     |
| Encoded slash (`%2F`)                              | Decoded inside a segment before joining                                                                                | Ambiguous path handling; bridge validates decoded path strictly                                                                                                                                                                                                     |
| `..` or `.` segments, backslash, NUL/control chars | Encoded or raw                                                                                                         | Rejected with `400` (bridge/local safety rules)                                                                                                                                                                                                                     |
| Allowed directories                                | Schema-derived in official local API (`getAllowedDirectories(config)`)                                                 | Official checks `allowedDirectories.some(prefix => filepath.startsWith(prefix))`; the stub supports an explicit allowlist with directory-prefix or exact-file matching. Production must derive this from the Keystatic schema and reject ambiguous/traversal paths. |

Because the unmodified editor cannot encode `#`, `?`, or `%` in media names, this is a documented protocol limitation, not something the bridge can fix without a Keystatic change. Site schemas and upload validation must keep filenames/slugs in a safe character set.

### Response

`200 OK`, raw file bytes as the body (no JSON/base64 wrapper).

- The stub sets `content-type: application/octet-stream` and `cache-control: no-store`. The unmodified UI only reads `arrayBuffer()` from the response.
- The server must verify that `gitBlobSha(contents)` equals the `{sha}` URL segment and that the path resolves to a blob in the requested snapshot; mismatch or missing path returns `404`.
- Keystatic caches blobs by oid in an in-memory LRU (`blobCache`, max 200) and persists content-addressed blobs in IndexedDB `keystatic-blobs/blobs`. Because oids are content hashes, reused oids are immutable; changing content produces a new oid.
- In guarded mode the request must also carry `x-keystatic-revision`; the bridge serves the blob from that signed snapshot and rejects cross-snapshot path/sha combinations (see `docs/concurrency-gate.md`).

### Status and error bodies

| Status        | Body                                     | When                                                                                               |
| ------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `200`         | Raw bytes                                | Path + sha belong to the snapshot                                                                  |
| `400`         | `Bad Request`                            | Missing `no-cors: 1`, invalid/unsafe path, bad percent escape                                      |
| `404`         | `Not Found`                              | Path absent from snapshot or sha does not match contents (including stale sha in a newer snapshot) |
| `428`         | `Revision required: ...`                 | Guarded mode only: missing revision header                                                         |
| `400` / `403` | `Conflict: ...` / `Revision required...` | Guarded mode only: malformed/invalid/wrong-branch revision token                                   |

## `POST /api/keystatic/update`

### Request

- Required headers: `no-cors: 1` and `content-type: application/json` (exact media type; `application/json; charset=utf-8` is rejected by the official local handler and the stub).
- JSON body with exactly two arrays:

```json
{
  "additions": [
    { "path": "content/posts/hello-world.json", "contents": "<base64 of complete file bytes>" }
  ],
  "deletions": [{ "path": "content/posts/old-file.json" }]
}
```

Payload rules observed and verified:

- `additions[].path` is a full repository path (including any configured path prefix; none in the spike's local config). `additions[].contents` is standard padded base64 (`btoa`) of the **complete** file bytes, not a patch. (The official local decoder and our stub also accept URL-safe base64 variants without padding; the unmodified UI emits standard padded base64.)
- `deletions[].path` contains paths only; there is no contents field.
- The payload contains **no base revision, commit message, branch, author, or entry identity**. It cannot express "only apply if the branch is still at X"; this is the core reason for the Stage 2 browser adapter and signed revision gate.
- File types observed through the unmodified UI:
  - **Edit entry:** additions = changed entry data file (e.g. JSON with updated fields); unchanged files are omitted by Keystatic because it filters additions whose blob sha equals the existing tree entry sha. `deletions` is empty unless a tracked media path changed.
  - **Rename via slug field:** represented as additions of the files at the new path plus deletions of the files at the old path in the **same** POST. For an entry with an image field, Keystatic moves the media file directory from old slug to new slug too (fixture: additions `content/posts/renamed-post.json` + `public/images/posts/renamed-post/cover.png`; deletions `content/posts/hello-world.json` + `public/images/posts/hello-world/cover.png`). A rename is not a distinct operation or Git move.
  - **Image upload:** `fields.image` stores the binary asset under `public/images/posts/<slug>/<fieldKey>.<ext>` and serializes the value as `/images/posts/<slug>/<fieldKey>.<ext>`. For a PNG replacing an existing PNG, the entry JSON path/value is unchanged, so the observed POST contains only one binary addition for `cover.png` with base64 of the uploaded bytes and no deletions. If the extension or field value changes, the entry JSON is also added.
  - **Entry image filename normalization:** on first save, an image field's filename is normalized to the field key (`cover.png`) and the old media path is deleted/added as needed; the fixture seeds canonical names to keep edits minimal. This is Keystatic behavior, not a bridge rule.
  - **Create entry:** additions = the new entry data file path(s); deletions empty. Created slugs come from the slug field (`brand-new-post.json`).
  - **Delete entry:** additions empty; deletions = all files in `initialFiles` for that entry, i.e. the data file plus tracked media files (observed: `content/posts/renamed-post.json` and `public/images/posts/renamed-post/cover.png`). Untracked/orphan files in the same media directory are not deleted.
  - **Singleton update:** additions = the singleton data file (e.g. `content/settings.json`); deletions empty.
- Keystatic computes the updated tree locally in memory before POSTing and hydrates it into its cache; if the POST fails, the in-memory current tree in the React provider is not replaced, the editor state remains dirty, and the draft remains in IndexedDB.

### Response

`200 OK`, `content-type: application/json`, body is the **new full tree array** (same shape and parent-before-child ordering rules as `GET /tree`) after applying all additions and deletions.

- The unmodified UI parses the array as the new tree, hydrates its tree cache from it, computes `treeSha` from the entries, and sets its local tree key. It does not call `GET /tree` after a successful update.
- The bridge stub applies all additions and deletions in one atomic commit (the production design uses GitHub GraphQL `createCommitOnBranch` with `expectedHeadOid`). The official local dev handler writes/deletes files sequentially and is not atomic; the production bridge must not copy that behavior.
- Deletions are validated by the stub: deleting a path that does not exist at the base snapshot returns `400` with `Cannot delete missing path: <path>` and applies nothing. The official local handler uses `fs.rm(..., { force: true })` and tolerates missing files; this stricter check is a bridge contract addition.

### Status and error bodies

| Status        | Body                                                                          | When                                                                                                                                    |
| ------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `200`         | JSON tree array                                                               | Success                                                                                                                                 |
| `400`         | `Bad Request`                                                                 | Missing/incorrect `no-cors` or `content-type`                                                                                           |
| `400`         | `Bad data`                                                                    | Invalid JSON, wrong/extra fields, invalid base64, unsafe/out-of-scope/duplicate/overlapping paths, empty update, too many entries/files |
| `400`         | `Cannot delete missing path: <path>`                                          | Deletion target absent from base snapshot (bridge-specific strictness)                                                                  |
| `413`         | `Payload too large`                                                           | Request body exceeds configured limit                                                                                                   |
| `404`         | `Not Found`                                                                   | Unknown route/method                                                                                                                    |
| `428`         | `Revision required: ...`                                                      | Guarded mode: missing `x-keystatic-revision` (checked before payload parsing)                                                           |
| `400` / `403` | `Conflict: ...`                                                               | Guarded mode: malformed revision (`400`), invalid signature/wrong branch (`403`)                                                        |
| `409`         | `Conflict: the branch "main" changed since this page loaded its revision ...` | Guarded mode: stale revision/head/generation; nothing is written                                                                        |

On any non-2xx update response the unmodified UI shows `await res.text()` in a critical Notice on the page and keeps the editor state/draft intact. In local-mode code there is **no automatic retry or rebase**; the GitHub GraphQL mode has separate `STALE_DATA` retry logic, which is not used by this protocol. Error bodies must therefore be plain, actionable text (HTML/JSON error pages would be shown verbatim).

## Captured fixture and deterministic behaviour

`spikes/protocol-concurrency/fixtures/protocol/observed-flow.json` was captured from a real headless Chromium session driving the unmodified UI against the Fetch-based stub in `protocol` mode. It is deterministic and re-capturing it twice produces the same SHA-256. It records, per step:

1. `load-entry-and-media` — `GET /tree`, then blobs for the entry JSON, `cover.png`, and `space%20name.png`.
2. `edit-entry` — `POST /update` edit.
3. `rename-entry` — `POST /update` rename additions + deletions.
4. `upload-image` — `POST /update` binary image addition.
5. `load-singleton` — `GET /tree` + singleton blob.
6. `update-singleton` — `POST /update` singleton addition.
7. `load-create-form` — `GET /tree`.
8. `create-entry` — `POST /update` creation addition.
9. `load-renamed-entry-and-media` — `GET /tree` + renamed entry/media blobs.
10. `delete-entry` — `POST /update` deletions for entry and tracked media.

Each exchange stores raw wire path (percent-encoded), recorded request headers, raw request body base64, status, recorded response headers (`content-type`, `cache-control`, guarded `x-keystatic-revision` when present), and raw response body base64. `tests/contract.spec.ts` replays every exchange through the Fetch handler and requires byte-for-byte equality, including Git blob shas. `tests/protocol.spec.ts` re-runs the browser flow and requires the live capture to equal the fixture.

The fixture seed repository is deterministic (`server/fixtures.ts`): JSON collection entries `content/posts/hello-world.json` and `second-post.json`, singleton `content/settings.json`, PNG media under `public/images/posts/<slug>/`, and unrelated `docs/unrelated.txt`/`README.md` files. Commit ids in the stub are deterministic over tree/parent/message with fixed author/time, so fixture responses and revision tokens are reproducible with the test-only stub secret (not a real credential).

## Keystatic 0.6.10 behaviours that matter for compatibility

1. **Drafts live in IndexedDB**, database `keystatic`, object store `items`, keyed by arrays such as `["collection", collection, slug]`, `["collection-create", collection, ...optionalDuplicateSlug]`, and `["singleton", singleton]`. Collection/singleton draft values include `{ version: 1, savedAt, slug?, beforeTreeKey, files: Map<string, Uint8Array> }`; create drafts omit `beforeTreeKey`.
2. **Drafts are written on every edit and are shared across tabs** of the same origin (IndexedDB is not per-tab). `beforeTreeKey` is derived from the entry's schema-relevant tree entries via `getTreeKey()` — it is a per-entry file/directory sha concatenation, **not** a branch revision, and cannot prove branch-wide concurrency.
3. **Draft restore hazard in 0.6.10:** on page mount, `useHasChanged()` starts as `false` until async serialization completes, so the draft effect calls `delDraft(key)` even when a restored draft is on screen; it then re-saves the restored draft with the _new_ current tree's `beforeTreeKey`. A restored draft therefore loses its original `beforeTreeKey` and can silently look like it belongs to the newer tree. The Stage 2 adapter works around this without modifying Keystatic by recording draft-base metadata per tab (in-memory + best-effort `sessionStorage`) bound to the exact persisted draft record instance via `__ksbDraftInstanceId`, preserving it across that delete/rewrite, treating missing/mismatched identity as unknown, restoring the losing tab's draft on conflict, and ignoring later/unused tree reads; see `docs/concurrency-gate.md`.
4. **Draft restore warning is UX only:** Keystatic shows a toast when `draft.treeKey` differs from the current `localTreeKey`, but it still allows saving over the newer branch; the local update payload has no stale check.
5. **Image/asset normalization** as described above; `fields.image` media path includes the entry slug directory.
6. **No protocol-level validation of branch freshness** and no atomic write in local mode; both are bridge responsibilities.

## Fork / upstream-extension assessment for Stage 1

Stage 1 requires **no Keystatic fork, patch, or upstream change**: all three operations, every required UI flow, and error display work against unmodified `@keystatic/core@0.6.10` when served by a compliant bridge.

Upstream improvements would make the compatibility layer less fragile, but are not required for 0.6.10 support:

- Include the editing base revision in `POST /update` and in stored drafts, or expose it to the editor (would allow server-side concurrency checks without a browser adapter).
- Do not call `delDraft` on mount before `hasChanged` resolves, and preserve a draft's original base revision when re-saving a restored draft.
- Encode blob path segments (`encodeURIComponent` per segment) when constructing `/blob/{sha}/{path}` so `#`, `?`, and `%` filenames are representable.
- Document the local protocol (or expose a storage adapter interface) instead of relying on internal endpoints and IndexedDB schema.

## Running the protocol tests

From `spikes/protocol-concurrency/` (Node 22/26, npm):

```sh
npm ci
npx playwright install chromium   # or --with-deps on Linux/CI
npm run verify                   # typecheck + build UI + all 38 Playwright tests
npm run test:contract            # 12 tests: pinned version, fixture replay, protocol/guarded contract tests
npm run test:protocol            # 2 tests: real browser Stage 1 flow + fixture equality
npm run test:concurrency         # 24 tests: real browser Stage 2 gate matrix + review regressions
npm run capture:fixtures         # builds UI, then re-captures fixtures/protocol/observed-flow.json
npm run dev                      # manual server; see spike README for modes/URL
```

`.github/workflows/protocol-gate.yml` runs the equivalent locked install, Chromium install, and `npm run verify` for pull requests and pushes to `main`. Playwright 1.66.1 is pinned and uses Chromium (`npx playwright install chromium` if the browser binaries are not already installed).
