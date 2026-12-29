# Stage 2 concurrency gate report and editor-adapter design

**Gate decision: PASS without fork** — for exactly `@keystatic/core@0.6.10`, using the editor-only browser adapter prototype in this branch. No Keystatic fork, patch, override, or submodule change was used. The PASS claim was re-validated after the PR #19 review blockers (cross-tab draft-instance substitution, missing-metadata fallback, unsaved-draft loss after conflict) were fixed and covered by real-browser regressions.

**Scope:** this decision clears the #3 concurrency safety gate that blocks #11 (`/client` productionization) and final publication #16. It does **not** mean the package is ready to publish: Stage 3 (GitHub transport), Stage 4 (security/Next.js), Stage 5 (portability), and Stage 6 (release) remain outstanding. No npm publish, registry login, GitHub credentials, real GitHub writes, or deployments were used.

**Environment and commands (reproducible):**

```sh
cd spikes/protocol-concurrency
npm ci
npx playwright install --with-deps chromium   # or `npx playwright install chromium` where OS deps are already present
npm run verify                              # tsc --noEmit + vite build + all Playwright suites -> 38 passed (1.6m)
npm run test:contract                       # 12 passed (pin, fixture replay, protocol + guarded server contract)
npm run test:protocol                       # 2 passed (unmodified 0.6.10 browser flow + fixture equality)
npm run test:concurrency                    # 24 passed (Stage 2 matrix + review regressions in real Chromium)
```

Verified on Windows, Node `v26.15.1`, npm `11.21.3`, Playwright `1.66.1`, Chromium `161.0.8219.4` headless, `@keystatic/core@0.6.10` installed from npm with exact pin. `package-lock.json` is committed; `node_modules`/`dist-ui`/`test-results` are ignored. Browser automation uses local stubs only.

**CI evidence:** `.github/workflows/protocol-gate.yml` is a separate, self-contained workflow (does not touch `.github/workflows/ci.yml`). On pull requests and pushes to `main` it checks out the repo, sets up Node 22 with npm cache, runs `npm ci`, installs Chromium with `npx playwright install --with-deps chromium`, and runs `npm run verify` with `working-directory: spikes/protocol-concurrency`. The same locked install (`npm ci`), Chromium setup (`npx playwright install chromium` on Windows where `--with-deps` is not applicable), and `npm run verify` were run locally; the committed suite includes every review regression below.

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

- Interception is **scoped to the editor origin**: only same-origin `/api/keystatic/*` requests are inspected or modified. Foreign-origin requests pass straight through to the original `fetch` and never change this tab's revision/base state (covered by a real-browser regression test).
- `currentRevision: string | null` starts `null`. It is the **immutable edit base for the loaded editor context** until this tab itself makes a successful commit.
- On `GET /api/keystatic/tree`: the **first-initiated** tree request for this page context binds the edit base. The adapter forces `cache: 'no-store'`, lets the real request run once, and reads `x-keystatic-revision` from an OK response into `currentRevision` (or sets `null` fail-closed if the request rejects, the response is not OK, or the header is missing). It never consumes/changes the response body. Later or **overlapping** same-origin `/tree` reads (for example an extra prefetch while the form is still mounted) are forwarded for compatibility but **never replace** the loaded context's edit base; they are logged as `tree-response-ignored`. A failed first tree response therefore stays fail-closed even if another tree read later succeeds.
- On `GET /api/keystatic/blob/...`: attaches `x-keystatic-revision: currentRevision` when present and `cache: 'no-store'`. Server verifies path/blob membership in that snapshot.
- On `POST /api/keystatic/update`: selects the revision to send:
  1. Look up the draft base for the current route's draft key in the adapter's in-memory per-tab draft-base map (see 3.2; persisted to `sessionStorage` best-effort).
  2. If the base is `unknown` (no provable revision recorded) **or** the key was restored in this page and has no provable base: the adapter **does not call the server**; it returns a synthetic `409` plain-text conflict (`MESSAGES.unknownDraftBase`) with `x-keystatic-conflict: draft-base-unknown`. Keystatic displays the message and retains state/draft; no request or commit reaches the server. A restored key never falls back to the tab revision.
  3. If the base has a known revision token: send **that original revision**, even if it differs from the tab's newer `currentRevision` (mismatch/restored draft). The server's head check then rejects with `409`; the stale token is never replaced by the tab revision.
  4. If no draft base exists at all (clean context, or a fresh edit whose draft write has not occurred yet): send the tab's immutable `currentRevision`; if that is null, no header is sent and the server rejects `428`.
- On an OK update response: reads the new `x-keystatic-revision` token into `currentRevision` (or `null` fail-closed if absent), clears the saved draft key's base/sidecar and recovery snapshot and removes the key from `restoredKeys`, so subsequent edits in that tab bind to the new branch revision. The draft itself is then cleared/re-written by Keystatic as part of its normal save flow; any post-save draft write records the new revision as a fresh edit.
- On a non-OK update response (or the local unknown-base `409`): `currentRevision` and the base are unchanged, no retry occurs, the original Response (including the plain-text conflict body) is returned to Keystatic so it preserves editor state and shows the Notice, and the adapter **restores this tab's latest draft snapshot** into shared IndexedDB if the record was deleted/replaced while this tab was editing (see 3.2), so a reload keeps the losing tab's actual contents.
- All intercepted fetches preserve the original Keystatic headers (`no-cors: 1`, `content-type: application/json`), method, body, and credentials; the adapter adds only the revision header and no-store caching.

No credentials/tokens from GitHub exist anywhere in browser code. The only revision material in the browser is the opaque signed token, which grants no repository access by itself and is validated server-side.

### 3.2 Per-tab draft base bound to the exact persisted draft instance (`sessionStorage` + IndexedDB interception)

The hard part is drafts. In Keystatic 0.6.10:

- Drafts are stored in IndexedDB database `keystatic`, object store `items`, keyed by arrays like `["collection", "posts", "hello-world"]`, `["collection-create", "posts", ...duplicate]`, or `["singleton", "settings"]`, with values `{ version, savedAt, slug?, beforeTreeKey, files: Map<string, Uint8Array> }`.
- Drafts are shared across tabs of the same origin (IndexedDB is origin-wide), so a key alone does not identify which tab's draft content is currently stored.
- `beforeTreeKey` inside a draft is a per-entry tree key, not a branch revision, and Keystatic rewrites it on restore (see critical finding below).

Adapter design:

- **Exact draft-instance identity**: on every intercepted draft `put`, the adapter generates a unique adapter instance id and stores it on the persisted record as `__ksbDraftInstanceId` (superstruct's `type` in Keystatic 0.6.10 tolerates and preserves the extra field on read; Keystatic builds a fresh record on its restore rewrite and the adapter assigns a fresh id on that put). The sidecar records `{ revision: string | null, unknown: boolean, beforeTreeKey: string | null, source, instanceId: string }`.
- **Base storage is per-tab memory with best-effort `sessionStorage` persistence**: key `ksb-adapter:draft-base:<encodeURIComponent(JSON.stringify(draftKey))>`. The in-memory `Map` is authoritative for the page and survives runtime storage failures; `sessionStorage` (per-tab, survives reloads of that tab, empty in a new tab/session) persists bases across reloads. If `sessionStorage` is unavailable or throws, the adapter still keeps `unknown`/known state in memory and fails closed on save; it never falls back to the latest tree revision. The current revision itself is not stored here; it stays in page memory.
- **Draft key from route**: the adapter derives the same keys Keystatic uses from `window.location.pathname` (and `?duplicate=` for create): `/keystatic/collection/:collection/item/:slug` → `["collection", collection, slug]`; `/keystatic/collection/:collection/create[?duplicate=slug]` → `["collection-create", collection, ...]`; `/keystatic/singleton/:name` → `["singleton", name]`. (This is pinned to Keystatic 0.6.10's hard-coded `/keystatic` router paths and local storage config.)
- **Install before UI mount / startup reconciliation**: `installKeystaticBridgeAdapter()` wraps `IDBObjectStore.prototype.get/put/delete` for `keystatic/items` (saving the raw methods for internal recovery writes), then scans existing drafts in IndexedDB before resolving `ready`; the app awaits `ready` before rendering `<Keystatic>`. For each existing record, a persisted sidecar is preserved **only if its `instanceId` matches the record's `__ksbDraftInstanceId`**; otherwise (missing sidecar, legacy record without an instance id, or sidecar from a different draft instance) the record is marked `{ revision: null, unknown: true, instanceId: <record id or null> }`. Sidecars whose draft record no longer exists (for example after discard/reset + reload) are removed during startup reconciliation, so a later delete is not blocked by an orphaned unknown sidecar.
- **Read interception (`get`)**: when Keystatic reads an existing draft, the adapter adds the draft key to per-page `restoredKeys` and validates the base's `instanceId` against the actual record's `__ksbDraftInstanceId` (using the in-memory base, or a persisted sidecar only if its identity matches). On mismatch or missing/unprovable metadata it replaces the base with `unknown` and logs the mismatch; a sidecar never authorizes a different record instance that happens to share the key.
- **Write interception (`put`)**: Keystatic writes drafts on edits; `put` binds the base and the exact stored record synchronously:
  - If the key is in `restoredKeys`: keep the original base revision if it was known, otherwise keep `unknown`; never adopt the tab's current revision. Assign a fresh instance id to the newly written record and update the sidecar to that new instance while preserving the original base. This preserves the original base across Keystatic's mount-time delete/rewrite (see critical finding).
  - Otherwise (fresh edit in this tab, including after a saved reconciliation or after discarding and reloading): bind to the tab's immutable context base (`revision: currentRevision`, `unknown: currentRevision === null`), assign a fresh instance id, and overwrite any orphaned sidecar from an earlier discarded draft. This is what lets normal editing work after reload and cleanup.
  - The adapter also keeps the latest `{key, record, base}` snapshot for this tab in memory for conflict recovery.
- **Delete interception (`delete`)**: Keystatic calls `delDraft(key)` in several situations, including spuriously on mount before its async `hasChanged` check resolves. If the key is in `restoredKeys`, the base is preserved and only logged (`draft-delete-observed-preserved-base`); if it is not a restored key, the adapter clears that key's base/sidecar and recovery snapshot. Orphaned sidecars for absent records are also removed at startup reconciliation. Successful updates clear the base explicitly.
- **Conflict recovery copy**: on any non-OK update (including the local unknown-base `409`), the adapter writes this tab's latest draft snapshot back into IndexedDB if the shared record is absent or has a different instance id, and points the sidecar at that restored instance/base. This fixes the two-tab case where the winning tab's successful save deletes the shared draft record before the losing tab's `409`; reloading the losing tab now restores its actual text and remains blocked against the stale base.
- **Why per-tab metadata instead of shared `localStorage`:** sidecars stay per-tab and are bound to exact draft instances, so a draft written/restored in another tab or session (or a shared record replaced by another tab) has no matching sidecar identity in this tab and is treated as an unknown base and blocked. This keeps tabs/sessions genuinely independent; a shared cookie/storage cannot provide these guarantees.

### 3.3 Critical finding: Keystatic 0.6.10 restores drafts and immediately erases their base evidence

During implementation, the first naive adapter used a shared `localStorage` sidecar and cleared it on Keystatic's `delDraft`. The automated restored-draft test **failed**: after reloading a tab at a newer branch revision R1 with an R0 draft on screen, the save succeeded (`200`) and silently saved the old draft on top of R1.

Root cause is in unmodified `@keystatic/core@0.6.10`: `useHasChanged()` returns `false` on its first render until async serialization resolves, so `LocalItemPage`'s effect calls `delDraft(key)` on mount even when a restored draft is displayed; then, after the effect rewrites the draft, Keystatic re-saves the restored state using the current tree's `beforeTreeKey`. A persisted draft's original base is destroyed before the user clicks Save. This is exactly the scenario the gate is meant to catch.

The final adapter fixes it without patching Keystatic by (a) keeping draft-base metadata in per-tab memory plus best-effort `sessionStorage`, (b) binding each base to the exact persisted draft instance via `__ksbDraftInstanceId` and verifying that identity during startup scan and every read, (c) not clearing a restored draft's base on Keystatic's mount-time delete while clearing non-restored deletes and orphaned sidecars on reload, (d) tracking `restoredKeys` so a restored draft can only ever reuse its original base revision (or `unknown`), and (e) restoring the losing tab's draft snapshot on conflict. The regression test asserts the save sends the original R0 token (not the tab's R1 token), receives `409`, preserves the edited input and draft, and writes no commit.

**Review-blocker hardening (all real-browser regressions in `tests/concurrency.spec.ts`):**

- **Cross-tab shared draft replacement (blocker):** checks that when tab A has an R1 sidecar but tab B overwrote the shared IndexedDB draft record with an R0 draft, reloading A sees the identity mismatch, marks the base unknown, displays the record, and blocks Save locally (`409`, zero update requests, R1 content untouched) instead of accepting a stale `200`. A companion test covers the CodeRabbit provenance scenario (tab B's R1 sidecar with a record replaced by tab A's R0 draft).
- **Missing metadata / storage failures / tree reads (blocker):** with `sessionStorage` throwing for every access, an R0 draft reloaded after an R1 push still fails closed from in-memory unknown state (no fallback to the tab's R1 revision). A second same-origin `GET /tree` at R1 while the R0 form is mounted before typing, and an overlapping R1 tree read that resolves before the delayed R0 tree response, are both ignored: the edit base stays R0 and Save sends the R0 token → server `409`. Cross-origin `/api/keystatic/*` requests are passed through without revision headers or state changes.
- **Unsaved draft recovery after `409` (high):** following the two-tab flow, the winning tab's save deletes the shared IndexedDB draft; when the losing tab then receives `409`, the adapter restores its latest draft snapshot with its real contents and stale base. Reloading the losing tab shows its saved-before-reload textarea contents, keeps the draft record, and a subsequent save still returns `409`.
- **Orphaned sidecar cleanup:** discarding a blocked restored draft, reloading (startup scan removes the orphaned sidecar), and deleting the entry succeeds (`200`) with no local unknown-base `409`.

A consequence of this Keystatic behavior is also a usability note: after a conflict, reloading the page alone restores the same draft and remains blocked. The actionable conflict message tells the user to copy changes, discard the draft, reload, then reapply. The recovery path (discard via Reset changes → reload → fresh edit saves at the current revision) is covered by an automated test.

## 4. Required scenario matrix and evidence

All browser tests below run against the real built UI from unmodified `@keystatic/core@0.6.10` in headless Chromium via Playwright. Each test starts a fresh in-memory repository and HTTP server on an ephemeral port, uses no network writes to GitHub, and asserts both UI and wire-level repository state.

| # | Required scenario | Automated test(s) in `spikes/protocol-concurrency/tests/concurrency.spec.ts` | Observed evidence |
|---|---|---|---|
| 1 | Two separate editors changing the same entry | `two separate editors changing the same entry: the stale editor is blocked and keeps its work` | Separate browser contexts both load R0. Editor A saves (200, commit R1). Editor B (still R0) saves: request carries R0 token, server returns 409; B's input/draft/sidecar preserved; repo keeps A's content; exactly 2 update requests, no retry |
| 2 | Two tabs in one session | `two tabs in one session keep revisions independent and the stale tab is blocked`; `a 409 conflict restores the losing tab draft so a reload keeps its content` | Tabs share cookies/IndexedDB but have independent in-memory revisions and per-tab base metadata. Tab A saves → R1; Tab B revision remains R0; Tab B save sends R0 → 409; work preserved; no retry. In the losing-draft regression, A's successful save deletes the shared draft, B's 409 restores B's exact draft snapshot (contents asserted), and reloading B shows `Tab B must survive 409` with draft record intact while a subsequent save still returns 409 |
| 3 | Restored drafts with unknown and mismatched bases | `restored draft with a mismatched base is blocked and sends its original revision, never the newer tab revision`; `restored draft with an unknown base (new tab/session without sidecar) is blocked without sending an update`; `restored R0 draft with sessionStorage unavailable fails closed after an unrelated R1 push` | Mismatch: external push R1 + same-tab reload; restored draft keeps R0 base, sends R0 (not tab R1 token) → 409; draft/work preserved; events waited explicitly. Unknown: draft restored in a new tab with empty sessionStorage is marked unknown; Save is blocked locally with actionable 409; zero `/update` requests reach server. Storage failure: with `sessionStorage` throwing on every access, the R0 draft restored after an R1 push is still blocked locally from in-memory metadata; no update request, R1 content untouched, draft preserved |
| 4 | Concurrent saves racing each other | `concurrent saves racing each other produce exactly one commit; the loser is blocked and keeps its work` | Two editors click Save concurrently: exactly one 200 and one 409; both sent R0; head's parent is seed (exactly one commit); winner's content persisted; loser retains its text and gets Notice; no retry |
| 5 | Navigation and cache races (stale tree/blob responses, back/forward navigation, overlapping/unused tree reads) | `navigation/cache race: a delayed stale /tree response binds the old revision and cannot save over a newer push`; `...delayed stale /blob response is snapshot-pinned...`; `...reload after an external change fetches fresh tree/blob (no stale HTTP cache)...`; `...back/forward navigation restores the draft with its old revision and cannot save after an intervening push`; `a second same-origin GET /tree at a newer revision cannot replace the loaded R0 edit base before typing`; `overlapping tree reads: a newer GET /tree that resolves first is ignored while the R0 form loads`; `fetch interception is scoped to the editor origin: foreign /api/keystatic requests do not change the revision` | Delayed R0 tree/blob responses delivered after push R1 bind R0 token (blob fetches carry R0 token and are snapshot-verified); save → 409; reload after remote change fetches fresh tree/blob and new revision and saves 200; SPA back navigation restores draft with R0 without refetching `/tree`; save → 409. Unused second tree read at R1 after mount and overlapping R1 read resolving before the delayed R0 tree are both ignored (`tree-response-ignored`): the immutable R0 edit base is kept and Save sends R0 → 409. Foreign-origin `/api/keystatic/*` GET/POST requests pass through without revision headers and leave the tab revision unchanged |
| 6 | Unrelated push to the branch between load and save | `an unrelated push to the branch between load and save blocks the save`; `an unrelated push between load and delete blocks the delete and keeps the entry`; `singleton update is also blocked by an unrelated push and preserves its draft/work` | Push touching only `docs/unrelated.txt` changes head; collection save, collection delete, and singleton save all send R0 → 409; no commits/files changed; delete keeps entry/media; work preserved |
| 7 | Unsaved work preserved on conflict | `a conflict response preserves unsaved editor work and a draft with an actionable message and no silent retry` | 409 body includes actionable instructions (conflict, NOT saved, still in editor, copy changes, discard draft, reload, reapply); textarea keeps value; `Unsaved` badge and IndexedDB draft remain; base/revision unchanged; no `update-committed` event; only one update request after 700ms |
| 8 | Cross-tab draft-instance identity and provenance (review blocker) | `cross-tab shared draft replacement: reloading the tab with a newer sidecar blocks the stale draft instead of overwriting R1`; `cross-tab sidecar provenance: an R1 sidecar does not authorize an R0 draft record written by another tab` | A saves R1 then types a fresh R1 draft; B types an R0 draft last overwriting the shared IndexedDB record; reloading A displays B's text but detects sidecar/record `instanceId` mismatch, marks base unknown, and blocks Save locally (no update request, R1 content and head unchanged, B draft preserved). B's R1 sidecar cannot authorize A's R0 record written under the same key after R1 push; reload marks unknown and blocks locally |
| + | Positive controls, cleanup, and server-side contract | `restored draft whose known base still matches the current head saves normally`; `discarding a blocked restored draft and reloading allows a fresh edit at the current revision`; `discarding a restored draft, reloading, and deleting the entry succeeds without an orphaned sidecar 409`; `guarded delete succeeds when the revision is current`; `tests/contract.spec.ts` suite | Known matching draft saves 200 with original token; discard+reload recovery saves 200; orphan sidecar is removed on reload and direct delete then succeeds 200; guarded delete 200; server rejects missing (`428`), malformed (`400`), invalid signature/wrong branch (`403`), stale (`409`) on update and blob with recovery messages directing copy/discard/reload/reapply; token has no secret; blob snapshot pinning verified; UTF-8 Git tree ordering verified; captured protocol fixture replays byte-for-byte |

Additional Stage 1 coverage in `tests/protocol.spec.ts` (2 tests) and `fixtures/protocol/observed-flow.json` verifies unmodified UI create/edit/rename (addition+deletion)/delete/singleton/upload/media load through the bridge without adapter, plus fail-closed behavior when the adapter is absent on a guarded bridge (blob `428`, forbidden write). The full captured wire flow is compared byte-for-byte to the committed fixture on every run.

## 5. Limitations, productionization notes for #11, and upstream proposal

### Gate conditions and known limitations

- **Pinned to exactly `@keystatic/core@0.6.10`.** The protocol is undocumented and the adapter depends on 0.6.10 internals: local-mode endpoints, `/keystatic` URL paths, draft keys, IndexedDB `keystatic/items` schema, Keystatic's mount-time `delDraft`/rewrite behavior, superstruct's tolerance of the adapter's `__ksbDraftInstanceId` field, and image/path conventions. Widening to any other Keystatic version requires re-running this full matrix and re-validating these internals. This support is explicitly not a stable protocol guarantee.
- **Editor-only adapter must install before Keystatic mounts.** It wraps `window.fetch` (same-origin only) and `IDBObjectStore.prototype.get/put/delete` for the origin and awaits an IndexedDB draft scan before rendering `<Keystatic>`. Production `/client` must keep this editor-only and not import server secrets/repo credentials. Custom base paths or non-local Keystatic storage kinds are out of scope for this gate.
- **Cross-tab/session restored drafts are conservatively unknown.** Draft-base metadata is per-tab memory + `sessionStorage` and bound to the exact IndexedDB record instance; a draft created in one tab and restored in another tab/session (or a key whose shared record was replaced by another tab) is blocked even if its original base equals the current head. This is safe (never rebases) and matches the unknown-base policy. Because IndexedDB drafts are shared origin-wide, restoring a losing tab's conflict snapshot can overwrite a concurrently written record for the same key; the shared-draft limitation is inherent to unmodified Keystatic 0.6.10. Recovery UX: copy work, discard/reset the draft, reload, reapply.
- **No automatic merge/rebase/retry.** Branch-wide conflicts are intentionally strict for the first release; unrelated pushes block saves. Real users must copy/discard/reload/reapply. The conflict text explains this and tests verify work/draft preservation.
- **After a conflict, a plain reload alone restores the same draft and still blocks.** Discarding the draft (Reset changes) before reloading clears it; this is tested. Production could offer a dedicated "copy my work / discard draft / reload" dialog to smooth this.
- **Session secret lifecycle:** rotating the server signing secret invalidates outstanding tokens; requests fail closed with conflict/error text (including copy/discard/reload/reapply instructions) and require reload. Production should document deployment/restart implications (e.g., derive from stable server secret config).
- **Stub vs production GitHub semantics:** `server/repo.ts` is an in-memory Fetch-based stub, not the GitHub implementation. Production must use GitHub GraphQL `createCommitOnBranch` with `expectedHeadOid` (or equivalent atomic conditional ref update), one commit per update, verify `(path, sha)` against the token snapshot on blob reads, never force-push, never blindly retry conflicts, and reconcile ambiguous network failures in Stage 3. The signed revision token format is a prototype contract; production can adapt it as long as the browser contract (per-tab signed token header, server-side stale/missing/invalid rejection, snapshot-pinned reads, atomic head check, no retry) is preserved.
- **Security stage is not in this gate:** no real auth/CSRF/origin enforcement, rate limiting, or GitHub path/schema authorization was hardened here beyond basic safe-path validation and optional `allowedPathPrefixes`. Stage 4 must enforce schema-derived allowed paths, request/file limits, origin/CSRF, auth, and avoid exposing raw upstream errors. The stub's path checks and limits are minimal baseline tests. (The browser adapter intercepts only the editor's own origin; that is a functional isolation, not a server-side security control.)
- **Blob path limitations:** unmodified Keystatic does not encode `#`, `?`, or `%` in `/blob/{sha}/{path}` URLs; those filenames cannot be fetched without a Keystatic change. Bridge/schema validation must reject them/safe-list slugs and media names.
- **Browser test runtime:** Playwright Chromium is required. `.github/workflows/protocol-gate.yml` installs the pinned browser with `npx playwright install --with-deps chromium` and runs `npm run verify`; tests run single-worker deterministically (`playwright.config.ts`). No browser runtime blocker was encountered in this environment.

### What #11 can productionize from this proof

The proven adapter design is:

1. Browser adapter installed before Keystatic renders (editor-only bundle; no Node/GitHub credentials).
2. Per-tab in-memory signed revision bound from the **first** same-origin `GET /tree` request for the loaded context (later/overlapping tree reads ignored) and advanced only from successful `POST /update` responses; missing/failed token handling fails closed.
3. Per-tab in-memory draft-base map persisted best-effort to `sessionStorage` and bound to the exact persisted draft instance via an adapter instance id on the record; IndexedDB draft read/write/delete interception verifies identity on startup scan and every read, preserves bases across mount-time `delDraft`, never adopts a newer tab revision for a restored draft, marks missing/mismatched metadata unknown, cleans orphaned sidecars on startup, and clears/overwrites on successful update or fresh edit. Conflicts restore the tab's latest draft snapshot into IndexedDB.
4. Fetch wrapper intercepted for the editor origin only: adds `x-keystatic-revision` to blob/update (blob uses current tab revision; update uses draft-base revision if present, otherwise current context revision; unknown/unprovable restored draft base returns a local actionable 409), forces no-store, never retries, never consumes/changes bodies except reading response headers, and restores the per-tab draft snapshot on non-OK updates.
5. Server: signed token verification + branch head/generation check on every update, snapshot-pinned blob reads, atomic single-commit updates, plain-text actionable conflict messages (`428` missing, `400` malformed, `403` invalid/wrong branch, `409` stale/rejected, `200` new tree + new token).
6. Keep the real-browser test matrix in CI as a hard release gate for 0.6.10 (`.github/workflows/protocol-gate.yml`); any version bump re-runs/adjusts it.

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
- CI workflow for the spike gate: `.github/workflows/protocol-gate.yml`
