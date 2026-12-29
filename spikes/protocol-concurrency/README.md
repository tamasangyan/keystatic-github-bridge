# Stage 1 & Stage 2 spike: protocol feasibility and concurrency safety gate

Self-contained executable spike for GitHub issues #2 (Stage 1 protocol feasibility) and #3 (Stage 2 concurrency safety gate) for `@keystatic/core@0.6.10`.

- Protocol contract: [`docs/protocol-0.6.10.md`](../../docs/protocol-0.6.10.md)
- Gate report and adapter design: [`docs/concurrency-gate.md`](../../docs/concurrency-gate.md)
- Captured browser wire fixture: [`fixtures/protocol/observed-flow.json`](fixtures/protocol/observed-flow.json)

This directory is intentionally self-contained (own `package.json`/lockfile/tests) and does not touch the root package, `src/`, `/client`, or the root CI configuration. It has its own workflow, `.github/workflows/protocol-gate.yml`, which installs the locked spike dependencies and Playwright Chromium and runs `npm run verify` on pull requests and pushes to `main`. **No npm publish, registry login, GitHub credentials, real GitHub write, or deployment is used.**

## What is here

- `server/repo.ts` — deterministic in-memory Git-like repository (blob/tree/commit shas, atomic check-and-commit).
- `server/revision.ts` — server-only HMAC-SHA256 signed revision token codec.
- `server/bridge.ts` — minimal Fetch-based bridge stub (`protocol` mode mirrors the Keystatic 0.6.10 local API; `guarded` mode adds signed revision preconditions and snapshot-pinned blobs).
- `server/fixtures.ts` — deterministic seed repository, test PNGs, test-only stub secret (not a real credential).
- `server/http-server.ts` — local HTTP host for the built UI + `/api/keystatic/*` + controllable response-delay faults for race tests.
- `src/keystatic.config.ts`, `src/main.tsx` — minimal editor host rendering unmodified `<Keystatic>` from `@keystatic/core@0.6.10`.
- `src/adapter.ts` — editor-only browser adapter prototype: per-tab signed revision binding via `fetch` wrapper + per-tab `sessionStorage` draft-base sidecar + IndexedDB draft interception.
- `tests/protocol-scenario.ts` — shared real-browser Stage 1 flow (load entries/media, edit, rename, upload image, singleton, create, reload, delete).
- `tests/contract.spec.ts` — version pin, fixture replay byte-for-byte, protocol contract + guarded server rejection/snapshot tests (12 tests).
- `tests/protocol.spec.ts` — unmodified UI Stage 1 e2e + fixture equality + guarded fail-closed without adapter (2 tests).
- `tests/concurrency.spec.ts` — Stage 2 gate matrix against unmodified UI (24 tests).
- `scripts/capture-protocol-fixtures.ts` — regenerates `fixtures/protocol/observed-flow.json` from a real browser run.

## Pinned dependencies

`@keystatic/core` is pinned to exactly `0.6.10` (no `^`/`~`, no overrides, no patches). React `19.0.0`, `@keystar/ui` `0.10.1`, `react-aria` `3.50.0`, `react-stately` `3.48.0`, Vite `8.4.6`, Playwright `1.66.1`, TypeScript `5.9.3`. `package-lock.json` is committed.

## Requirements and setup

- Node.js 22+ (tested on Node `v26.15.1`) and npm (`11.21.3` in this environment).
- Chromium for Playwright (`npx playwright install chromium` if not already installed; Playwright 1.66.1 expects its Chromium revision).

```sh
cd spikes/protocol-concurrency
npm install
```

## Commands

```sh
npm run typecheck          # tsc --noEmit
npm test                   # builds UI (vite build) + runs all 38 Playwright tests
npm run test:contract      # 12 tests: version pin, fixture replay, protocol + guarded server contract
npm run test:protocol      # 2 tests: unmodified UI Stage 1 flow + fixture equality; adapter-absent fail-closed
npm run test:concurrency   # 24 tests: Stage 2 concurrency gate matrix in real Chromium
npm run capture:fixtures   # builds UI, then regenerates fixtures/protocol/observed-flow.json from real browser
npm run dev                # manual local server (see below)
```

`npm test`/suite scripts rebuild `dist-ui/` automatically. `capture:fixtures` also builds `dist-ui/` first. Playwright runs single-worker (deterministic) and reports to stdout; `test-results/`, `dist-ui/`, `node_modules/` are git-ignored.

Expected current result (documented in `docs/concurrency-gate.md`): **38 passed** (`typecheck` clean).

## Manual dev server

```sh
npm run build:ui
npm run dev
```

- Defaults to guarded mode with the browser adapter enabled; run `npm run dev` and open the URL printed by the server (it binds an ephemeral local port, e.g. `http://127.0.0.1:<port>/keystatic`).
- `BRIDGE_MODE=protocol ADAPTER=0 npm run dev` runs the raw Stage 1-style stub without the adapter.
- `BRIDGE_MODE=guarded` exposes `GET /tree` (mints `x-keystatic-revision`), revision-pinned `GET /blob/...`, and guarded `POST /update`; the adapter attaches the per-tab revision and preserves draft bases.
- The dev server uses the same in-memory fixture repo; restarting resets it. It never talks to GitHub.

## Stage 2 scenarios covered (see gate doc for evidence table)

1. Two separate editors changing the same entry (stale editor blocked, work preserved).
2. Two tabs in one session (independent revisions, stale tab blocked) plus 409 draft recovery across reload when the winner deletes the shared draft.
3. Restored drafts with mismatched base (same-tab reload after push: original token sent → 409), unknown base (new tab/session without sidecar: blocked locally, zero update requests), and storage failure (`sessionStorage` unavailable: in-memory unknown base still fails closed).
4. Concurrent saves racing each other (exactly one 200/commit, one 409, no retry).
5. Navigation/cache races: delayed stale `/tree`, delayed stale `/blob` (snapshot-pinned), reload after remote change (fresh tree/blob, no stale HTTP cache), back/forward SPA navigation restoring draft with old revision, unused second same-origin `/tree` read, overlapping tree read resolving before the delayed initial response, and cross-origin fetch passthrough.
6. Unrelated branch push between load and save / delete / singleton update (all 409, no writes).
7. Unsaved work + IndexedDB draft preserved on conflict with actionable plain-text message and no silent retry/rebase.
8. Cross-tab draft-instance identity/provenance (a sidecar for the same key cannot authorize a different persisted draft instance; mismatch marks unknown and blocks).
9. Positive controls and cleanup: known-base restored draft saves normally; discard+reload recovery works; discard+reload+delete succeeds after orphaned sidecar reconciliation; guarded delete with current revision succeeds.

## Fixture provenance

`fixtures/protocol/observed-flow.json` is captured by `scripts/capture-protocol-fixtures.ts` driving the unmodified `@keystatic/core@0.6.10` UI in headless Chromium against the protocol-mode bridge stub. It records exact wire requests/responses (percent-encoded paths, headers, raw request/response bodies base64). Re-capturing twice yields the same SHA-256 in this environment, and `tests/protocol.spec.ts` re-runs the live flow and requires equality; `tests/contract.spec.ts` replays every exchange through the Fetch handler byte-for-byte.

## Known limitations / gate notes

- Support is pinned to exactly `@keystatic/core@0.6.10`; the protocol is undocumented and the adapter relies on 0.6.10 internals (local `/keystatic` routes, `keystatic/items` IndexedDB draft schema/keys, Keystatic's mount-time draft delete/rewrite behavior). Any version bump requires revalidation.
- Draft base sidecars are per-tab `sessionStorage`; a draft restored in another tab/session is conservatively treated as unknown base and blocked. Recovery: copy changes, discard/reset the draft, reload, reapply.
- `POST /update` has no base revision in Keystatic 0.6.10; the adapter/signed revision gate is a version-specific browser sidecar, not a Keystatic patch.
- Files containing `#`, `?`, or `%` cannot be fetched by unmodified Keystatic's unencoded blob URL template.
- No production `/client` export, auth/CSRF, rate limiting, or GitHub transport is implemented here; see remaining stages in the gate doc.
