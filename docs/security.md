# Security, limits and deployment guide

This document covers the security properties of `keystatic-github-bridge`, its request limits, browser client behavior, and the host-level controls deployers must supply.

## Trust boundary

- **Server-side secrets.** The bridge holds GitHub credentials, repository/branch configuration and the revision signing secret. None of these are sent to browser code. The browser only sees the Keystatic local protocol endpoints, opaque signed revision tokens, and the per-tab draft-base sidecar needed by `/client`.
- **Server-controlled scope.** Repository, branch, Keystatic schema and trusted origins come only from server configuration. No request parameter, header or body can change them.
- **Fail closed.** Invalid or incomplete configuration throws `BridgeConfigError` at handler creation. Unexpected internal errors and upstream failures become generic safe plain-text errors; raw upstream messages, tokens and payloads are not returned or logged.

## Request processing order

Core and Next.js handlers apply checks in this order:

1. **Transport:** request URL must be `https:`; plain `http:` is accepted only for loopback hosts when `development.enabled: true` and `development.allowInsecureHttp: true` were explicitly configured. Development configuration is rejected entirely when `NODE_ENV=production`.
2. **Trusted origin/host:** the request URL origin must exactly match `trustedOrigins`. If a `Host` header is present it must match the URL host. State-changing methods (anything except GET/HEAD) require both `Host` and `Origin` headers, a trusted `Origin`, and reject `Sec-Fetch-Site` values `cross-site` or `same-site`.
3. **Authentication:** `auth.authenticate(request)` must return `{ ok: true }`. Any thrown error or malformed result is denied. `createBasicAuth()` uses constant-time comparison of SHA-256 credential digests.
4. **Routing and method:** only `GET /tree`, `GET /blob/{sha}/{path}` and `POST /update` are served (relative to `basePath`). Other methods return 405 with `Allow`; other paths return 404. No CORS headers are emitted, and `OPTIONS` is never answered with permissive CORS preflight.
5. **Path authorization:** schema-derived authorizer rejects unsafe or out-of-scope paths before any GitHub/filesystem access for `/update` and `/blob`.
6. **Payload and snapshot validation:** body size, base64 validity, decoded sizes, operation counts, duplicate/conflicting operations and snapshot membership are checked before a commit.
7. **Backend operation:** GitHub GraphQL `createCommitOnBranch` with `expectedHeadOid`, or the explicit development filesystem backend.

## Schema-derived path authorization

The authorizer is built from the existing Keystatic config (`storage.kind` must be `local`):

- Collection paths must contain exactly one whole `*` or `**` glob segment and have a non-empty base directory. `**` cannot have a trailing suffix.
- Singleton paths cannot contain globs. Default paths follow Keystatic (`<name>/*/` for collections, `<name>/` for singletons).
- Registered data file names use the resolved data/content-field extension (`.yaml`, `.json`, `.mdoc`, etc.). Files co-located with an entry/singleton directory are allowed beneath that directory only when the schema actually stores entry-relative files (a content/assets field or an asset field without an explicit `directory`); text-only entries and entries with only external media directories cannot write unrelated siblings.
- Asset `directory` and content-field `directories` declarations authorize recursive media prefixes.
- Content/singleton scopes may not overlap each other or explicit media directories (which would make ownership ambiguous or widen access beyond the declared location). Nested media directories are allowed as they only describe a union.
- Unsupported field kinds/form kinds, cyclic schemas, unsafe declared paths, absolute paths, backslashes, percent encodings, `.git` segments and non-NFC Unicode are rejected.

Repository paths are validated everywhere for: repository-relative form (no leading/trailing slash or empty segments), no `.`/`..` segments, no backslash, no `%` (ambiguous encoding), no `?` or `#` (the unmodified Keystatic 0.6.10 UI embeds blob paths unencoded in a URL and cannot reliably fetch or save them), no NUL/control/bidi-format characters, well-formed NFC Unicode, no `.git`/`.gitmodules` segments, and the configured byte limit. Blob URL paths are percent-decoded once and rejected if they contain encoded separators, encoded dots, `?`/`#`, or a literal `%` after decoding.

Repository snapshots also fail closed if they contain symbolic links (`120000`), submodules (`160000`/`commit`), unsupported modes, duplicate entries, missing ancestor trees, conflicting file/directory paths, unsafe paths or more entries than `maxTreeEntries`.

## Limits and error behavior

Default limits (all configurable through `limits`; values must be positive safe integers and omitted values keep their defaults):

| Limit                  | Default | Exceeded behavior                                                                                                                                                                                          |
| ---------------------- | ------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxBodyBytes`         |  16 MiB | 413 `payload_too_large`; checked from `Content-Length` when present and enforced while streaming                                                                                                           |
| `maxBlobBytes`         |   5 MiB | 413 `blob_too_large` for an added file or requested blob                                                                                                                                                   |
| `maxTotalDecodedBytes` |  10 MiB | 413 `limit_exceeded` for the sum of decoded additions                                                                                                                                                      |
| `maxUpdateFiles`       |     100 | 413 `limit_exceeded` for additions + deletions                                                                                                                                                             |
| `maxPathBytes`         |     512 | 400 `invalid_path` when exceeded                                                                                                                                                                           |
| `maxTreeEntries`       |  25,000 | Snapshot reads exceeding it return 500 `repository_tree_too_large`; updates whose projected entry count (blobs + directories) would exceed it return 413 `limit_exceeded` before either backend is mutated |
| `maxApiResponseBytes`  |  12 MiB | 502 `invalid_github_response` (or a more specific safe error where mapped); blob response limits also account for GitHub's escaped LF base64 wrapping                                                      |
| `requestTimeoutMs`     |  15,000 | Read timeouts: 504 `github_timeout`; mutation timeouts reconcile before returning 503 `commit_not_applied`, 409 `revision_conflict` or 503 `commit_outcome_unknown`                                        |

Limits are never unbounded; unknown keys are rejected so a typo cannot silently disable a protection.

### Error response shape

Error bodies are safe plain text (`text/plain; charset=utf-8`), because unmodified Keystatic 0.6.10 displays the response body verbatim in a Notice and does not parse JSON errors. The stable error code is exposed in the `X-Keystatic-Error` response header, and retryable errors also carry `X-Keystatic-Retryable: true`.

```text
Conflict: the branch changed since this edit began, so the save was blocked. Your work was NOT saved and is still in the editor. Copy your changes if needed, discard the draft, reload the editor to load the latest content, then reapply them.
```

Messages never contain raw upstream text, request paths chosen by the client, credentials, stack traces or JSON envelopes. HTTP status codes include 400 (invalid request/JSON/path/revision/update), 401 (authentication), 403 (origin/host/HTTPS/path/permission/branch protection), 404, 405, 408 (cancelled), 409 (revision conflict), 413 (limits), 415 (content type), 428 (missing revision), 502/503/504 (safe upstream/transport failures). The browser client's local unknown-draft-base conflict is plain text with status 409 and `x-keystatic-conflict: draft-base-unknown` because unmodified Keystatic displays error bodies as text.

## Revision and conflict model

- Responses to `/tree`, `/blob` and `/update` carry `X-Keystatic-Revision`: `kgbr1.<base64url payload>.<base64url HMAC-SHA256>`. The payload identifies backend (`github`/`filesystem`), repository, branch and snapshot ID.
- The signing secret (`revisionSigningSecret`, at least 32 bytes) must be shared by all server instances serving the same deployment. Rotating it invalidates outstanding editor revisions, which then fail closed with 400 `invalid_revision`; the editor must copy work, discard the draft, reload and reapply as a fresh edit (a plain reload preserves the rejected draft token and stays blocked).
- Blob reads require a valid signed revision and always resolve against that named snapshot; missing revisions return 428 `revision_required` and never fall back to the latest branch head.
- Updates require a valid revision and compare it with the current branch head. Any branch head change since the snapshot, including an unrelated file, blocks the write with 409 `revision_conflict`. There is no rebase, force-push or automatic retry.
- Ambiguous GitHub mutations (network/timeout/5xx/malformed responses and ambiguous GraphQL errors such as `INTERNAL`) are reconciled by walking a bounded first-parent ancestry from the branch head for a commit carrying the request marker with the original base parent. If found, that commit's tree is returned even if a later unrelated push advanced the head; if another commit sits directly on the original base without the marker the result is 409; if the bound is exhausted or reconciliation fails the outcome is reported as retryable 503 `commit_outcome_unknown`. A second commit is never issued.

## Browser client (`/client`)

`keystatic-github-bridge/client` is an editor-only browser module implementing the approved per-tab revision policy for unmodified `@keystatic/core@0.6.10`:

- **No server secrets or GitHub credentials.** The browser holds only opaque signed revision tokens in page memory and, per tab, a draft-base sidecar in `sessionStorage` (`keystatic-github-bridge:draft-base:<encoded draft key>`) containing an opaque revision token, a Keystatic tree-key marker and an adapter-issued draft record `instanceId`. Nothing is written to cookies or cross-tab `localStorage`.
- **Scoped interception and immutable edit base.** `fetch` interception only inspects/modifies same-origin editor requests; foreign-origin requests pass through unchanged and never affect tab revision state. The first-initiated same-origin `GET /tree` binds the loaded context's revision; later or overlapping tree reads are ignored for base binding, and missing/failed tokens fail closed.
- **Per-tab isolation and draft instance identity.** Two tabs in one session, or two browser contexts, maintain independent in-memory revisions and independent `sessionStorage`, while IndexedDB drafts remain shared by the origin. Each draft record written by the adapter carries `__ksbDraftInstanceId`; a sidecar/base is only trusted when its `instanceId` matches that exact record. A draft restored in a new tab/session, a legacy record without an instance id, or a shared record replaced by another tab therefore has missing/mismatched identity and is treated as unknown, never authorized by a same-key sidecar.
- **Draft restore safety and fail-closed memory.** The adapter intercepts IndexedDB `keystatic/items` reads/writes/deletes. Keystatic 0.6.10 spuriously deletes and rewrites restored drafts on mount; the adapter preserves the original draft base across those operations and never re-binds a restored draft to the tab's newer revision. The in-memory draft-base map is authoritative; if `sessionStorage` throws or is unavailable, unknown/known state is still enforced in memory and never falls back to the latest tree revision. Startup reconciliation removes orphaned sidecars whose draft record no longer exists.
- **Conflict handling and losing-draft recovery.** Unknown-base restored drafts (or restored keys without a provable base) are blocked locally with a 409 response before any `/update` request; mismatched known-base drafts send their original revision and are rejected by the server with 409. Failed requests preserve the in-memory revision, base, editor input and IndexedDB draft; no retry, rebase or refresh occurs. On any non-OK update, the adapter restores this tab's latest draft snapshot into shared IndexedDB if the record was deleted or replaced while editing, so reloading the losing tab keeps its actual contents and stale base.
- **Version pin.** The adapter is tightly coupled to `@keystatic/core@0.6.10` local-mode routes, `/api/keystatic/*` endpoints, IndexedDB schema and mount behavior. It is not a stable Keystatic protocol guarantee and must be re-validated for every Keystatic version change.
- **XSS assumption.** Like any browser-side integration, script injection in the editor origin can act as the editor. Keep content security headers, dependency hygiene and output escaping in the host application; the bridge cannot protect against a compromised same-origin script.

## Development exception and filesystem mode

- `development.enabled: true` is required for any development-only behavior and is rejected when `NODE_ENV=production` (fail closed in production builds even if development config is accidentally left in place).
- `development.allowInsecureHttp: true` allows HTTP only for `localhost`, `127.0.0.1` and `::1`.
- `development.filesystemRoot` selects explicit local filesystem editing. It cannot be combined with `github`, must be an absolute existing non-symlink directory, and is only available outside production. The filesystem backend rejects symlinks, nested `.git` trees, non-regular files, unsafe paths and branch changes (including files outside the Keystatic schema) detected before commit. Writes are staged and rolled back on failure.
- Never expose the development filesystem root to untrusted writers; filesystem mode still requires authentication and trusted origins.

## Host-level rate limiting and request limits

The library deliberately does **not** implement a built-in rate limiter. Serverless instances do not share process memory, and authentication/limits should be enforced consistently before requests reach the handler. Deployers should:

- Apply rate limiting at the edge/reverse proxy (for example Cloudflare WAF/Rate Limiting, Vercel Firewall, or nginx `limit_req`) to `/api/keystatic/*` and editor routes. Recommend per-client-IP and per-authenticated-user limits, with lower burst limits for `POST /update` than reads.
- Request body caps at the proxy as a second line of defense, matching or being more restrictive than `limits.maxBodyBytes`. Next.js route handlers do not provide a built-in body limit; the bridge enforces its own limit while reading the stream, but a proxy cap prevents large payloads from being buffered first.
- Set upstream/proxy timeouts so long-running GitHub calls are bounded. The bridge times out each GitHub API request at `limits.requestTimeoutMs`; leave proxy timeouts slightly higher or equal, and configure platform function timeouts accordingly.
- Add brute-force throttling/lockout for Basic Auth (for example per IP + path, and consider a WAF rule or tunnel access policy) because HTTP Basic credentials are long-lived shared secrets.
- Monitor 401/403/409/413/5xx rates and alerts for repeated `commit_outcome_unknown` or `github_auth_failed` responses (the latter often indicates expired/wrong App credentials or missing repository permissions).
- Keep `revisionSigningSecret`, Basic Auth password and GitHub App private key in a secret manager, rotate them deliberately, and never place them in client bundles or `NEXT_PUBLIC_*` variables.

## GitHub App credential provider

`createGitHubAppCredentialProvider`:

- Validates the App ID, installation ID and RSA private key (PKCS#1 or PKCS#8) at creation without echoing key material.
- Signs an RS256 JWT with a short lifetime (`iat` now-30s, `exp` now+300s) and calls `POST /app/installations/{installation_id}/access_tokens` with `repositories: [repository.name]` so the resulting token is scoped to the configured repository.
- Caches tokens per `owner/name` until `refreshMarginMs` (default 5 minutes) before `expires_at`, and shares in-flight exchanges between concurrent requests.
- Treats non-2xx responses, invalid JSON, missing tokens and invalid expiry as generic errors without including response bodies or JWTs. Tokens are never logged.

## Known limitations

- Only `@keystatic/core@0.6.10`'s local-editor protocol and browser adapter internals are targeted. Other Keystatic versions or storage modes are not supported.
- The Next.js adapter requires the Node.js runtime; Edge runtime is not supported because configuration and the development filesystem backend use Node APIs. Basic Auth from `/auth` itself uses only Web Crypto/Web APIs and is suitable for Edge middleware.
- Restored drafts with unknown or mismatched bases are conservatively blocked; there is no automatic merge or rebase. Recovery is copy changes, discard/reset the draft, reload, then reapply. A plain reload after a conflict restores the same blocked draft. Because IndexedDB drafts are shared origin-wide, restoring a losing tab's conflict snapshot can overwrite a concurrently written record for the same key; this limitation is inherent to unmodified Keystatic 0.6.10.
- Unmodified Keystatic 0.6.10 cannot represent media paths containing `#`, `?` or `%` in its blob URL template; the bridge rejects such paths everywhere (schema, blob reads and updates) instead of guessing.
- The included credential provider uses GitHub App installation tokens; sites with another token source can implement `CredentialProvider`. Runnable examples and a portability matrix are not included yet.
