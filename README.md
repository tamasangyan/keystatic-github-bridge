# keystatic-github-bridge

A standalone package that lets editors use the existing Keystatic UI with site credentials, without GitHub accounts or repository access. Each site supplies its own Keystatic schema/config, authentication settings, repository and target branch. A save creates a single Git commit that the site's deployment pipeline can pick up.

> **Status: private, unpublished implementation of the core package.**
> `package.json` keeps `"private": true` and `"license": "UNLICENSED"`, and there is no license file; license, npm namespace and the credential strategy are still open owner decisions (#4). No npm publish or release automation is configured. The `/client` export is intentionally not shipped yet: it depends on the Stage 2 concurrency gate (#3) and issue #11.

Background and acceptance criteria: [tamasangyan/levine#15](https://github.com/tamasangyan/levine/issues/15).

## Exports

| Export                            | Responsibility                                                                                                   |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `keystatic-github-bridge`         | Framework-independent `createBridge(config)` returning a standard Fetch handler `(Request) => Promise<Response>` |
| `keystatic-github-bridge/next`    | `createRouteHandlers(config)` for the Next.js App Router (Node runtime)                                          |
| `keystatic-github-bridge/auth`    | `createBasicAuth()` for editor and API protection (also usable from Edge middleware)                             |
| `keystatic-github-bridge/testing` | `createFakeCredentialProvider()` for tests                                                                       |
| `keystatic-github-bridge/client`  | Not exported yet; blocked by the #3 concurrency gate and #11                                                     |

The package is ESM-only and targets Node `>=20.9.0`. `next` is an optional peer dependency; the core has zero runtime dependencies.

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

- `keystatic`: existing Keystatic config with `storage: { kind: 'local' }`. Schema paths are derived from collections, singletons, asset fields, and content-field directories. Unsupported/ambiguous shapes (missing/extra wildcards, overlapping content/media scopes, malformed formats or `contentField` paths, unknown field kinds, cyclic schemas, unsafe paths) are rejected. `storage.pathPrefix` is rejected because it is ambiguous for this protocol.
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

Exceeding a body/upload/count/path limit returns HTTP 413 with a specific error code. See [docs/security.md](docs/security.md) for rate limiting guidance and the full error model.

## Protocol (pinned compatibility target: `@keystatic/core@0.6.10`)

The local-editor protocol is a version-specific compatibility layer and is kept internal. Only unmodified `@keystatic/core@0.6.10` is targeted; widening support requires new compatibility tests.

### Snapshot revisions

Every successful read and write response (`/tree`, `/blob`, `/update`) carries a signed `X-Keystatic-Revision` header. The token is an HMAC-SHA256-signed, URL-safe value bound to the backend kind, repository, branch and snapshot ID (commit OID for GitHub, root tree SHA for filesystem mode). It contains no credentials. `/client` (#11) is expected to bind per-tab signed revisions and send the header on writes.

### `GET /tree`

Returns a JSON array of entries from one Git commit, limited to schema-permitted paths:

```json
[{ "path": "src/content/posts/hello/index.mdoc", "mode": "100644", "type": "blob", "sha": "..." }]
```

Ancestor directory entries (`type: "tree"`, `mode: "040000"`) are included in parent-before-child order. Unrestricted trees, symlinks, submodules and out-of-scope files are never returned; a repository containing a symlink or submodule fails closed.

### `GET /blob/{sha}/{path}`

Returns raw blob bytes for a permitted path from the snapshot. The `{path}` is decoded exactly once and rejected if it contains traversal, dot segments, backslashes, NUL/control characters, non-NFC Unicode, percent-encoded separators/percent signs, or other ambiguous encodings. The blob SHA must match the snapshot entry for that path. An optional `X-Keystatic-Revision` header reads from the named snapshot instead of the current branch head.

### `POST /update`

Requires `Content-Type: application/json`, an authenticated request with trusted `Origin` and `Host`, and a valid `X-Keystatic-Revision` header.

```json
{
  "additions": [{ "path": "src/content/posts/new/index.mdoc", "contents": "<canonical base64>" }],
  "deletions": [{ "path": "src/content/posts/old/index.mdoc" }]
}
```

- Every addition, deletion and base-64 payload is validated before any commit; duplicates, add+delete on the same path, ancestor/descendant conflicts, out-of-scope or unsafe paths, missing deletions and structural conflicts with the base snapshot are rejected.
- A rename is an addition and deletion in the same atomic commit.
- Missing revisions return 428 `revision_required`; malformed/tampered/mismatched revisions return 400 `invalid_revision`; stale revisions (branch moved, including unrelated pushes) return 409 `revision_conflict` without committing, retrying or force-pushing.
- A successful update returns the resulting filtered tree array (as `/tree` would) plus a new `X-Keystatic-Revision` header.

### GitHub transport behavior

Each update checks the branch head, validates against the base snapshot and performs **one** Git commit with GitHub GraphQL `createCommitOnBranch` using `expectedHeadOid` set to the base commit OID. Commit messages include a random request marker in the body.

- There is no force-push path and no automatic retry on conflict.
- If a mutation times out, fails over the network, returns HTTP 5xx or returns a malformed/missing commit response, the transport reconciles by reading the branch head before doing anything else. If the head is still the base commit, the update is reported as not applied and retryable (503 `commit_not_applied`). If the head advanced to the commit carrying the matching request marker and parent, that commit landed and its resulting tree is returned. If another commit moved the branch, the result is 409 `revision_conflict`; if reconciliation itself fails, 503 `commit_outcome_unknown` is returned without a second commit.
- Permission failures, branch protection, rate limits, missing resources, timeouts, malformed responses and oversized payloads map to safe, actionable errors. Raw GitHub messages, tokens and payloads are never returned or logged.

## Authentication and request security

- `createBasicAuth({ username, password, realm? })` returns an `AuthProvider` with `authenticate`, `check` (401 challenge or null) and `protect` (wraps a handler). Credentials are compared via SHA-256 digests using constant-time byte comparison. Challenges use `WWW-Authenticate: Basic realm="...", charset="UTF-8"`.
- Every API operation requires successful authentication. The core never emits CORS headers; `OPTIONS` is rejected rather than answered with permissive preflight.
- Requests require HTTPS (except the explicit loopback development exception), a trusted origin and host, and state-changing requests require `Origin`, `Host` and safe `Sec-Fetch-Site` values. Mismatched or missing headers are rejected before authentication or GitHub access.
- Error responses are JSON and always have the shape `{ "error": { "code", "message", "retryable"? } }`.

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
- Keystatic editor pages should use `storage: { kind: 'local' }`; the UI then calls the bridge's `/tree`, `/blob` and `/update` endpoints.

The repository contains a minimal Next.js fixture (`tests/fixtures/next-app`). Vitest route-handler tests exercise it with real `NextRequest` objects, and `npm run test:next` (after `npm run build`) verifies a real `next build` against the built package.

## Development commands

Use npm consistently:

```sh
npm ci
npm run typecheck
npm run lint
npm run format:check
npm run test        # or npm run test:coverage
npm run build
npm run test:next   # after build; builds the minimal Next.js fixture
npm run check       # typecheck + lint + format check + tests + build
```

CI (`.github/workflows/ci.yml`) runs install, typecheck, lint, format check, tests with coverage thresholds, and build on Node 20/22/24, plus the Next.js fixture build on Node 22. There is no publish/release workflow or registry credential configuration.

## Pending work and open decisions

- **#3/#11:** The editor-only browser revision adapter (`/client`) and per-tab revision binding are not implemented; the signed revision header and `/blob` revision support are the seam for it. Publication remains gated on proving the concurrency policy without a Keystatic fork.
- **#4 (open):** GitHub App-only vs. fine-grained PAT, npm namespace/name, and license choice. The package stays private and `UNLICENSED`; no license file is present.
- **#12+:** Runnable examples, portability checks against a second schema, compatibility matrix, release documentation, and publication are out of scope for this branch.
- Concrete PAT adapter: intentionally not added until #4 is decided.
- Automated browser-level testing against the real Keystatic UI is being handled by the protocol/concurrency workstreams; this branch tests the exact protocol shapes observed from the published `@keystatic/core@0.6.10` package.
