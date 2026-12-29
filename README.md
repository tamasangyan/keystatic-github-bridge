# keystatic-github-bridge

> **Status: design stage — not yet implemented or published to npm.**
> The architecture has been planned and the design below is agreed, but no package exists yet. Nothing here is currently installable.

A planned standalone package that lets editors use the existing Keystatic UI with site credentials, without GitHub accounts or repository access. Each site supplies its own Keystatic schema/config, authentication settings, repository and target branch. A save creates a Git commit that the site's deployment pipeline can pick up.

Levine is the first intended consumer. A second example project with a different schema is planned to demonstrate that the package is portable and can be installed without copying Levine-specific code or running a separate CMS server.

Background and acceptance criteria: [tamasangyan/levine#15](https://github.com/tamasangyan/levine/issues/15).

## Intended architecture

Keystatic has no documented pluggable storage interface, so the bridge treats the local editor's HTTP protocol as a version-specific compatibility layer. It initially targets exactly `@keystatic/core@0.6.10`; wider compatibility will be added only after protocol and browser tests pass.

The package is planned to expose:

| Proposed export | Responsibility |
|---|---|
| `keystatic-github-bridge` | Framework-independent `createBridge()`, returning a standard Fetch request handler |
| `keystatic-github-bridge/next` | `createRouteHandlers()` for the Next.js Node runtime |
| `keystatic-github-bridge/auth` | `createBasicAuth()` to protect editor pages and API operations |
| `keystatic-github-bridge/client` | Editor-only revision adapter, conditional on the concurrency safety gate below |

Configuration is intended to accept the existing Keystatic config, repository, branch, credential provider, authentication settings, trusted origin and configurable limits. GitHub transport, protocol translation, path authorization and snapshot management stay internal. Native filesystem editing remains available through an explicit development configuration.

### Keystatic operations served

| Operation | Bridge behavior |
|---|---|
| `GET /tree` | Return permitted entries from one Git commit |
| `GET /blob/{sha}/{path}` | Verify the path and blob belong to that snapshot |
| `POST /update` | Validate additions and deletions, then commit atomically |

## Concurrent editing policy

Keystatic's update payloads carry no base revision, and the UI can restore drafts. The owner-approved policy is:

- Each editing context is bound to a **signed repository revision** through the editor-only browser adapter.
- Revisions are independent across tabs.
- Conflicts are **branch-wide**: any intervening push, even to an unrelated file, blocks the save.
- Unsaved work is preserved in the editor when a conflict is reported.
- Restored drafts with an unknown or mismatched base revision are blocked.
- Stale, missing or invalid revisions are rejected.

**Publication is gated on tests proving this is safe without a Keystatic fork.** Tests must cover separate editors, two tabs in the same session, restored drafts, concurrent saves, navigation/cache races and unrelated pushes. If the adapter cannot pass those tests, publication will be paused and an upstream Keystatic extension pursued instead. A shared session cookie is not sufficient for these guarantees.

## Atomic GitHub operations

- Use GitHub GraphQL `createCommitOnBranch` with `expectedHeadOid`.
- Each successful update creates exactly one commit containing all additions and deletions; a rename is an addition and deletion in the same mutation.
- Return the tree belonging to the resulting commit.
- Never force-push and never blindly retry a conflicting write; reconcile ambiguous network failures before attempting another commit.
- Repository-scoped credentials are preferred.

## Security expectations

- Require HTTPS and fail closed on incomplete configuration.
- Authenticate editor pages and every API operation.
- Enforce trusted origins and CSRF protection (Basic Auth credentials are sent automatically by browsers).
- Derive permitted content and media paths from the site's schema; reject traversal, ambiguous paths, symlinks, submodules and unsupported configurations.
- Validate encoded and decoded sizes, file counts, duplicate paths and conflicting operations.
- Never expose GitHub credentials, unrestricted repository trees or raw upstream errors.
- Document rate limiting and request limits at the host level.

## Planned delivery stages

| Stage | Exit criterion |
|---|---|
| 1. Protocol feasibility | Unmodified Keystatic UI can read and write through the bridge |
| 2. Concurrency | Two editors, two tabs, restored drafts and cache races cannot overwrite newer work |
| 3. GitHub implementation | Atomic commits and safe handling of permission failures, conflicts and timeouts |
| 4. Security and Next.js | Authentication, path restrictions, origin checks and upload limits pass adversarial tests |
| 5. Portability | The same packed npm artifact works with two independently configured schemas |
| 6. Release | Typed exports, runnable example, compatibility matrix, license and installation documentation |

## Open owner decisions

These are not decided yet:

- GitHub App credentials only, or also fine-grained personal access tokens?
- Which npm namespace and package name?
- Which open-source license?

No license has been chosen; this repository does not yet grant any license.
