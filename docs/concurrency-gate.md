# Stage 2 concurrency gate report and editor-adapter design

**Gate decision: PASS without fork** — for exactly `@keystatic/core@0.6.10`, using the editor-only browser adapter prototype in this branch. No Keystatic fork, patch, override, or submodule change was used.

**Scope:** this decision clears the #3 concurrency safety gate that blocks #11 (`/client` productionization) and final publication #16. It does **not** mean the package is ready to publish: Stage 3 (GitHub transport), Stage 4 (security/Next.js), Stage 5 (portability), and Stage 6 (release) remain outstanding. No npm publish, registry login, GitHub credentials, real GitHub writes, or deployments were used.

**Environment and commands (reproducible):**

```sh
cd spikes/protocol-concurrency
npm install
npm run typecheck   # tsc --noEmit -> passed
npm test            # builds UI + runs all Playwright suites -> 29 passed (1.1m)
npm run test:protocol    # 2 passed (unmodified 0.6.10 browser flow + fixture equality)
npm run test:concurrency # 16 passed (Stage 2 matrix below)
npm run test:contract    # 11 passed (pin, fixture replay, protocol + guarded server contract)
```

Verified on Windows, Node `v26.15.1`, npm `11.21.3`, Playwright `1.66.1`, Chromium `161.0.8219.4` headless, `@keystatic/core@0.6.10` installed from npm with exact pin. `package-lock.json` is committed; `node_modules`/`dist-ui`/`test-results` are ignored. Browser automation uses local stubs only.

## 1. Owner-approved policy implemented

- Every save and delete must use the **signed repository revision the edit began from**, bound by a per-tab browser adapter.
- Revisions stay **independent across tabs and sessions**. A shared session cookie or cross-tab storage is not used for the current revision.
- Any intervening branch change — even a push to an unrelated file — blocks the save/delete (branch-wide conflict).
- Restored drafts with an **unknown** or **mismatched** base revision are blocked, never silently rebased onto a newer tree.
- Stale, missing, malformed, and invalid revisions are rejected server-side.
- Conflict responses **preserve unsaved editor work and the draft**, show an actionable message, and never silently retry or rebase.
- No GitHub credentials or signing secrets exist in browser code; the browser holds only an opaque signed revision token.

## 2. Server-side design (guarded mode)

Implemented in:

- `spikes/protocol-concurrency/server/revision.ts` — HMAC-SHA256 signed token codec (server-only secret).
- `spikes/protocol-concurrency/server/bridge.ts` — Fetch-based bridge stub with `protocol` and `guarded` modes.
- `spikes/protocol-concurrency/shared/messages.ts` — plain-text conflict/error messages shared with the adapter.
- `spikes/protocol-concurrency/server/repo.ts` — in-memory Git-like repository; atomic check-and-commit with no `await` between head check and branch update.

### Signed revision token

`GET /api/keystatic/tree` mints a token and returns it in the response header `x-keystatic-revision`:

```text
base64url(JSON payload) + "." + base64url(HMAC-SHA256(secret, base64url(JSON payload)))
payload = { v: 1, branch: "main", headOid, treeOid, generation }
```

- The secret is server-side configuration only and never appears in tokens or browser code. In the spike it is an explicitly labelled test-only fixture secret; production takes it from server configuration and must fail closed if missing (Stage 4).
- `headOid` binds the branch's commit; `treeOid` binds its tree; `generation` is a server-side monotonic per-branch counter incremented on every commit. Checking both oid and generation fails closed even if a branch head were ever rewound to an old oid.
- Tokens are stateless to verify, so the bridge can validate them without a shared session store. Production maps `headOid` to GitHub's branch head and passes it as `expectedHeadOid` to GitHub GraphQL `createCommitOnBranch`; the revision is still per-tab because each tab receives and holds its own token in page memory.
- Rotating the secret invalidates all outstanding tokens: requests fail closed with a conflict/error and require reload, never a silent save.

### Guarded request behavior (stub matches production semantics)

| Operation | Revision requirement | Success | Rejections |
|---|---|---|---|
| `GET /api/keystatic/tree` | none (mints token) | `200` tree + `x-keystatic-revision` token; `cache-control: no-store` | `400 Bad Request` if `no-cors` missing |
| `GET /api/keystatic/blob/{sha}/{path}` | requires valid `x-keystatic-revision`; serves bytes from **that token's snapshot**, verifying path and Git blob sha belong to it | `200` bytes + no-store | `428` missing; `400` malformed; `403` invalid signature/wrong branch; `404` path/sha not in that snapshot |
| `POST /api/keystatic/update` | requires valid `x-keystatic-revision`; verifies token signature/branch first, then payload schema/path/size, then head oid + generation atomically at commit time | `200` new tree + **new** `x-keystatic-revision` token + no-store | `428` missing; `400` malformed token or bad payload; `403` invalid signature/wrong branch; `409` stale branch/head/generation; `413` body too large |

Important rejection order and atomicity:

- A missing revision is rejected before body parsing with `428`; malformed/invalid signatures are rejected before payload work; stale conflicts are checked only after payload validation, and the head check plus commit happens synchronously with no await between them in the in-memory repository.
- A stale token produces `409` with body:

```text
Conflict: the branch "main" changed since this page loaded its revision (loaded <old12>, current <new12>). Your work was NOT saved and is still in the editor. Copy your changes if needed, discard the draft, reload the page to load the latest content, then reapply them.
```

- Save and delete both use `POST /update`; stale tokens block both. An unrelated push changes the branch head/generation and therefore blocks even if the edited file itself unchanged. Tests assert the head stays unchanged and no commit is created.
- Successful updates create exactly one commit containing all additions and deletions (rename = addition + deletion in that commit); there is no force-push, automatic retry, or rebase in either server or adapter. Network-ambiguity reconciliation for real GitHub is explicitly Stage 3 work, not solved here by retries.
- Blob reads are snapshot-pinned: an old-but-valid revision token can still read bytes/paths belonging to that old snapshot (consistent page load), while mixing a new path/sha with an old token or an old path/sha with a new token returns `404`. Missing/invalid tokens never read blobs. Tests cover this in `contract.spec.ts`.
- Status/error bodies are plain text because Keystatic 0.6.10 displays `await res.text()` directly in a Notice and does not parse JSON error bodies (see protocol doc).

The Fetch-based handler is framework-independent and directly testable with `new Request(...)`; the Node HTTP wrapper (`server/http-server.ts`) only serves the built UI and forwards `/api/keystatic/*` to it. No real GitHub API or database is used.

## 3. Editor-only browser adapter prototype

Implemented in `spikes/protocol-concurrency/src/adapter.ts` and installed by `src/main.tsx` before `<Keystatic>` mounts. It does not modify Keystatic; it wraps browser primitives the unmodified 0.6.10 editor already uses.

### 3.1 Revision binding (`window.fetch` wrapper)

Per page/tab (plain JavaScript closure state — never a cookie, never localStorage):

- `currentRevision: string | null` starts `null`.
- On `GET /api/keystatic/tree`: forces `cache: 'no-store'`, lets the real request run once, reads `x-keystatic-revision` from an OK response into `currentRevision` (or sets `null` fail-closed if the response is not OK or the header is missing). It never consumes/changes the response body. The latest resolved tree response becomes the tab's revision; overlapping/older tree responses cannot produce a newer revision than the tree the UI actually uses (worst case fail-closed stale conflict).
- On `GET /api/keystatic/blob/...`: attaches `x-keystatic-revision: currentRevision` when present and `cache: 'no-store'`. Server verifies path/blob membership in that snapshot.
- On `POST /api/keystatic/update`: selects the revision to send:
  1. Look up the draft-base sidecar for the current route's draft key (see 3.2).
  2. If a sidecar exists and is `unknown` (no revision recorded): the adapter **does not call the server**; it returns a synthetic `409` plain-text conflict (`MESSAGES.unknownDraftBase`) with `x-keystatic-conflict: draft-base-unknown`. Keystatic displays the message and retains state/draft; no request or commit reaches the server.
  3. If the sidecar has a known revision token: send **that original revision**, even if it differs from the tab's newer `currentRevision` (mismatch/restored draft). The server's head check then rejects with `409`; the stale token is never replaced by the tab revision.
  4. If no sidecar exists (fresh edit whose draft write has not occurred yet, or clean context): send the tab's `currentRevision`; if that is null, no header is sent and the server rejects `428`.
- On an OK update response: reads the new `x-keystatic-revision` token into `currentRevision` (or `null` fail-closed if absent), clears the saved draft key's sidecar and removes the key from `restoredKeys`, so subsequent edits in that tab bind to the new branch revision. The draft itself is then cleared/re-written by Keystatic as part of its normal save flow; any post-save draft write records the new revision as a fresh edit.
- On a non-OK update response: `currentRevision` is unchanged, the sidecar is unchanged, no retry occurs, and the original Response (including the plain-text conflict body) is returned to Keystatic so it preserves editor state and shows the Notice.
- All fetches preserve the original Keystatic headers (`no-cors: 1`, `content-type: application/json`), method, body, and credentials; the adapter adds only the revision header and no-store caching.

No credentials/tokens from GitHub exist anywhere in browser code. The only revision material in the browser is the opaque signed token, which grants no repository access by itself and is validated server-side.

### 3.2 Per-tab draft-base sidecar (`sessionStorage` + IndexedDB interception)

The hard part is drafts. In Keystatic 0.6.10:

- Drafts are stored in IndexedDB database `keystatic`, object store `items`, keyed by arrays like `["collection", "posts", "hello-world"]`, `["collection-create", "posts", ...duplicate]`, or `["singleton", "settings"]`.
- Drafts are shared across tabs of the same origin (IndexedDB is origin-wide).
- `beforeTreeKey` inside a draft is a per-entry tree key, not a branch revision, and Keystatic rewrites it on restore (see critical finding below).

Adapter design:

- **Sidecar storage is per-tab `sessionStorage`**: key `ksb-adapter:draft-base:<encodeURIComponent(JSON.stringify(draftKey))>`, value `{ revision: string | null, unknown: boolean, beforeTreeKey: string | null, source }`. `sessionStorage` is per-tab, survives reloads of that tab, and is empty in a new tab/session. The current revision itself is not stored here; it stays in page memory.
- **Draft key from route**: the adapter derives the same keys Keystatic uses from `window.location.pathname` (and `?duplicate=` for create): `/keystatic/collection/:collection/item/:slug` → `["collection", collection, slug]`; `/keystatic/collection/:collection/create[?duplicate=slug]` → `["collection-create", collection, ...]`; `/keystatic/singleton/:name` → `["singleton", name]`. (This is pinned to Keystatic 0.6.10's hard-coded `/keystatic` router paths and local storage config.)
- **Install before UI mount**: `installKeystaticBridgeAdapter()` wraps `IDBObjectStore.prototype.get/put/delete` for `keystatic/items`, then scans existing drafts in IndexedDB before resolving `ready`; the app awaits `ready` before rendering `<Keystatic>`. Any existing draft without a sidecar is marked `{ revision: null, unknown: true }`.
- **Read interception (`get`)**: when Keystatic reads an existing draft, the adapter adds the draft key to a per-page `restoredKeys` set. If no sidecar exists (legacy draft, cleared storage, new tab/session), it writes an `unknown` sidecar. If a sidecar exists (same-tab reload), it preserves the original base revision.
- **Write interception (`put`)**: Keystatic writes drafts on edits; `put` is synchronous with respect to sidecar updates.
  - If the key is in `restoredKeys` and a sidecar exists: keep the original sidecar untouched. This preserves the original base across Keystatic's mount-time delete/rewrite (see critical finding). The revision is never changed to the current tab revision.
  - If the key is in `restoredKeys` and no sidecar exists: keep it `unknown` (fail closed).
  - Otherwise (fresh edit in this tab, including after a saved reconciliation or after discarding and reloading): record `{ revision: currentRevision, unknown: currentRevision === null, ... }`, overwriting any orphaned sidecar from an earlier discarded draft. This is what lets normal editing work after reload and cleanup.
- **Delete interception (`delete`)**: Keystatic calls `delDraft(key)` in several situations, including spuriously on mount before its async `hasChanged` check resolves. The adapter does **not** clear the sidecar on delete (only logs the observation). Sidecars are cleared/overwritten on successful update or on a later fresh edit after reload; orphaned sidecars are harmless because a fresh edit overwrites them and a restored draft always has `restoredKeys` set.
- **Why per-tab `sessionStorage` instead of shared `localStorage`:** a draft restored in another tab/session has no sidecar there, so it is treated as an unknown base and blocked. This is conservative and keeps tabs/sessions genuinely independent; it also avoids cross-tab sidecar clobbering races. A shared cookie/storage cannot provide these guarantees.

### 3.3 Critical finding: Keystatic 0.6.10 restores drafts and immediately erases their base evidence

During implementation, the first naive adapter used a shared `localStorage` sidecar and cleared it on Keystatic's `delDraft`. The automated restored-draft test **failed**: after reloading a tab at a newer branch revision R1 with an R0 draft on screen, the save succeeded (`200`) and silently saved the old draft on top of R1.

Root cause is in unmodified `@keystatic/core@0.6.10`: `useHasChanged()` returns `false` on its first render until async serialization resolves, so `LocalItemPage`'s effect calls `delDraft(key)` on mount even when a restored draft is displayed; then, after the effect rewrites the draft, Keystatic re-saves the restored state using the current tree's `beforeTreeKey`. A persisted draft's original base is destroyed before the user clicks Save. This is exactly the scenario the gate is meant to catch.

The final adapter fixes it without patching Keystatic by (a) keeping draft-base metadata in per-tab `sessionStorage`, (b) not clearing it on Keystatic's mount-time delete, and (c) tracking `restoredKeys` from IndexedDB reads so a restored draft can only ever reuse its original sidecar revision (or `unknown`). The regression test now asserts the save sends the original R0 token (not the tab's R1 token), receives `409`, preserves the edited input and draft, and writes no commit.

A consequence of this Keystatic behavior is also a usability note: after a conflict, reloading the page alone restores the same draft and remains blocked. The actionable conflict message tells the user to copy changes, discard the draft, reload, then reapply. The recovery path (discard via Reset changes → reload → fresh edit saves at the current revision) is covered by an automated test.

## 4. Required scenario matrix and evidence

All browser tests below run against the real built UI from unmodified `@keystatic/core@0.6.10` in headless Chromium via Playwright. Each test starts a fresh in-memory repository and HTTP server on an ephemeral port, uses no network writes to GitHub, and asserts both UI and wire-level repository state.

| # | Required scenario | Automated test(s) in `spikes/protocol-concurrency/tests/concurrency.spec.ts` | Observed evidence |
|---|---|---|---|
| 1 | Two separate editors changing the same entry | `two separate editors changing the same entry: the stale editor is blocked and keeps its work` | Separate browser contexts both load R0. Editor A saves (200, commit R1). Editor B (still R0) saves: request carries R0 token, server returns 409; B's input/draft/sidecar preserved; repo keeps A's content; exactly 2 update requests, no retry |
| 2 | Two tabs in one session | `two tabs in one session keep revisions independent and the stale tab is blocked` | Tabs share cookies/IndexedDB but have independent in-memory revisions and per-tab sidecars. Tab A saves → R1; Tab B revision remains R0; Tab B save sends R0 → 409; work preserved; no retry |
| 3 | Restored drafts with unknown and mismatched bases | `restored draft with a mismatched base is blocked and sends its original revision, never the newer tab revision`; `restored draft with an unknown base (new tab/session without sidecar) is blocked without sending an update` | Mismatch: external push R1 + same-tab reload; restored draft keeps R0 sidecar, sends R0 (not tab R1 token) → 409; draft/work preserved. Unknown: draft restored in a new tab with empty sessionStorage is marked unknown; Save is blocked locally with actionable 409; zero `/update` requests reach server |
| 4 | Concurrent saves racing each other | `concurrent saves racing each other produce exactly one commit; the loser is blocked and keeps its work` | Two editors click Save concurrently: exactly one 200 and one 409; both sent R0; head's parent is seed (exactly one commit); winner's content persisted; loser retains its text and gets Notice; no retry |
| 5 | Navigation and cache races (stale tree/blob responses, back/forward navigation) | `navigation/cache race: a delayed stale /tree response binds the old revision and cannot save over a newer push`; `...delayed stale /blob response is snapshot-pinned...`; `...reload after an external change fetches fresh tree/blob (no stale HTTP cache)...`; `...back/forward navigation restores the draft with its old revision and cannot save after an intervening push` | Delayed R0 tree/blob responses delivered after push R1 bind R0 token (blob fetches carry R0 token and are snapshot-verified); save → 409; reload after remote change fetches fresh tree/blob and new revision and saves 200; SPA back navigation restores draft with R0 without refetching `/tree`; save → 409 |
| 6 | Unrelated push to the branch between load and save | `an unrelated push to the branch between load and save blocks the save`; `an unrelated push between load and delete blocks the delete and keeps the entry`; `singleton update is also blocked by an unrelated push and preserves its draft/work` | Push touching only `docs/unrelated.txt` changes head; collection save, collection delete, and singleton save all send R0 → 409; no commits/files changed; delete keeps entry/media; work preserved |
| 7 | Unsaved work preserved on conflict | `a conflict response preserves unsaved editor work and a draft with an actionable message and no silent retry` | 409 body includes actionable instructions (conflict, NOT saved, still in editor, copy changes, discard draft, reload, reapply); textarea keeps value; `Unsaved` badge and IndexedDB draft remain; sidecar/revision unchanged; no `update-committed` event; only one update request after 700ms |
| + | Positive controls and server-side contract | `restored draft whose known base still matches the current head saves normally`; `discarding a blocked restored draft and reloading allows a fresh edit at the current revision`; `guarded delete succeeds when the revision is current`; `tests/contract.spec.ts` guarded suite | Known matching draft saves 200 with original token; discard+reload recovery saves 200; guarded delete 200; server rejects missing (`428`), malformed (`400`), invalid signature/wrong branch (`403`), stale (`409`) on update and blob; token has no secret; blob snapshot pinning verified |

Additional Stage 1 coverage in `tests/protocol.spec.ts` (2 tests) and `fixtures/protocol/observed-flow.json` verifies unmodified UI create/edit/rename (addition+deletion)/delete/singleton/upload/media load through the bridge without adapter, plus fail-closed behavior when the adapter is absent on a guarded bridge (blob `428`, forbidden write). The full captured wire flow is compared byte-for-byte to the committed fixture on every run.

## 5. Limitations, productionization notes for #11, and upstream proposal

### Gate conditions and known limitations

- **Pinned to exactly `@keystatic/core@0.6.10`.** The protocol is undocumented and the adapter depends on 0.6.10 internals: local-mode endpoints, `/keystatic` URL paths, draft keys, IndexedDB `keystatic/items` schema, Keystatic's mount-time `delDraft`/rewrite behavior, and image/path conventions. Widening to any other Keystatic version requires re-running this full matrix and re-validating these internals. This support is explicitly not a stable protocol guarantee.
- **Editor-only adapter must install before Keystatic mounts.** It wraps `window.fetch` and `IDBObjectStore.prototype.get/put/delete` for the origin and awaits an IndexedDB draft scan before rendering `<Keystatic>`. Production `/client` must keep this editor-only and not import server secrets/repo credentials. Custom base paths or non-local Keystatic storage kinds are out of scope for this gate.
- **Cross-tab/session restored drafts are conservatively unknown.** Because draft-base metadata is per-tab `sessionStorage`, a draft created in one tab restored in another tab/session is blocked even if its original base equals the current head. This is safe (never rebases) and matches the unknown-base policy. Recovery UX: copy work, discard/reset the draft, reload, reapply. A future version could share base metadata if it remains race-free, but the current design deliberately prefers fail-closed per-tab isolation.
- **No automatic merge/rebase/retry.** Branch-wide conflicts are intentionally strict for the first release; unrelated pushes block saves. Real users must copy/discard/reload/reapply. The conflict text explains this and tests verify work/draft preservation.
- **After a conflict, a plain reload alone restores the same draft and still blocks.** Discarding the draft (Reset changes) before reloading clears it; this is tested. Production could offer a dedicated "copy my work / discard draft / reload" dialog to smooth this.
- **Session secret lifecycle:** rotating the server signing secret invalidates outstanding tokens; requests fail closed with conflict/error text and require reload. Production should document deployment/restart implications (e.g., derive from stable server secret config).
- **Stub vs production GitHub semantics:** `server/repo.ts` is an in-memory Fetch-based stub, not the GitHub implementation. Production must use GitHub GraphQL `createCommitOnBranch` with `expectedHeadOid` (or equivalent atomic conditional ref update), one commit per update, verify `(path, sha)` against the token snapshot on blob reads, never force-push, never blindly retry conflicts, and reconcile ambiguous network failures in Stage 3. The signed revision token format is a prototype contract; production can adapt it as long as the browser contract (per-tab signed token header, server-side stale/missing/invalid rejection, snapshot-pinned reads, atomic head check, no retry) is preserved.
- **Security stage is not in this gate:** no real auth/CSRF/origin enforcement, rate limiting, or GitHub path/schema authorization was hardened here beyond basic safe-path validation and optional `allowedPathPrefixes`. Stage 4 must enforce schema-derived allowed paths, request/file limits, origin/CSRF, auth, and avoid exposing raw upstream errors. The stub's path checks and limits are minimal baseline tests.
- **Blob path limitations:** unmodified Keystatic does not encode `#`, `?`, or `%` in `/blob/{sha}/{path}` URLs; those filenames cannot be fetched without a Keystatic change. Bridge/schema validation must reject them/safe-list slugs and media names.
- **Browser test runtime:** Playwright Chromium is required. CI should install the pinned browser (`npx playwright install chromium`) or provide an equivalent browser; tests run single-worker deterministically (`playwright.config.ts`). No browser runtime blocker was encountered in this environment.

### What #11 can productionize from this proof

The proven adapter design is:

1. Browser adapter installed before Keystatic renders (editor-only bundle; no Node/GitHub credentials).
2. Per-tab in-memory signed revision bound from `GET /tree` and updated from successful `GET /update` responses; missing/failed token handling fails closed.
3. Per-tab `sessionStorage` draft-base sidecar + IndexedDB draft read/write interception (preserve across mount-time `delDraft`, never adopt a newer tab revision for a restored draft, mark missing sidecars unknown, clear/overwrite on successful update or fresh edit).
4. Fetch wrapper adds `x-keystatic-revision` to blob/update (blob uses current tab revision; update uses draft-base sidecar revision if present, otherwise current revision; unknown draft base returns local actionable 409), forces no-store, never retries, never consumes/changes bodies except reading response headers.
5. Server: signed token verification + branch head/generation check on every update, snapshot-pinned blob reads, atomic single-commit updates, plain-text actionable conflict messages (`428` missing, `400` malformed, `403` invalid/wrong branch, `409` stale/rejected, `200` new tree + new token).
6. Port/keep the test matrix in CI as a hard release gate for 0.6.10; any version bump re-runs/adjusts it.

### Upstream extension proposal (fallback / medium-term improvement)

The gate passes without a fork, but the adapter works by wrapping browser/IDB primitives, which is inherently version-coupled. If The Keystatic project accepts an extension, the recommended design is:

1. Add an optional base revision field to `POST /api/keystatic/update` (or a revision header/parameter) and send it from the editor; server rejects stale bases atomically. Keystatic already implements a similar `STALE_DATA` handling path for GitHub storage (fetches ref, compares tree key, offers new-branch dialog) that could be reuseable rather than patching the local path ad hoc.
2. Persist the base revision (or immutable tree identity) inside drafts and do not rewrite it when restoring; fix the local-mode mount effect so `delDraft` is not called before `hasChanged` resolves (or gate it on an explicit user discard/save).
3. Encode blob path segments when building `/blob/{sha}/{path}` so filenames with `#`, `?`, `%` are representable.
4. Document a supported storage adapter hook or the local HTTP protocol as a versioned contract so bridge implementations do not depend on minified internals and IndexedDB schema details.

None of these changes was required to pass the Stage 2 gate for pinned `@keystatic/core@0.6.10`; they are recorded so publication/version-widening decisions have an explicit fallback path.

## 6. Artifact index

- Protocol contract: `docs/protocol-0.6.10.md`
- Captured browser protocol fixture: `spikes/protocol-concurrency/fixtures/protocol/observed-flow.json`
- Spike README and commands: `spikes/protocol-concurrency/README.md`
- Bridge stub: `spikes/protocol-concurrency/server/bridge.ts` (Fetch handler), `server/repo.ts`, `server/revision.ts`, `server/fixtures.ts`, `server/http-server.ts`
- Browser adapter prototype: `spikes/protocol-concurrency/src/adapter.ts`
- Protocol scenario and fake Keystatic config/UI host: `spikes/protocol-concurrency/tests/protocol-scenario.ts`, `src/keystatic.config.ts`, `src/main.tsx`
- Contract tests: `spikes/protocol-concurrency/tests/contract.spec.ts`
- Stage 1 browser tests: `spikes/protocol-concurrency/tests/protocol.spec.ts`
- Stage 2 concurrency tests: `spikes/protocol-concurrency/tests/concurrency.spec.ts`
- Fixture capture script: `spikes/protocol-concurrency/scripts/capture-protocol-fixtures.ts`
