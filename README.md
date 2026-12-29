# keystatic-github-bridge

A standalone package that lets editors use the existing Keystatic UI with site credentials, without GitHub accounts or repository access. Each site supplies its own Keystatic schema/config, authentication settings, repository and target branch. A save creates a single Git commit that the site's deployment pipeline can pick up.

> **Status: private, unpublished implementation.**
> `package.json` keeps `"private": true` and `"license": "UNLICENSED"`, and there is no license file; license, npm namespace and the credential strategy are still open owner decisions (#4). No npm publish or release automation is configured.

Installing the package directly from a Git commit runs `prepare` (`npm run build`) to produce `dist` before packaging. Package managers that gate dependency build scripts, such as pnpm 10+, must approve the resolved Git package before installing.

Background and acceptance criteria: [tamasangyan/levine#15](https://github.com/tamasangyan/levine/issues/15).

The editor-only browser concurrency adapter (`/client`) is implemented from the proven Stage 2 concurrency gate, which recorded **PASS without fork** for exactly `@keystatic/core@0.6.10` ([gate report](docs/concurrency-gate.md), [protocol contract](docs/protocol-0.6.10.md)). `/client` productionizes the corrected gate adapter design without depending on the spike code.

## Exports

| Export                            | Responsibility                                                                                                   |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `keystatic-github-bridge`         | Framework-independent `createBridge(config)` returning a standard Fetch handler `(Request) => Promise<Response>` |
| `keystatic-github-bridge/next`    | `createRouteHandlers(config)` for the Next.js App Router (Node runtime)                                          |
| `keystatic-github-bridge/auth`    | `createBasicAuth()` for editor and API protection (also usable from Edge middleware)                             |
| `keystatic-github-bridge/client`  | Editor-only browser concurrency adapter: `installKeystaticBridgeClient()`                                        |
| `keystatic-github-bridge/testing` | `createFakeCredentialProvider()` for tests                                                                       |

The package is ESM-only and targets Node `>=20.9.0` on the server. `next` is an optional peer dependency; the core has zero runtime dependencies.

## Quick start (core)

```ts
import { createBridge, createGitHubAppCredentialProvider } from 'keystatic-github-bridge';
import { createBasicAuth } from 'keystatic-github-bridge/auth';
import keystaticConfig from './keystatic.config.js';

const credentialProvider = createGitHubAppCredentialProvider({
  appId: process.env.GITHUB_APP_ID!,
  installationId: process.env.GITHUB_APP_INSTALLATION_ID!,
  privateKeyPem: process.env.GITHUB_APP_PRIVATE_KEY!,
});

const handler = createBridge({
  keystatic: keystaticConfig, // must have storage: { kind: 'local' }
  github: {
    repository: 'owner/repo',
    branch: 'main',
  },
  credentials: credentialProvider,
  auth: createBasicAuth({
    username: process.env.EDITOR_USER!,
    password: process.env.EDITOR_PASSWORD!,
  }),
  trustedOrigins: ['https://cms.example.com'],
  revisionSigningSecret: process.env.BRIDGE_REVISION_SECRET!, // >= 32 bytes, high entropy
});
```

The Keystatic UI must be configured with `storage: { kind: 'local' }`; the bridge implements the local-editor protocol (`/tree`, `/blob/{sha}/{path}`, `/update`). By default the core handler routes those paths at the origin root. Set `basePath: '/api/keystatic'` to mount under a prefix.

### Credential providers

`credentials` is any server-side object implementing:

```ts
interface CredentialProvider {
  getCredential(context: {
    repository: { owner: string; name: string };
    branch: string;
    operation: 'read' | 'write';
  }):
    | { token: string; expiresAt?: Date | string }
    | Promise<{ token: string; expiresAt?: Date | string }>;
}
```

Tokens are only placed in GitHub `Authorization` headers on the server. They are never sent to clients, included in errors, or logged.

- **GitHub App installation tokens** (repository-scoped, plan's preferred candidate): `createGitHubAppCredentialProvider(...)` signs a short-lived RS256 App JWT, exchanges it for an installation access token scoped with `repositories: [repoName]`, and caches it per repository until shortly before expiry.
- **No fine-grained PAT adapter is included.** The choice in #4 (GitHub App only, or also PATs) is not baked into core; sites with another token source can implement the interface directly.
- **Tests:** `createFakeCredentialProvider()` from `keystatic-github-bridge/testing`.

## Configuration validation

`createBridge` validates config synchronously and throws `BridgeConfigError` with a secret-free message. It fails closed when required settings are missing or invalid:

- `keystatic`: existing Keystatic config with `storage: { kind: 'local' }`. Schema paths are derived from collections, singletons, asset fields, and content-field directories. Entry-relative/co-located files beneath an entry directory are permitted only when the schema actually stores such files (a content/assets field or an asset field without a directory); text-only entries and entries with only external media directories cannot write unrelated siblings. Unsupported/ambiguous shapes (missing/extra wildcards, overlapping content/media scopes, malformed formats or `contentField` paths, unknown field kinds, cyclic schemas, unsafe paths) are rejected. `storage.pathPrefix` is rejected because it is ambiguous for this protocol.
- `github.repository` (`owner/name`), `github.branch`, and `credentials` are required unless explicit development filesystem editing is configured. Repository and branch are server-controlled and never read from client requests.
- `auth` is required and must provide `authenticate(request)`.
- `trustedOrigins` is a non-empty array of exact origins. Wildcards, credentials, paths, queries and fragments are rejected.
- `revisionSigningSecret` must be at least 32 bytes.
- `limits` overrides must be positive safe integers; unknown keys are rejected. Omitted limits use the safe defaults below (limits can never be disabled or made unbounded).
- HTTPS is required for `trustedOrigins`, `github.apiBaseUrl`, and incoming requests, except through the explicit development exception below.

### Development exception and filesystem mode

`development` is rejected outright when `NODE_ENV=production`, and production never falls back to filesystem editing implicitly.

```ts
// Explicit local development only:
{
  development: {
    enabled: true,
    allowInsecureHttp: true, // optional: allows http only for loopback hosts
    filesystemRoot: '/absolute/path/to/repo', // optional: edit local files instead of GitHub
  },
}
```

- `enabled: true` is required whenever `development` is present.
- `allowInsecureHttp: true` permits plain HTTP only for `localhost`, `127.0.0.1` and `::1`. Non-loopback HTTP remains rejected.
- `filesystemRoot` switches to local filesystem editing and cannot be combined with `github`. It must be an absolute, existing, non-symlink directory. Symlinks, nested `.git` metadata, unsafe paths, oversized snapshots and conflicting paths fail closed; updates are staged and rolled back on failure rather than written partially.
- Without `development.filesystemRoot`, missing GitHub settings are configuration errors.

## Limits

Defaults are exported as `DEFAULT_LIMITS`; override individual fields with `limits`.

| Option                 | Default | Meaning                                                 |
| ---------------------- | ------: | ------------------------------------------------------- |
| `maxBodyBytes`         |  16 MiB | Maximum encoded HTTP request body                       |
| `maxBlobBytes`         |   5 MiB | Maximum decoded size of one added file or returned blob |
| `maxTotalDecodedBytes` |  10 MiB | Maximum total decoded bytes of additions in one update  |
| `maxUpdateFiles`       |     100 | Maximum additions + deletions per update                |
| `maxPathBytes`         |     512 | Maximum UTF-8 byte length of a repository path          |
| `maxTreeEntries`       |  25,000 | Maximum entries accepted in a repository snapshot       |
| `maxApiResponseBytes`  |  12 MiB | Maximum GitHub API response body read                   |
| `requestTimeoutMs`     |  15,000 | Timeout for one GitHub API request                      |

Exceeding a body/upload/count/path limit returns HTTP 413 with a specific error code. Updates also check the projected tree entry count (blobs plus directories) before mutating either backend, so a save can never commit and then push the repository over `maxTreeEntries`. See [docs/security.md](docs/security.md) for rate limiting guidance and the full error model.

## Protocol (pinned compatibility target: `@keystatic/core@0.6.10`)

The local-editor protocol is a version-specific compatibility layer and is kept internal. Only unmodified `@keystatic/core@0.6.10` is targeted; widening support requires new compatibility tests.

### Snapshot revisions

Every successful read and write response (`/tree`, `/blob`, `/update`) carries a signed `X-Keystatic-Revision` header. The token is an HMAC-SHA256-signed, URL-safe value bound to the backend kind, repository, branch and snapshot ID (commit OID for GitHub, root tree SHA for filesystem mode). It contains no credentials. The `/client` adapter binds per-tab signed revisions and sends the header on blob and update requests.

### `GET /tree`

Returns a JSON array of entries from one Git commit, limited to schema-permitted paths:

```json
[{ "path": "src/content/posts/hello/index.mdoc", "mode": "100644", "type": "blob", "sha": "..." }]
```

Ancestor directory entries (`type: "tree"`, `mode: "040000"`) are included in parent-before-child order. Unrestricted trees, symlinks, submodules and out-of-scope files are never returned; a repository containing a symlink or submodule fails closed.

### `GET /blob/{sha}/{path}`

Returns raw blob bytes for a permitted path from the snapshot. The `{path}` is decoded exactly once and rejected if it contains traversal, dot segments, backslashes, NUL/control characters, non-NFC Unicode, `?`, `#`, percent-encoded separators/percent signs, or other ambiguous encodings. The blob SHA must match the snapshot entry for that path. A valid signed `X-Keystatic-Revision` header is required; reads are always pinned to that snapshot and never fall back to the latest branch head (a missing revision returns 428 `revision_required`).

### `POST /update`

Requires `Content-Type: application/json`, an authenticated request with trusted `Origin` and `Host`, and a valid `X-Keystatic-Revision` header.

```json
{
  "additions": [{ "path": "src/content/posts/new/index.mdoc", "contents": "<canonical base64>" }],
  "deletions": [{ "path": "src/content/posts/old/index.mdoc" }]
}
```

- Every addition, deletion and base-64 payload is validated before any commit; duplicates, add+delete on the same path, ancestor/descendant conflicts, out-of-scope or unsafe paths, missing deletions, structural conflicts with the base snapshot, and updates whose projected tree would exceed `maxTreeEntries` are rejected before any backend mutation.
- A rename is an addition and deletion in the same atomic commit.
- Missing revisions return 428 `revision_required`; malformed/tampered/mismatched revisions return 400 `invalid_revision`; stale revisions (branch moved, including unrelated pushes) return 409 `revision_conflict` without committing, retrying or force-pushing. Error bodies are safe plain text (not JSON) because unmodified Keystatic displays them verbatim; conflict and invalid-revision messages tell the editor the work was not saved and remains in the editor, with copy/discard/reload/reapply guidance.
- A successful update returns the resulting filtered tree array (as `/tree` would) plus a new `X-Keystatic-Revision` header.

### GitHub transport behavior

Each update checks the branch head, validates against the base snapshot and performs **one** Git commit with GitHub GraphQL `createCommitOnBranch` using `expectedHeadOid` set to the base commit OID. Commit messages include a random request marker in the body.

- There is no force-push path and no automatic retry on conflict; exactly one mutation is issued per update request.
- If a mutation times out, fails over the network, returns HTTP 5xx, returns a malformed/missing commit response, or returns an ambiguous GraphQL error (for example `INTERNAL`), the transport reconciles by reading the branch head and walking a bounded first-parent ancestry before doing anything else. If the head is still the base commit, the update is reported as not applied and retryable (503 `commit_not_applied`). If a commit with the matching request marker and original base parent is found in that bounded ancestry, that commit landed and its resulting tree is returned. If the branch moved to another commit on top of the original base without the marker, the result is 409 `revision_conflict`. If reconciliation itself fails or the ancestry bound is exhausted before reaching the original base, 503 `commit_outcome_unknown` is returned without a second commit.
- Permission failures, branch protection, rate limits, missing resources, timeouts, malformed responses and oversized payloads map to safe, actionable errors. Raw GitHub messages, tokens and payloads are never returned or logged.
- GitHub REST blob reads accept GitHub's real wrapped base64 response shape (60-character LF lines escaped in JSON), normalize only those line breaks before strict canonical decoding, size the response limit for the escaped wrapping, and still verify both the declared size and the Git blob SHA.

## Editor concurrency adapter (`/client`)

`keystatic-github-bridge/client` productionizes the editor-only adapter proven by the Stage 2 gate. It targets exactly `@keystatic/core@0.6.10` and must be installed in the browser before the Keystatic UI renders:

```ts
import { installKeystaticBridgeClient } from 'keystatic-github-bridge/client';

// Run in browser entry code before mounting/rendering unmodified Keystatic:
const client = await installKeystaticBridgeClient();
// Optional app-owned handle for diagnostics in tests or tooling:
// window.__editorClient = client;
```

Options: `basePath` (default `/api/keystatic`, the fixed local-mode path in Keystatic 0.6.10), `revisionHeader` (default `x-keystatic-revision`), and `onEvent` (bounded diagnostic observer; event payloads never contain draft contents or secrets). The returned handle exposes `ready`, `getRevision()`, `getDraftBase(draftKey)`, `listDraftBases()`, `getEvents()`, and `dispose()`; these are read-only diagnostics except `dispose`, which restores the patched browser primitives.

How it works (no Keystatic fork or patch):

- **Per-tab signed revision:** `fetch` interception is scoped to the editor origin (foreign-origin requests pass through untouched, even if their path looks like `/api/keystatic/*`). It binds this tab's in-memory revision from the **first-initiated** same-origin `GET /tree` for the loaded context (later or overlapping tree reads are forwarded but never replace the loaded edit base), attaches it to `GET /blob/...` (snapshot-pinned reads) and `POST /update`, adopts the new revision after a successful update, and clears/binds fail-closed when a response lacks a token or the first tree request fails. The current revision is never stored in cookies or cross-tab storage, so separate tabs in one session keep independent revisions.
- **Draft-base binding:** IndexedDB `get`/`put`/`delete` interception on Keystatic's `keystatic/items` draft store records which signed revision each persisted draft instance began from, in an authoritative per-tab in-memory map with best-effort `sessionStorage` persistence (`keystatic-github-bridge:draft-base:<encoded draft key>`), keyed from the 0.6.10 `/keystatic/...` routes. Every draft record written by the adapter carries a unique `__ksbDraftInstanceId`; a sidecar is only trusted when its `instanceId` matches the exact record being read, so a sidecar for the same key can never authorize a different draft instance written by another tab. If `sessionStorage` is unavailable, in-memory unknown/known state still fails closed rather than falling back to the tab's latest revision.
- **Restored drafts:** a draft restored in the same tab keeps its original base revision even if the tab has loaded a newer `/tree`; missing, legacy or mismatched instance metadata marks the base `unknown`. Startup reconciliation removes orphaned sidecars whose draft record no longer exists (for example after discard/reset + reload), so unrelated later deletes are not blocked.
- **Conflict behavior:** unknown-base drafts (including a restored key with no provable base) are blocked locally with a 409 plain-text conflict response (`x-keystatic-conflict: draft-base-unknown`) before any `/update` request is sent. Known-base drafts always send their original revision even if it differs from the tab's newer revision, so the server rejects stale/mismatched bases with 409. Failed updates never retry, rebase or replace the revision; the editor's Notice shows the actionable message and Keystatic preserves the unsaved input and IndexedDB draft. On any non-OK update (or local unknown-base 409), the adapter restores this tab's latest draft snapshot into shared IndexedDB if the record was deleted or replaced while editing (for example by a winning tab's save), so a reload keeps the losing tab's actual contents. On success the new revision is bound and the saved draft's sidecar is cleared.
- **Recovery UX:** after a conflict, a plain reload restores the same draft and remains blocked. Follow the message: copy needed changes, discard/reset the draft (e.g. "Reset changes"), reload the editor, then reapply as a fresh edit at the current revision.
- **No credentials:** browser code never receives GitHub tokens or the revision signing secret. The only revision material held by the browser is the opaque signed token (in memory and, per tab, in sessionStorage for draft bases).

Compatibility is pinned to `@keystatic/core@0.6.10`: the adapter depends on its unencoded `/api/keystatic/*` endpoints, hard-coded `/keystatic` routes, IndexedDB database/store/key shapes, and mount-time draft delete/rewrite behavior. Any Keystatic upgrade must re-run the full browser matrix and protocol contract tests. Media filenames containing `#`, `?` or `%` remain unrepresentable by the unmodified 0.6.10 blob URL builder; the bridge validates/rejects unsafe paths instead of guessing.

The browser concurrency suite (`tests/browser`, 25 Playwright tests) drives the unmodified `@keystatic/core@0.6.10` UI in headless Chromium through the real package `/client` adapter and real `createBridge` handler backed by an in-memory fake GitHub transport. It covers two separate editors, two tabs in one session, cross-tab shared draft-instance replacement and sidecar provenance, restored drafts with unknown and mismatched bases, unavailable `sessionStorage` fail-closed behavior, 409 losing-tab draft recovery across reload, concurrent saves racing, delayed stale `/tree` and `/blob` responses, reload cache freshness, back/forward SPA navigation, a second same-origin `/tree` read at a newer revision, overlapping tree reads, foreign-origin passthrough, unrelated branch pushes before save/delete/singleton update, unsaved work/draft preservation with plain-text actionable messages and no-retry behavior, orphaned sidecar cleanup before delete, plus positive controls (current-revision delete, known-base restore save, discard/reload recovery).

## Authentication and request security

- `createBasicAuth({ username, password, realm? })` returns an `AuthProvider` with `authenticate`, `check` (401 challenge or null) and `protect` (wraps a handler). Credentials are compared via SHA-256 digests using constant-time byte comparison. Challenges use `WWW-Authenticate: Basic realm="...", charset="UTF-8"`.
- Every API operation requires successful authentication. The core never emits CORS headers; `OPTIONS` is rejected rather than answered with permissive preflight.
- Requests require HTTPS (except the explicit loopback development exception), a trusted origin and host, and state-changing requests require `Origin`, `Host` and safe `Sec-Fetch-Site` values. Mismatched or missing headers are rejected before authentication or GitHub access.
- Error responses are safe plain text (`text/plain; charset=utf-8`) with no raw upstream detail, tokens or JSON envelope; the stable code is carried in the `X-Keystatic-Error` header and retryability in `X-Keystatic-Retryable: true` when applicable. This matches unmodified Keystatic 0.6.10, which displays error response text verbatim.

## Next.js wiring

`createRouteHandlers(config)` targets the **Node.js runtime** only; Edge runtime is not supported (configuration and the optional filesystem development backend use Node APIs).

```ts
// app/api/keystatic/[...path]/route.ts
import { createRouteHandlers } from 'keystatic-github-bridge/next';
import keystaticConfig from '../../../keystatic.config';

const handlers = createRouteHandlers({
  keystatic: keystaticConfig,
  github: { repository: 'owner/repo', branch: 'main' },
  credentials: credentialProvider,
  auth: basicAuth,
  trustedOrigins: ['https://cms.example.com'],
  revisionSigningSecret: process.env.BRIDGE_REVISION_SECRET!,
});

export const runtime = 'nodejs';
export const GET = handlers.GET;
export const POST = handlers.POST;
```

The adapter defaults to the `/api/keystatic` route prefix; set `basePath` if the catch-all route is mounted elsewhere. It delegates all protocol operations to the core handler, applies the same auth/origin/HTTPS/limit checks, and never accepts repository or branch overrides from the request.

Editor protection:

- Use `handlers.protectEditor(handler)` / `handlers.authorizeEditor(request)` for editor route handlers; these enforce authentication plus the same origin/HTTPS/host boundary.
- For a Keystatic page route, protect it in `middleware.ts` using `createBasicAuth().check(request)` from `keystatic-github-bridge/auth`, or wrap the page in a route handler guarded by `protectEditor`. `/auth` uses only Web Crypto/Web APIs so it can run in middleware, while `/next` itself is Node-only.
- Keystatic editor pages should use `storage: { kind: 'local' }` and the client must call `installKeystaticBridgeClient()` before rendering `<Keystatic>` so the adapter can bind revisions and intercept drafts.

The repository contains a minimal Next.js fixture (`tests/fixtures/next-app`). Vitest route-handler tests exercise it with real `NextRequest` objects, and `npm run test:next` verifies a real `next build` against the built package.

## Development commands

Use npm consistently:

```sh
npm ci
npm run typecheck         # core/Node/test sources
npm run typecheck:browser # browser fixture/server/spec sources (after build)
npm run lint
npm run format:check
npm run test              # or npm run test:coverage
npm run build
npm run test:next         # builds the minimal Next.js fixture (needs dist)
npm run test:browser      # builds, typechecks browser tests, runs Playwright Chromium matrix
npm run check             # typecheck + lint + format check + tests + build
```

Browser tests require Chromium for Playwright; install it once with `npx playwright install chromium` (CI uses `npx playwright install --with-deps chromium` in a dedicated job). No secrets, registry credentials, or live GitHub writes are used.

CI (`.github/workflows/ci.yml`) runs install, typecheck, lint, format check, tests with coverage thresholds, and build on Node 20/22/24 plus the Next.js fixture build on Node 22, and a separate `browser-concurrency` job that installs Chromium and runs `npm run test:browser`. Root lint/Prettier explicitly ignore `spikes/**` because the self-contained protocol/concurrency spike has its own tooling and lockfile. The separate `.github/workflows/protocol-gate.yml` workflow runs the spike's locked install, Chromium setup and `npm run verify` (38 Playwright/contract tests) on pull requests and pushes to `main`. There is no publish/release workflow or registry credential configuration.

## Pending work and open decisions

- **#4 (open):** GitHub App-only vs. fine-grained PAT, npm namespace/name, and license choice. The package stays private and `UNLICENSED`; no license file is present, and no concrete PAT adapter was added.
- **#12+:** Runnable examples, portability checks against a second schema, compatibility matrix, release documentation, and publication are out of scope for this work. The package has not been published.
- **Version widening:** Only `@keystatic/core@0.6.10` is supported. Any upgrade must re-run the browser concurrency matrix and protocol checks; the adapter is intentionally version-coupled and is not a stable Keystatic protocol guarantee.
- The Stage 2 gate report and protocol contract live in [docs/concurrency-gate.md](docs/concurrency-gate.md) and [docs/protocol-0.6.10.md](docs/protocol-0.6.10.md); the self-contained spike that proves them lives in `spikes/protocol-concurrency` with its own `protocol-gate` CI workflow.
