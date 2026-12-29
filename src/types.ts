export interface RepositoryCoordinates {
  readonly owner: string;
  readonly name: string;
}

export type RepositoryOption = string | RepositoryCoordinates;

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface GitHubOptions {
  /** Repository in `owner/name` form or as separate coordinates. Server-controlled. */
  readonly repository: RepositoryOption;
  /** Target branch. It is never read from client input. */
  readonly branch: string;
  /** GitHub REST/GraphQL origin. Defaults to https://api.github.com. */
  readonly apiBaseUrl?: string;
  /** Optional custom Fetch implementation for proxies or deterministic tests. */
  readonly fetch?: FetchLike;
}

export interface CredentialContext {
  readonly repository: RepositoryCoordinates;
  readonly branch: string;
  readonly operation: 'read' | 'write';
}

export interface Credential {
  readonly token: string;
  readonly expiresAt?: Date | string;
}

/**
 * Server-side credential provider. Returned tokens are used only by the
 * transport and must never be sent to clients or included in errors/logs.
 */
export interface CredentialProvider {
  getCredential(context: CredentialContext): Credential | Promise<Credential>;
}

export type AuthResult =
  { readonly ok: true } | { readonly ok: false; readonly wwwAuthenticate?: string };

/**
 * Server-side request authenticator. Every API request (and editor route
 * guard) is denied unless authenticate() explicitly returns { ok: true }.
 */
export interface AuthProvider {
  authenticate(request: Request): AuthResult | Promise<AuthResult>;
}

export interface BridgeLimits {
  /** Maximum encoded HTTP request body size in bytes. */
  readonly maxBodyBytes: number;
  /** Maximum decoded size of a single added file or downloaded blob in bytes. */
  readonly maxBlobBytes: number;
  /** Maximum total decoded bytes of all additions in one update. */
  readonly maxTotalDecodedBytes: number;
  /** Maximum number of additions plus deletions in one update. */
  readonly maxUpdateFiles: number;
  /** Maximum UTF-8 byte length of a repository path. */
  readonly maxPathBytes: number;
  /** Maximum number of entries accepted from a repository tree snapshot. */
  readonly maxTreeEntries: number;
  /** Maximum GitHub API response body size in bytes. */
  readonly maxApiResponseBytes: number;
  /** Timeout for a single GitHub API request in milliseconds. */
  readonly requestTimeoutMs: number;
}

export interface DevelopmentOptions {
  /** Must be explicitly true; this mode is rejected when NODE_ENV=production. */
  readonly enabled: true;
  /**
   * Local-development-only exception that allows plain HTTP for loopback
   * hosts (localhost, 127.0.0.1, ::1). Never applies to non-loopback hosts.
   */
  readonly allowInsecureHttp?: boolean;
  /**
   * Absolute path to a local repository root. When present, the bridge edits
   * this directory instead of GitHub. Cannot be combined with `github`.
   */
  readonly filesystemRoot?: string;
}

/**
 * Structural subset of a Keystatic config. The storage must be `{ kind: 'local' }`
 * because the bridge serves the local-editor HTTP protocol.
 */
export interface KeystaticConfigLike {
  readonly storage: { readonly kind: string } & Record<string, unknown>;
  readonly collections?: Readonly<Record<string, KeystaticEntryLike>> | undefined;
  readonly singletons?: Readonly<Record<string, KeystaticEntryLike>> | undefined;
  readonly [key: string]: unknown;
}

export interface KeystaticEntryLike {
  readonly path?: string | undefined;
  readonly format?: unknown;
  readonly schema: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

export interface BridgeConfig {
  /** Existing Keystatic config whose schema defines every permitted path. */
  readonly keystatic: KeystaticConfigLike;
  /** Server-controlled GitHub repository/branch settings (required unless filesystemRoot is set). */
  readonly github?: GitHubOptions;
  /** Server-side credential provider (required in GitHub mode). */
  readonly credentials?: CredentialProvider;
  /** Required authentication provider, e.g. createBasicAuth() from keystatic-github-bridge/auth. */
  readonly auth: AuthProvider;
  /** Exact origins (scheme + host + optional port) allowed to call the bridge. */
  readonly trustedOrigins: readonly string[];
  /** High-entropy secret (at least 32 bytes) used to sign snapshot revisions. */
  readonly revisionSigningSecret: string;
  /** Optional overrides for documented safe defaults. */
  readonly limits?: Partial<BridgeLimits>;
  /** Explicit local development configuration (rejected when NODE_ENV=production). */
  readonly development?: DevelopmentOptions;
  /**
   * URL prefix under which the handler is mounted. Core defaults to '' (routes
   * are /tree, /blob/..., /update); the Next.js adapter defaults to /api/keystatic.
   */
  readonly basePath?: string;
}

export type BridgeHandler = (request: Request) => Promise<Response>;
