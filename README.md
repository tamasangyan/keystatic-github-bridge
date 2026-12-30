# keystatic-github-bridge

[![npm version](https://img.shields.io/npm/v/keystatic-github-bridge.svg)](https://www.npmjs.com/package/keystatic-github-bridge)

A framework-independent bridge that lets editors use the unmodified Keystatic UI to edit GitHub-backed content through a signed, schema-scoped Fetch handler.

The bridge serves the Keystatic local-editor protocol from your own server. Your site supplies the Keystatic schema, repository and branch, server-side authentication, and GitHub credentials. Editors never need GitHub accounts or repository access, and each save becomes a single atomic Git commit that your deployment pipeline can pick up.

## Features

- **Framework-independent core** — `createBridge(config)` returns a standard Fetch handler, `(Request) => Promise<Response>`.
- **Next.js App Router adapter** — `createRouteHandlers(config)` exposes `GET`, `POST`, and editor route guards for the Node.js runtime.
- **Schema-scoped access** — every readable and writable path is derived from your existing Keystatic config. Out-of-scope, ambiguous, or unsafe paths are rejected before any GitHub or filesystem access.
- **Atomic commits** — an update (including renames) is committed as one Git commit via GitHub GraphQL `createCommitOnBranch` with `expectedHeadOid`; there is no force-push or automatic retry.
- **Signed snapshot revisions** — reads and writes are pinned to HMAC-signed revisions, so stale saves fail with a clear conflict instead of overwriting newer work.
- **Browser concurrency adapter** — per-tab revisions and draft-base tracking for unmodified Keystatic, with fail-closed handling of restored drafts and conflicts.
- **Defense in depth** — required authentication, exact trusted origins, HTTPS enforcement, strict path validation, and configurable request limits.
- **Zero runtime dependencies** — the core uses Web APIs and Node built-ins; `@keystatic/core@0.6.10` is a required peer dependency and `next` is optional.
- **Local development mode** — explicit loopback HTTP support and an optional local filesystem backend for development.

## Requirements and compatibility

- **Node.js** `>=20.9.0` on the server.
- **Keystatic** — required peer dependency pinned to exactly `@keystatic/core@0.6.10`, with `storage: { kind: 'local' }`. The local-editor protocol and the browser adapter are version-specific compatibility layers, not a stable Keystatic API.
- **Next.js** (optional) — `>=14.0.0` for the `keystatic-github-bridge/next` adapter. The Next.js adapter supports the **Node.js runtime only**; Edge runtime is not supported. `keystatic-github-bridge/auth` uses only Web APIs and can run in Edge middleware.
- **Module format** — ESM-only.
- **GitHub credentials** — any server-side `CredentialProvider` can be used. A repository-scoped GitHub App installation-token provider is included. The credentials need permission to read repository contents and create commits on the configured branch (for a GitHub App: repository **Contents: Read and write**).

## Installation

Install the [published package from npm](https://www.npmjs.com/package/keystatic-github-bridge):

```sh
npm install keystatic-github-bridge
```

You can also install directly from a Git commit or branch:

```sh
npm install github:tamasangyan/keystatic-github-bridge#<commit-sha>
```

Installing from Git runs the package's `prepare` script (`npm run build`) to produce `dist` before packaging. Package managers that block dependency build scripts, such as pnpm 10+, must explicitly approve the resolved Git package before installation.

## Quick start

### 1. Configure Keystatic for local storage

The bridge implements Keystatic's local-editor protocol, so the Keystatic config passed to the bridge must use local storage:

```ts
// keystatic.config.ts
import { config, collection, fields } from '@keystatic/core';

export default config({
  storage: { kind: 'local' },
  collections: {
    posts: collection({
      label: 'Posts',
      slugField: 'title',
      path: 'src/content/posts/*/',
      format: { contentField: 'content' },
      schema: {
        title: fields.slug({ name: { label: 'Title' } }),
        content: fields.markdoc({ label: 'Content' }),
      },
    }),
  },
});
```

`storage.pathPrefix` is rejected because its interaction with the local-editor protocol is ambiguous. The schema is also used to authorize repository paths, so use standard Keystatic collection and singleton paths.

### 2. Create the bridge handler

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
  keystatic: keystaticConfig,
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

// `handler` is a standard Fetch handler: (request: Request) => Promise<Response>.
```

The example environment variable names above are application conventions; the package itself only reads `NODE_ENV` (to reject development mode in production). Keep all secrets in server-side environment variables or a secret manager, never in client bundles or `NEXT_PUBLIC_*` variables.

By default the core handler serves `/tree`, `/blob/{sha}/{path}`, and `/update` at the origin root. Set `basePath: '/api/keystatic'` to mount it under a prefix.

### 3. Install the browser client before rendering Keystatic

The `/client` adapter must be installed in the browser before the Keystatic UI mounts so it can bind per-tab revisions and track draft bases:

```ts
import { installKeystaticBridgeClient } from 'keystatic-github-bridge/client';

const client = await installKeystaticBridgeClient();
// Optional app-owned handle for diagnostics:
// window.__editorClient = client;
```

The adapter targets the fixed `/api/keystatic` path used by unmodified Keystatic 0.6.10. Set `basePath` if you mounted the bridge elsewhere.

## Exports

| Export                            | Responsibility                                                                                                                                            |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keystatic-github-bridge`         | Core `createBridge(config)`, `createGitHubAppCredentialProvider(options)`, `BridgeConfigError`, `DEFAULT_LIMITS`, `REVISION_HEADER`, and TypeScript types |
| `keystatic-github-bridge/next`    | `createRouteHandlers(config)` for the Next.js App Router (Node.js runtime)                                                                                |
| `keystatic-github-bridge/auth`    | `createBasicAuth(options)` for editor and API protection, usable from Edge middleware                                                                     |
| `keystatic-github-bridge/client`  | Editor-only browser concurrency adapter: `installKeystaticBridgeClient(options?)` and `draftKeyFromLocation(location?)`                                   |
| `keystatic-github-bridge/testing` | `createFakeCredentialProvider(token?)` for tests                                                                                                          |

## Configuration

`createBridge(config)` and `createRouteHandlers(config)` validate configuration synchronously and throw `BridgeConfigError` with a secret-free message. Unknown options are rejected.

| Option                  | Required    | Description                                                                                                                                                                                                  |
| ----------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `keystatic`             | Yes         | Existing Keystatic config with `storage: { kind: 'local' }`. Its schema defines every permitted path.                                                                                                        |
| `github`                | GitHub mode | `{ repository, branch, apiBaseUrl?, fetch? }`. `repository` is `'owner/name'` or `{ owner, name }`; `branch` is the target branch. Repository and branch are server-controlled and never read from requests. |
| `credentials`           | GitHub mode | Server-side `CredentialProvider` used to obtain GitHub tokens.                                                                                                                                               |
| `auth`                  | Yes         | `AuthProvider` with `authenticate(request)`; every API request and guarded editor route must pass it.                                                                                                        |
| `trustedOrigins`        | Yes         | Non-empty array of exact origins (scheme + host + optional port). Wildcards, credentials, paths, queries, and fragments are rejected.                                                                        |
| `revisionSigningSecret` | Yes         | High-entropy string of at least 32 bytes used to sign snapshot revisions. Share it across all server instances for a deployment.                                                                             |
| `limits`                | No          | Partial overrides for `DEFAULT_LIMITS`. Values must be positive safe integers; limits cannot be disabled or made unbounded.                                                                                  |
| `development`           | No          | Explicit local development options: `{ enabled: true, allowInsecureHttp?, filesystemRoot? }`. Rejected when `NODE_ENV=production`.                                                                           |
| `basePath`              | No          | URL prefix under which the handler is mounted. Core defaults to `''`; `/next` defaults to `'/api/keystatic'`.                                                                                                |

### Credential providers

`credentials` can be any server-side object implementing:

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

Returned tokens are used only in GitHub `Authorization` headers on the server. They are never sent to clients, included in errors, or logged.

- **GitHub App installation tokens** — `createGitHubAppCredentialProvider({ appId, installationId, privateKeyPem, apiBaseUrl?, fetch?, now?, refreshMarginMs?, requestTimeoutMs? })` signs a short-lived RS256 App JWT, exchanges it for an installation access token scoped with `repositories: [repoName]`, and caches it per repository until shortly before expiry (default refresh margin: 5 minutes). The private key may be PKCS#1 or PKCS#8 PEM and never leaves the server.
- **Custom providers** — no fine-grained personal access token adapter is included. Sites using another token source can implement `CredentialProvider` directly.
- **Testing** — `createFakeCredentialProvider()` from `keystatic-github-bridge/testing` returns deterministic tokens and records calls.

### Limits

Defaults are exported as `DEFAULT_LIMITS`. Override individual fields with `limits`.

| Option                 | Default | Meaning                                                 |
| ---------------------- | ------: | ------------------------------------------------------- |
| `maxBodyBytes`         |  16 MiB | Maximum encoded HTTP request body                       |
| `maxBlobBytes`         |   5 MiB | Maximum decoded size of one added file or returned blob |
| `maxTotalDecodedBytes` |  10 MiB | Maximum total decoded bytes of additions in one update  |
| `maxUpdateFiles`       |     100 | Maximum additions plus deletions per update             |
| `maxPathBytes`         |     512 | Maximum UTF-8 byte length of a repository path          |
| `maxTreeEntries`       |  25,000 | Maximum entries accepted in a repository snapshot       |
| `maxApiResponseBytes`  |  12 MiB | Maximum GitHub API response body read                   |
| `requestTimeoutMs`     |  15,000 | Timeout for one GitHub API request                      |

Exceeding a body, upload, or count limit returns HTTP 413 with a specific error code; oversized paths return 400 `invalid_path`. Updates also check the projected tree entry count (blobs plus directories) before mutating either backend, so a save can never commit and then push the repository over `maxTreeEntries`. See [docs/security.md](docs/security.md) for the full error model and deployment guidance.

### Development mode and filesystem backend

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
- `allowInsecureHttp: true` permits plain HTTP only for `localhost`, `127.0.0.1`, and `::1`. Non-loopback HTTP remains rejected.
- `filesystemRoot` switches to local filesystem editing and cannot be combined with `github`. It must be an absolute, existing, non-symlink directory. Symlinks, nested `.git` metadata, unsafe paths, oversized snapshots, and conflicting paths fail closed; updates are staged and rolled back on failure rather than written partially.
- Without `development.filesystemRoot`, missing GitHub settings are configuration errors.

## Usage

### Core handler

```ts
import { createBridge } from 'keystatic-github-bridge';

const bridge = createBridge(config);

// Use as a Fetch handler in any server framework or runtime that supports
// standard Request/Response objects.
const response = await bridge(
  new Request('https://cms.example.com/api/keystatic/tree', {
    headers: { authorization: `Basic ${token}` },
  }),
);
```

Every API operation requires successful authentication. The core never emits CORS headers, and `OPTIONS` is rejected rather than answered with permissive preflight.

### Next.js App Router

`createRouteHandlers(config)` targets the **Node.js runtime** only. Configuration and the optional filesystem development backend use Node APIs.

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

The adapter defaults to the `/api/keystatic` route prefix; set `basePath` if the catch-all route is mounted elsewhere. It delegates all protocol operations to the core handler, applies the same auth, origin, HTTPS, and limit checks, and never accepts repository or branch overrides from the request.

Editor protection:

- Use `handlers.protectEditor(handler)` or `handlers.authorizeEditor(request)` for editor route handlers. These enforce authentication plus the same origin, HTTPS, and host boundary.
- For a Keystatic page route, protect it in `middleware.ts` using `createBasicAuth().check(request)` from `keystatic-github-bridge/auth`, or wrap the page in a route handler guarded by `protectEditor`.
- Keystatic editor pages must use `storage: { kind: 'local' }`, and the browser must call `installKeystaticBridgeClient()` before rendering `<Keystatic>`.

The repository contains a minimal Next.js fixture under `tests/fixtures/next-app`; `npm run test:next` verifies a real `next build` against the built package.

### Basic auth

`createBasicAuth({ username, password, realm? })` returns an `AuthProvider` with:

- `authenticate(request)` — returns `{ ok: true }` or `{ ok: false, wwwAuthenticate }`.
- `check(request)` — returns a 401 challenge response when unauthorized, or `null` when authorized.
- `protect(handler)` — wraps a route or page handler, returning the 401 challenge before calling it when unauthorized.

Credentials are compared via SHA-256 digests using constant-time byte comparison. Challenges use `WWW-Authenticate: Basic realm="...", charset="UTF-8"`. The module uses only Web Crypto and Web APIs, so it is safe to import from Edge middleware.

### Browser client

```ts
import { installKeystaticBridgeClient } from 'keystatic-github-bridge/client';

const client = await installKeystaticBridgeClient({
  basePath: '/api/keystatic', // default
  revisionHeader: 'x-keystatic-revision', // default
  onEvent: (event) => console.debug(event),
});
```

The returned handle exposes `ready`, `getRevision()`, `getDraftBase(draftKey)`, `listDraftBases()`, `getEvents()`, and `dispose()`. These are read-only diagnostics except `dispose()`, which restores the patched browser primitives. `installKeystaticBridgeClient()` is idempotent within a page: later calls return the same active handle. Event payloads never contain draft contents or secrets.

`draftKeyFromLocation(location?)` derives the Keystatic 0.6.10 IndexedDB draft key from a local-mode editor URL and is exported for tooling and tests.

### Testing helpers

```ts
import { createFakeCredentialProvider } from 'keystatic-github-bridge/testing';

const credentials = createFakeCredentialProvider('test-token');
// credentials.calls records each CredentialContext requested.
// credentials.setToken(null) makes the next call fail like a provider outage.
```

`createFakeCredentialProvider` is deterministic and intended for tests only.

## How it works

### Request security

Core and Next.js handlers process every request in this order:

1. **Transport** — the request URL must be `https:`; plain `http:` is accepted only for loopback hosts when `development.enabled: true` and `development.allowInsecureHttp: true` were explicitly configured.
2. **Trusted origin and host** — the request URL origin must exactly match `trustedOrigins`. If a `Host` header is present, it must match the URL host. State-changing methods require both `Host` and `Origin`, a trusted `Origin`, and reject `Sec-Fetch-Site` values `cross-site` or `same-site`.
3. **Authentication** — `auth.authenticate(request)` must return `{ ok: true }`. Thrown errors or malformed results are denied.
4. **Routing and method** — only `GET /tree`, `GET /blob/{sha}/{path}`, and `POST /update` are served relative to `basePath`. Other methods return 405 with `Allow`; other paths return 404. No CORS headers are emitted.
5. **Path authorization** — the schema-derived authorizer rejects unsafe or out-of-scope paths before any GitHub or filesystem access.
6. **Payload and snapshot validation** — body size, base64 validity, decoded sizes, operation counts, duplicate or conflicting operations, and snapshot membership are checked before a commit.
7. **Backend operation** — GitHub GraphQL `createCommitOnBranch` with `expectedHeadOid`, or the explicit development filesystem backend.

Error responses are safe plain text (`text/plain; charset=utf-8`) with no raw upstream detail, tokens, or JSON envelope, because unmodified Keystatic 0.6.10 displays response bodies verbatim. The stable error code is carried in the `X-Keystatic-Error` header, and retryability in `X-Keystatic-Retryable: true` when applicable. Raw GitHub messages, tokens, and payloads are never returned or logged.

### Schema-derived path authorization

The authorizer is built from the existing Keystatic config (`storage.kind` must be `local`):

- Collection paths must contain exactly one whole `*` or `**` glob segment and have a non-empty base directory. `**` cannot have a trailing suffix.
- Singleton paths cannot contain globs. Default paths follow Keystatic (`<name>/*/` for collections, `<name>/` for singletons).
- Registered data file names use the resolved content-field extension (`.yaml`, `.json`, `.mdoc`, etc.).
- Files co-located with an entry or singleton directory are permitted beneath that directory only when the schema actually stores entry-relative files (a content/assets field or an asset field without an explicit `directory`). Text-only entries and entries with only external media directories cannot write unrelated siblings.
- Asset `directory` and content-field `directories` declarations authorize recursive media prefixes.
- Content and singleton scopes may not overlap each other or explicit media directories. Nested media directories are allowed because they only describe a union.
- Unsupported field kinds or forms, cyclic schemas, unsafe declared paths, absolute paths, backslashes, percent encodings, `.git` segments, and non-NFC Unicode are rejected.

Repository paths are validated everywhere for repository-relative form, no `.`/`..` segments, no backslash, no `%`, no `?` or `#`, no NUL/control/bidi-format characters, well-formed NFC Unicode, no `.git`/`.gitmodules` segments, and the configured byte limit. Blob URL paths are percent-decoded once and rejected if they contain encoded separators, encoded dots, `?`/`#`, or a literal `%` after decoding.

Repository snapshots fail closed if they contain symbolic links (`120000`), submodules (`160000`/`commit`), unsupported modes, duplicate entries, missing ancestor trees, conflicting file/directory paths, unsafe paths, or more entries than `maxTreeEntries`.

### Signed snapshot revisions and conflict handling

Every successful `/tree`, `/blob`, and `/update` response carries a signed `X-Keystatic-Revision` header (`REVISION_HEADER`). The token is an HMAC-SHA256-signed, URL-safe value bound to the backend kind, repository, branch, and snapshot ID (commit OID for GitHub, root tree SHA for filesystem mode). It contains no credentials.

- **`GET /tree`** returns a JSON array of entries from one Git commit, limited to schema-permitted paths, with ancestor directory entries in parent-before-child order. Symlinks, submodules, unrestricted trees, and out-of-scope files are never returned.
- **`GET /blob/{sha}/{path}`** returns raw blob bytes for a permitted path from the named snapshot. The blob SHA must match the snapshot entry for that path. A valid signed revision is required; reads never fall back to the latest branch head. Missing revisions return 428 `revision_required`.
- **`POST /update`** requires `Content-Type: application/json`, an authenticated request with trusted `Origin` and `Host`, and a valid signed revision. Every addition, deletion, and base64 payload is validated before any commit: duplicates, add+delete on the same path, ancestor/descendant conflicts, out-of-scope or unsafe paths, missing deletions, structural conflicts with the base snapshot, and updates whose projected tree would exceed `maxTreeEntries` are rejected before any backend mutation.
- A rename is an addition and deletion in the same atomic commit. A successful update returns the resulting filtered tree array plus a new revision header.
- Missing revisions return 428 `revision_required`; malformed, tampered, or mismatched revisions return 400 `invalid_revision`; stale revisions (the branch moved, including unrelated pushes) return 409 `revision_conflict` without committing, retrying, or force-pushing. Conflict messages tell the editor the work was not saved and remains in the editor, with copy, discard, reload, and reapply guidance.

Rotating `revisionSigningSecret` invalidates outstanding editor revisions, which fail closed with 400 `invalid_revision`. All server instances for a deployment must share the same secret.

### Atomic GitHub commits and reconciliation

Each update checks the branch head, validates against the base snapshot, and performs **one** Git commit with GitHub GraphQL `createCommitOnBranch` using `expectedHeadOid` set to the base commit OID. Commit messages include a random request marker in the body.

- There is no force-push path and no automatic retry on conflict; exactly one mutation is issued per update request.
- If a mutation times out, fails over the network, returns HTTP 5xx, returns a malformed or missing commit response, or returns an ambiguous GraphQL error (for example `INTERNAL`), the transport reconciles by reading the branch head and walking a bounded first-parent ancestry before doing anything else.
  - If the head is still the base commit, the update is reported as not applied and retryable (503 `commit_not_applied`).
  - If a commit with the matching request marker and original base parent is found in that bounded ancestry, that commit landed and its resulting tree is returned.
  - If the branch moved to another commit on top of the original base without the marker, the result is 409 `revision_conflict`.
  - If reconciliation itself fails or the ancestry bound is exhausted before reaching the original base, 503 `commit_outcome_unknown` is returned without a second commit.
- Permission failures, branch protection, rate limits, missing resources, timeouts, malformed responses, and oversized payloads map to safe, actionable errors.
- GitHub REST blob reads accept GitHub's wrapped base64 response shape, normalize only the LF line breaks before strict canonical decoding, size the response limit for the escaped wrapping, and verify both the declared size and the Git blob SHA.

### Browser concurrency model (`/client`)

`keystatic-github-bridge/client` productionizes a per-tab revision policy for unmodified `@keystatic/core@0.6.10`. It does not fork or patch Keystatic; it wraps browser primitives the local editor already uses.

- **Per-tab signed revision** — `fetch` interception is scoped to the editor origin; foreign-origin requests pass through untouched. It binds this tab's in-memory revision from the first-initiated same-origin `GET /tree` for the loaded context, attaches it to `GET /blob/...` and `POST /update`, adopts the new revision after a successful update, and clears or binds fail-closed when a response lacks a token or the first tree request fails. The current revision is never stored in cookies or cross-tab storage, so separate tabs keep independent revisions.
- **Draft-base binding** — IndexedDB `get`/`put`/`delete` interception on Keystatic's `keystatic/items` draft store records which signed revision each persisted draft instance began from, in an authoritative per-tab in-memory map with best-effort `sessionStorage` persistence (`keystatic-github-bridge:draft-base:<encoded draft key>`). Every draft record written by the adapter carries a unique `__ksbDraftInstanceId`; a sidecar is trusted only when its `instanceId` matches the exact record being read, so a sidecar for the same key can never authorize a different draft instance written by another tab. If `sessionStorage` is unavailable, in-memory state still fails closed.
- **Restored drafts** — a draft restored in the same tab keeps its original base revision even if the tab has loaded a newer `/tree`; missing, legacy, or mismatched instance metadata marks the base `unknown`. Startup reconciliation removes orphaned sidecars whose draft record no longer exists.
- **Conflict behavior** — unknown-base drafts are blocked locally with a 409 plain-text conflict response (`x-keystatic-conflict: draft-base-unknown`) before any `/update` request is sent. Known-base drafts always send their original revision even if it differs from the tab's newer revision, so the server rejects stale or mismatched bases with 409. Failed updates never retry, rebase, or replace the revision; Keystatic displays the actionable message and preserves unsaved input and the IndexedDB draft. On any non-OK update (or local unknown-base 409), the adapter restores this tab's latest draft snapshot into shared IndexedDB if the record was deleted or replaced while editing, so a reload keeps the losing tab's actual contents. On success the new revision is bound and the saved draft's sidecar is cleared.
- **Recovery** — after a conflict, a plain reload restores the same draft and remains blocked. Copy needed changes, discard/reset the draft, reload the editor, then reapply as a fresh edit at the current revision.
- **No credentials** — browser code never receives GitHub tokens or the revision signing secret. The only revision material held by the browser is the opaque signed token in memory and, per tab, in `sessionStorage` for draft bases.

Compatibility is pinned to `@keystatic/core@0.6.10`: the adapter depends on its unencoded `/api/keystatic/*` endpoints, hard-coded `/keystatic` routes, IndexedDB database/store/key shapes, and mount-time draft delete/rewrite behavior. Any Keystatic upgrade must re-run the full browser matrix and protocol contract tests.

## Development

Use npm consistently:

```sh
npm ci
npm run typecheck          # core/Node/test sources
npm run typecheck:browser  # browser fixture/server/spec sources (after build)
npm run lint
npm run format:check
npm run test               # or npm run test:coverage
npm run build
npm run test:next          # builds the minimal Next.js fixture (needs dist)
npm run test:browser       # builds, typechecks browser tests, runs Playwright Chromium matrix
npm run check              # typecheck + lint + format check + tests + build
```

Browser tests require Chromium for Playwright. Install it once with `npx playwright install chromium` (CI uses `npx playwright install --with-deps chromium` in a dedicated job). No secrets, registry credentials, or live GitHub writes are used by the test suite.

### Test suite

- **Unit and integration tests** (`tests/*.test.ts`, Vitest) cover configuration validation, auth, schema authorization, path validation, revisions, protocol behavior, update limits, GitHub App credentials, transport reconciliation, Next.js route handlers, and the development filesystem backend.
- **Browser concurrency suite** (`tests/browser`, 25 Playwright tests) drives the unmodified `@keystatic/core@0.6.10` UI in headless Chromium through the real `/client` adapter and real `createBridge` handler backed by an in-memory fake GitHub transport. It covers two editors, two tabs in one session, cross-tab draft replacement, restored drafts with unknown and mismatched bases, unavailable `sessionStorage`, 409 losing-tab draft recovery across reload, concurrent saves, delayed stale tree/blob responses, reload cache freshness, back/forward navigation, overlapping tree reads, foreign-origin passthrough, unrelated branch pushes, plain-text messages with no-retry behavior, orphaned sidecar cleanup, and positive controls.
- **Protocol and concurrency spike** (`spikes/protocol-concurrency`, with its own lockfile and tooling) contains the self-contained protocol contract and real-browser concurrency gate. Root lint and Prettier ignore `spikes/**`. See [docs/protocol-0.6.10.md](docs/protocol-0.6.10.md) and [docs/concurrency-gate.md](docs/concurrency-gate.md).

### CI

`.github/workflows/ci.yml` runs install, typecheck, lint, format check, tests with coverage thresholds, and build on Node 20, 22, and 24, plus the Next.js fixture build on Node 22 and a separate `browser-concurrency` job that installs Chromium and runs `npm run test:browser`. `.github/workflows/protocol-gate.yml` runs the spike's locked install, Chromium setup, and `npm run verify` on pull requests and pushes to `main`. `.github/workflows/release.yml` is a manual-dispatch release workflow that verifies the `package.json` version is unpublished, runs the repository checks, publishes to npm via OIDC trusted publishing, and creates the `v<version>` tag and GitHub Release.

## Limitations and notes

- **Keystatic version pin** — only `@keystatic/core@0.6.10` local-mode protocol and browser adapter internals are supported. Other Keystatic versions and other storage modes are not supported. Widening support requires new protocol and browser compatibility tests.
- **One repository and branch per handler** — the configured repository and branch are server-controlled; create separate handlers for different targets.
- **No built-in rate limiter** — deployers should apply rate limiting and request body caps at the edge or reverse proxy for `/api/keystatic/*` and editor routes, and add brute-force throttling for Basic Auth. See [docs/security.md](docs/security.md).
- **No PAT adapter included** — the included provider uses GitHub App installation tokens. Other token sources can implement `CredentialProvider`.
- **Next.js runtime** — `/next` requires the Node.js runtime; Edge runtime is not supported. `/auth` is Web API-only and can run in Edge middleware.
- **Restored draft conflicts** — restored drafts with unknown or mismatched bases are conservatively blocked; there is no automatic merge or rebase. IndexedDB drafts are shared origin-wide, so restoring a losing tab's conflict snapshot can overwrite a concurrently written record for the same key; this is inherent to unmodified Keystatic 0.6.10.
- **Unsupported media filenames** — unmodified Keystatic 0.6.10 cannot represent media paths containing `#`, `?`, or `%` in its blob URL template; the bridge rejects such paths everywhere instead of guessing.
- **XSS assumption** — like any browser-side integration, script injection in the editor origin can act as the editor. Keep content security headers, dependency hygiene, and output escaping in the host application.

## Contributing

Contributions are welcome. Please open an issue to discuss significant changes before submitting a pull request.

- Use npm and keep changes consistent with the existing TypeScript, ESLint, and Prettier configuration.
- Run `npm run check` before submitting. For changes affecting the browser adapter or protocol behavior, also run `npm run test:browser` (and the spike suite under `spikes/protocol-concurrency` when protocol fixtures are affected).
- Do not add real secrets, registry credentials, or live GitHub writes to tests. Use the in-memory fake GitHub transport and `createFakeCredentialProvider` from the testing entry point.
- Changes to supported Keystatic versions must include updated protocol contract and browser compatibility coverage.

## License

Released under the [MIT License](LICENSE). Copyright (c) 2026 Tamás Angyan.
