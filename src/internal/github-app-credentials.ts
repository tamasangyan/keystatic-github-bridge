import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { encodeBase64Url } from './base64.js';
import { BridgeConfigError } from './errors.js';
import type { Credential, CredentialContext, CredentialProvider, FetchLike } from '../types.js';

export interface GitHubAppCredentialProviderOptions {
  /** GitHub App numeric ID (or numeric string). */
  readonly appId: string | number;
  /** Installation ID for the repository owner (or numeric string). */
  readonly installationId: string | number;
  /** RSA private key PEM (PKCS#1 or PKCS#8). Never leaves the server. */
  readonly privateKeyPem: string;
  /** GitHub API origin. Defaults to https://api.github.com. */
  readonly apiBaseUrl?: string;
  /** Optional Fetch implementation for tests/proxies. */
  readonly fetch?: FetchLike;
  /** Clock injection for tests. Defaults to Date.now. */
  readonly now?: () => number;
  /** Refresh cached installation tokens this many milliseconds before expiry. */
  readonly refreshMarginMs?: number;
  /** Timeout for the installation-token exchange. Defaults to 10000ms. */
  readonly requestTimeoutMs?: number;
}

interface CachedToken {
  readonly token: string;
  readonly expiresAtMs: number;
}

const DEFAULT_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const MAX_RESPONSE_CHARS = 100_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePositiveId(value: unknown, label: string): string {
  const stringValue =
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0
      ? String(value)
      : typeof value === 'string' && /^[1-9][0-9]{0,30}$/.test(value)
        ? value
        : null;
  if (stringValue === null) {
    throw new BridgeConfigError(`\`${label}\` must be a positive integer or numeric string.`);
  }
  return stringValue;
}

function signAppJwt(appId: string, privateKey: KeyObject, nowMs: number): string {
  const nowSeconds = Math.floor(nowMs / 1000);
  const header = encodeBase64Url(
    new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })),
  );
  const payload = encodeBase64Url(
    new TextEncoder().encode(
      JSON.stringify({
        iat: nowSeconds - 30,
        exp: nowSeconds + 300,
        iss: appId,
      }),
    ),
  );
  const signingInput = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(privateKey);
  return `${signingInput}.${encodeBase64Url(new Uint8Array(signature))}`;
}

/**
 * Repository-scoped GitHub App installation-token provider. Tokens are cached
 * in memory per repository until shortly before expiry and never exposed to
 * clients or errors. This is one pluggable provider; core does not require it.
 */
export function createGitHubAppCredentialProvider(
  options: GitHubAppCredentialProviderOptions,
): CredentialProvider {
  if (!isPlainObject(options)) {
    throw new BridgeConfigError('GitHub App credential provider options must be an object.');
  }
  for (const key of Object.keys(options)) {
    if (
      ![
        'appId',
        'installationId',
        'privateKeyPem',
        'apiBaseUrl',
        'fetch',
        'now',
        'refreshMarginMs',
        'requestTimeoutMs',
      ].includes(key)
    ) {
      throw new BridgeConfigError(
        'GitHub App credential provider options contain an unsupported option.',
      );
    }
  }

  const appId = parsePositiveId(options.appId, 'appId');
  const installationId = parsePositiveId(options.installationId, 'installationId');

  if (typeof options.privateKeyPem !== 'string' || options.privateKeyPem.length === 0) {
    throw new BridgeConfigError('GitHub App credential provider requires a privateKeyPem string.');
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey({ key: options.privateKeyPem, format: 'pem' });
  } catch {
    throw new BridgeConfigError('GitHub App privateKeyPem must be a valid PEM private key.');
  }
  if (privateKey.asymmetricKeyType !== 'rsa') {
    throw new BridgeConfigError('GitHub App privateKeyPem must be an RSA private key.');
  }

  let apiBaseUrl = 'https://api.github.com';
  if (options.apiBaseUrl !== undefined) {
    if (typeof options.apiBaseUrl !== 'string' || options.apiBaseUrl.length === 0) {
      throw new BridgeConfigError('`apiBaseUrl` must be an https origin.');
    }
    let url: URL;
    try {
      url = new URL(options.apiBaseUrl);
    } catch {
      throw new BridgeConfigError('`apiBaseUrl` must be a valid URL.');
    }
    if (
      url.protocol !== 'https:' ||
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== '' ||
      (url.pathname !== '/' && url.pathname !== '')
    ) {
      throw new BridgeConfigError(
        '`apiBaseUrl` must be an https origin without path, query, or fragment.',
      );
    }
    apiBaseUrl = url.origin;
  }

  const fetchImpl: FetchLike =
    options.fetch !== undefined ? options.fetch : (input, init) => globalThis.fetch(input, init);
  if (typeof fetchImpl !== 'function') {
    throw new BridgeConfigError('`fetch` must be a function when provided.');
  }

  const now = options.now ?? (() => Date.now());
  if (typeof now !== 'function') {
    throw new BridgeConfigError('`now` must be a function when provided.');
  }
  const refreshMarginMs = options.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS;
  if (!Number.isSafeInteger(refreshMarginMs) || refreshMarginMs < 0) {
    throw new BridgeConfigError('`refreshMarginMs` must be a non-negative safe integer.');
  }
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0) {
    throw new BridgeConfigError('`requestTimeoutMs` must be a positive safe integer.');
  }

  const cache = new Map<string, CachedToken>();
  const inFlight = new Map<string, Promise<CachedToken>>();

  const mintToken = async (context: CredentialContext): Promise<CachedToken> => {
    const nowMs = now();
    const jwt = signAppJwt(appId, privateKey, nowMs);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      let response: Response;
      try {
        response = await fetchImpl(
          `${apiBaseUrl}/app/installations/${installationId}/access_tokens`,
          {
            method: 'POST',
            headers: {
              Accept: 'application/vnd.github+json',
              Authorization: `Bearer ${jwt}`,
              'Content-Type': 'application/json',
              'User-Agent': 'keystatic-github-bridge',
              'X-GitHub-Api-Version': '2022-11-28',
            },
            body: JSON.stringify({ repositories: [context.repository.name] }),
            signal: controller.signal,
          },
        );
      } catch {
        throw new Error('GitHub App installation token request failed.');
      }
      if (response.status < 200 || response.status >= 300) {
        throw new Error('GitHub App installation token request was rejected.');
      }
      let text: string;
      try {
        text = await response.text();
      } catch {
        throw new Error('GitHub App installation token response could not be read.');
      }
      if (text.length > MAX_RESPONSE_CHARS) {
        throw new Error('GitHub App installation token response was too large.');
      }
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error('GitHub App installation token response was invalid.');
      }
      if (!isPlainObject(body) || typeof body.token !== 'string' || body.token.length === 0) {
        throw new Error('GitHub App installation token response was invalid.');
      }
      const expiresAtMs =
        typeof body.expires_at === 'string' ? Date.parse(body.expires_at) : Number.NaN;
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
        throw new Error('GitHub App installation token response had an invalid expiry.');
      }
      return { token: body.token, expiresAtMs };
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    async getCredential(context: CredentialContext): Promise<Credential> {
      const cacheKey = `${context.repository.owner}/${context.repository.name}`;
      const cached = cache.get(cacheKey);
      const nowMs = now();
      if (cached !== undefined && nowMs < cached.expiresAtMs - refreshMarginMs) {
        return { token: cached.token, expiresAt: new Date(cached.expiresAtMs) };
      }
      const pending = inFlight.get(cacheKey);
      if (pending !== undefined) {
        const token = await pending;
        return { token: token.token, expiresAt: new Date(token.expiresAtMs) };
      }
      const promise = mintToken(context).finally(() => {
        inFlight.delete(cacheKey);
      });
      inFlight.set(cacheKey, promise);
      const minted = await promise;
      cache.set(cacheKey, minted);
      return { token: minted.token, expiresAt: new Date(minted.expiresAtMs) };
    },
  };
}
