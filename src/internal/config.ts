import { isAbsolute, parse as parsePath, resolve as resolvePath } from 'node:path';
import { BridgeConfigError } from './errors.js';
import { normalizeLimits } from './limits.js';
import { isLoopbackHost, validateSafeRepoPath } from './paths.js';
import { RevisionSigner, type BackendKind } from './revision.js';
import { createPathAuthorizer, type PathAuthorizer } from './schema-authorizer.js';
import { utf8Encode } from './crypto.js';
import type {
  AuthProvider,
  BridgeLimits,
  CredentialProvider,
  FetchLike,
  RepositoryCoordinates,
} from '../types.js';

export interface NormalizedGitHubConfig {
  readonly repository: RepositoryCoordinates;
  readonly fullName: string;
  readonly branch: string;
  readonly apiBaseUrl: string;
  readonly fetchImpl: FetchLike;
}

export interface NormalizedConfig {
  readonly backendKind: BackendKind;
  readonly authorizer: PathAuthorizer;
  readonly github?: NormalizedGitHubConfig;
  readonly filesystemRoot?: string;
  readonly credentials?: CredentialProvider;
  readonly auth: AuthProvider;
  readonly trustedOrigins: ReadonlySet<string>;
  readonly limits: BridgeLimits;
  readonly revisionSigner: RevisionSigner;
  readonly basePath: string;
  readonly allowInsecureHttp: boolean;
}

const TOP_LEVEL_KEYS = new Set([
  'keystatic',
  'github',
  'credentials',
  'auth',
  'trustedOrigins',
  'revisionSigningSecret',
  'limits',
  'development',
  'basePath',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function configError(message: string): BridgeConfigError {
  return new BridgeConfigError(message);
}

export function isProductionEnvironment(): boolean {
  return typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
}

function validateGithubOptions(raw: unknown, allowInsecureHttp: boolean): NormalizedGitHubConfig {
  if (!isPlainObject(raw)) throw configError('`github` configuration is required.');
  for (const key of Object.keys(raw)) {
    if (!['repository', 'branch', 'apiBaseUrl', 'fetch'].includes(key)) {
      throw configError('`github` contains an unsupported option.');
    }
  }

  const repositoryRaw = raw.repository;
  let owner: string | undefined;
  let name: string | undefined;
  if (typeof repositoryRaw === 'string') {
    const parts = repositoryRaw.split('/');
    if (parts.length !== 2) {
      throw configError('`github.repository` must be in "owner/name" form.');
    }
    owner = parts[0];
    name = parts[1];
  } else if (isPlainObject(repositoryRaw)) {
    for (const key of Object.keys(repositoryRaw)) {
      if (key !== 'owner' && key !== 'name') {
        throw configError('`github.repository` contains an unsupported option.');
      }
    }
    if (typeof repositoryRaw.owner === 'string' && typeof repositoryRaw.name === 'string') {
      owner = repositoryRaw.owner;
      name = repositoryRaw.name;
    }
  }
  if (owner === undefined || name === undefined) {
    throw configError('`github.repository` is required and must identify owner and name.');
  }
  if (
    !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) ||
    owner.length > 100 ||
    !/^[A-Za-z0-9._-]+$/.test(name) ||
    name === '.' ||
    name === '..' ||
    name.length > 100
  ) {
    throw configError('`github.repository` contains an invalid owner or repository name.');
  }

  const branch = raw.branch;
  if (
    typeof branch !== 'string' ||
    branch.length === 0 ||
    branch.length > 255 ||
    // eslint-disable-next-line no-control-regex -- intentionally rejects control characters in branch names.
    /[\u0000-\u0020\u007f~^:?*[\\]/.test(branch) ||
    branch.includes('..') ||
    branch.includes('@{') ||
    branch.includes('//') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.endsWith('.lock') ||
    branch === '@'
  ) {
    throw configError('`github.branch` must be a safe Git branch name.');
  }

  let apiBaseUrl = 'https://api.github.com';
  const apiRaw = raw.apiBaseUrl;
  if (apiRaw !== undefined) {
    if (typeof apiRaw !== 'string' || apiRaw.length === 0) {
      throw configError('`github.apiBaseUrl` must be an https origin.');
    }
    let url: URL;
    try {
      url = new URL(apiRaw);
    } catch {
      throw configError('`github.apiBaseUrl` must be a valid URL.');
    }
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
      throw configError('`github.apiBaseUrl` must not include credentials, query, or fragment.');
    }
    if (url.pathname !== '/' && url.pathname !== '') {
      throw configError('`github.apiBaseUrl` must be an origin without a path.');
    }
    const isHttps = url.protocol === 'https:';
    const isDevLoopbackHttp =
      allowInsecureHttp && url.protocol === 'http:' && isLoopbackHost(url.hostname);
    if (!isHttps && !isDevLoopbackHttp) {
      throw configError('`github.apiBaseUrl` must use https.');
    }
    apiBaseUrl = url.origin;
  }

  const fetchRaw = raw.fetch;
  if (fetchRaw !== undefined && typeof fetchRaw !== 'function') {
    throw configError('`github.fetch` must be a function when provided.');
  }
  const fetchImpl: FetchLike =
    typeof fetchRaw === 'function'
      ? (fetchRaw as FetchLike)
      : (input, init) => globalThis.fetch(input, init);

  return {
    repository: { owner, name },
    fullName: `${owner}/${name}`,
    branch,
    apiBaseUrl,
    fetchImpl,
  };
}

function validateTrustedOrigins(raw: unknown, allowInsecureHttp: boolean): ReadonlySet<string> {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw configError('`trustedOrigins` must be a non-empty array of exact origins.');
  }
  const origins = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 512) {
      throw configError('Each entry in `trustedOrigins` must be an exact origin string.');
    }
    if (entry.includes('*')) {
      throw configError('`trustedOrigins` must not contain wildcards.');
    }
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw configError('Each entry in `trustedOrigins` must be a valid origin.');
    }
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
      throw configError(
        '`trustedOrigins` entries must not include credentials, query, or fragment.',
      );
    }
    if (url.pathname !== '/' && url.pathname !== '') {
      throw configError('`trustedOrigins` entries must be origins without a path.');
    }
    if (url.hostname === '') {
      throw configError('`trustedOrigins` entries must include a host.');
    }
    const isHttps = url.protocol === 'https:';
    const isDevLoopbackHttp =
      allowInsecureHttp && url.protocol === 'http:' && isLoopbackHost(url.hostname);
    if (!isHttps && !isDevLoopbackHttp) {
      throw configError(
        '`trustedOrigins` must use https (plain http is only allowed for loopback in development).',
      );
    }
    origins.add(url.origin);
  }
  if (origins.size === 0) {
    throw configError('`trustedOrigins` must contain at least one valid origin.');
  }
  return origins;
}

function validateBasePath(raw: unknown, fallback: string): string {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string') throw configError('`basePath` must be a string when provided.');
  if (raw === '' || raw === '/') return '';
  if (!raw.startsWith('/') || raw.endsWith('/') || raw.includes('//')) {
    throw configError('`basePath` must start with "/" and must not end with "/".');
  }
  if (raw.length > 1024) throw configError('`basePath` is too long.');
  if (!/^\/[A-Za-z0-9._~/-]+$/.test(raw)) {
    throw configError('`basePath` must contain only safe unencoded URL path characters.');
  }
  const validation = validateSafeRepoPath(raw.slice(1), 1024);
  if (!validation.ok) {
    throw configError('`basePath` must be a safe URL path prefix without traversal or encoding.');
  }
  return raw;
}

interface ValidatedDevelopment {
  readonly allowInsecureHttp: boolean;
  readonly filesystemRoot?: string;
}

function validateDevelopment(raw: unknown): ValidatedDevelopment {
  if (raw === undefined) return { allowInsecureHttp: false };
  if (isProductionEnvironment()) {
    throw configError('`development` configuration is not allowed when NODE_ENV=production.');
  }
  if (!isPlainObject(raw)) throw configError('`development` must be an object when provided.');
  for (const key of Object.keys(raw)) {
    if (!['enabled', 'allowInsecureHttp', 'filesystemRoot'].includes(key)) {
      throw configError('`development` contains an unsupported option.');
    }
  }
  if (raw.enabled !== true) {
    throw configError('`development` requires enabled: true; omit it to use production mode.');
  }
  if (raw.allowInsecureHttp !== undefined && typeof raw.allowInsecureHttp !== 'boolean') {
    throw configError('`development.allowInsecureHttp` must be a boolean when provided.');
  }
  const allowInsecureHttp = raw.allowInsecureHttp === true;

  let filesystemRoot: string | undefined;
  if (raw.filesystemRoot !== undefined) {
    if (typeof raw.filesystemRoot !== 'string' || raw.filesystemRoot.length === 0) {
      throw configError('`development.filesystemRoot` must be a non-empty absolute path.');
    }
    if (!isAbsolute(raw.filesystemRoot)) {
      throw configError('`development.filesystemRoot` must be an absolute path.');
    }
    const resolved = resolvePath(raw.filesystemRoot);
    if (parsePath(resolved).root === resolved) {
      throw configError('`development.filesystemRoot` must not be a filesystem root.');
    }
    filesystemRoot = resolved;
  }

  return filesystemRoot !== undefined
    ? { allowInsecureHttp, filesystemRoot }
    : { allowInsecureHttp };
}

export function normalizeConfig(
  config: unknown,
  options: { readonly defaultBasePath: string },
): NormalizedConfig {
  if (!isPlainObject(config)) {
    throw configError('Configuration must be an object.');
  }
  for (const key of Object.keys(config)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      throw configError('Configuration contains an unsupported option.');
    }
  }

  const development = validateDevelopment(config.development);
  const allowInsecureHttp = development.allowInsecureHttp;
  const limits = normalizeLimits(config.limits);
  const authorizer = createPathAuthorizer(config.keystatic, limits.maxPathBytes);

  const auth = config.auth;
  if (!isPlainObject(auth) || typeof auth.authenticate !== 'function') {
    throw configError('`auth` is required and must provide an authenticate(request) method.');
  }

  const trustedOrigins = validateTrustedOrigins(config.trustedOrigins, allowInsecureHttp);
  const basePath = validateBasePath(config.basePath, options.defaultBasePath);

  const secret = config.revisionSigningSecret;
  if (typeof secret !== 'string' || utf8Encode(secret).byteLength < 32) {
    throw configError('`revisionSigningSecret` must be a string of at least 32 bytes.');
  }
  const revisionSigner = new RevisionSigner(utf8Encode(secret));

  const hasFilesystemRoot = development.filesystemRoot !== undefined;
  const hasGithub = config.github !== undefined;
  if (hasFilesystemRoot && hasGithub) {
    throw configError(
      'Configure either `github` or `development.filesystemRoot`, not both: storage mode must be unambiguous.',
    );
  }
  if (!hasFilesystemRoot && !hasGithub) {
    throw configError(
      '`github` configuration is required unless explicit `development.filesystemRoot` editing is configured.',
    );
  }

  if (hasFilesystemRoot) {
    return {
      backendKind: 'filesystem',
      authorizer,
      filesystemRoot: development.filesystemRoot as string,
      auth: auth as unknown as AuthProvider,
      trustedOrigins,
      limits,
      revisionSigner,
      basePath,
      allowInsecureHttp,
    };
  }

  const github = validateGithubOptions(config.github, allowInsecureHttp);
  const credentials = config.credentials;
  if (!isPlainObject(credentials) || typeof credentials.getCredential !== 'function') {
    throw configError(
      '`credentials` is required in GitHub mode and must provide a getCredential(context) method.',
    );
  }

  return {
    backendKind: 'github',
    authorizer,
    github,
    credentials: credentials as unknown as CredentialProvider,
    auth: auth as unknown as AuthProvider,
    trustedOrigins,
    limits,
    revisionSigner,
    basePath,
    allowInsecureHttp,
  };
}
