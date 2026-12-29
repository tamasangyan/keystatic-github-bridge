import { describe, expect, it, vi } from 'vitest';
import { createPrivateKey, createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import {
  createGitHubAppCredentialProvider,
  BridgeConfigError,
  type GitHubAppCredentialProviderOptions,
} from '../src/index.js';
import { decodeBase64Url } from '../src/internal/base64.js';
import type { CredentialContext } from '../src/types.js';

function makeKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return { privateKey, publicKey };
}

const context: CredentialContext = {
  repository: { owner: 'acme', name: 'content' },
  branch: 'main',
  operation: 'read',
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function verifyJwt(token: string, publicKeyPem: string): Record<string, unknown> {
  const parts = token.split('.');
  expect(parts).toHaveLength(3);
  const [header, payload, signature] = parts;
  expect(header).toBeDefined();
  expect(payload).toBeDefined();
  expect(signature).toBeDefined();
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${header}.${payload}`);
  verifier.end();
  expect(verifier.verify(publicKeyPem, Buffer.from(signature ?? '', 'base64url'))).toBe(true);
  const headerJson = JSON.parse(Buffer.from(decodeBase64Url(header ?? '')).toString('utf8'));
  expect(headerJson).toEqual({ alg: 'RS256', typ: 'JWT' });
  return JSON.parse(Buffer.from(decodeBase64Url(payload ?? '')).toString('utf8')) as Record<
    string,
    unknown
  >;
}

describe('createGitHubAppCredentialProvider', () => {
  it('mints a repository-scoped installation token with a valid RS256 JWT and caches it', async () => {
    const { privateKey, publicKey } = makeKeys();
    const expiresAt = '2026-12-29T12:00:00.000Z';
    const fetch = vi.fn(async (_input?: RequestInfo | URL, _init?: RequestInit) => {
      return jsonResponse(201, { token: 'ghs_installation_token', expires_at: expiresAt });
    });
    const now = new Date('2026-12-29T11:00:00.000Z').getTime();
    const provider = createGitHubAppCredentialProvider({
      appId: 12345,
      installationId: 67890,
      privateKeyPem: privateKey,
      fetch,
      now: () => now,
    });

    const credential = await provider.getCredential(context);
    expect(credential.token).toBe('ghs_installation_token');
    expect(credential.expiresAt).toEqual(new Date(expiresAt));
    expect(fetch).toHaveBeenCalledTimes(1);

    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(String(url)).toBe('https://api.github.com/app/installations/67890/access_tokens');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ repositories: ['content'] });
    const headers = new Headers(init?.headers);
    expect(headers.get('accept')).toBe('application/vnd.github+json');
    expect(headers.get('x-github-api-version')).toBe('2022-11-28');
    const authorization = headers.get('authorization') ?? '';
    expect(authorization.startsWith('Bearer ')).toBe(true);
    const claims = verifyJwt(authorization.slice('Bearer '.length), publicKey);
    expect(claims.iss).toBe('12345');
    expect(typeof claims.iat).toBe('number');
    expect(typeof claims.exp).toBe('number');
    expect((claims.exp as number) - (claims.iat as number)).toBe(330);
    expect((claims.exp as number) - Math.floor(now / 1000)).toBe(300);

    // Cached token is reused for the same repository.
    const second = await provider.getCredential({ ...context, operation: 'write' });
    expect(second.token).toBe('ghs_installation_token');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refreshes cached tokens before expiry and scopes tokens per repository', async () => {
    const { privateKey } = makeKeys();
    let clock = new Date('2026-12-29T11:00:00.000Z').getTime();
    let counter = 0;
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      counter += 1;
      const body = JSON.parse(String(init?.body)) as { repositories: string[] };
      const expiry = new Date(clock + 10 * 60 * 1000).toISOString();
      return jsonResponse(201, {
        token: `token-${body.repositories[0]}-${counter}`,
        expires_at: expiry,
      });
    });
    const provider = createGitHubAppCredentialProvider({
      appId: '12345',
      installationId: '67890',
      privateKeyPem: privateKey,
      fetch,
      now: () => clock,
      refreshMarginMs: 60_000,
    });

    expect((await provider.getCredential(context)).token).toBe('token-content-1');
    expect((await provider.getCredential(context)).token).toBe('token-content-1');

    // Advance into the refresh margin (9 minutes 30 seconds later).
    clock += 9 * 60 * 1000 + 30_000;
    expect((await provider.getCredential(context)).token).toBe('token-content-2');

    const otherRepository = await provider.getCredential({
      ...context,
      repository: { owner: 'acme', name: 'other' },
    });
    expect(otherRepository.token).toBe('token-other-3');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('shares an in-flight token exchange between concurrent calls', async () => {
    const { privateKey } = makeKeys();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const fetch = vi.fn(async () => {
      calls += 1;
      await gate;
      return jsonResponse(201, {
        token: 'shared-token',
        expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      });
    });
    const provider = createGitHubAppCredentialProvider({
      appId: 1,
      installationId: 2,
      privateKeyPem: privateKey,
      fetch,
      now: () => Date.now(),
    });

    const [a, b] = await Promise.all([
      (async () => {
        const promise = provider.getCredential(context);
        release?.();
        return promise;
      })(),
      provider.getCredential(context),
    ]);
    expect(a.token).toBe('shared-token');
    expect(b.token).toBe('shared-token');
    expect(calls).toBe(1);
  });

  it('fails safely without leaking GitHub response details or the JWT', async () => {
    const { privateKey } = makeKeys();
    const responses = [
      jsonResponse(401, { message: 'Bad credentials secret-material' }),
      jsonResponse(200, 'not-json'),
      jsonResponse(200, { token: '', expires_at: new Date(Date.now() + 60_000).toISOString() }),
      jsonResponse(200, { token: 'x', expires_at: 'not-a-date' }),
      jsonResponse(200, { token: 'x', expires_at: new Date(Date.now() - 60_000).toISOString() }),
    ];
    for (const response of responses) {
      const provider = createGitHubAppCredentialProvider({
        appId: 1,
        installationId: 2,
        privateKeyPem: privateKey,
        fetch: async () => response.clone(),
        now: () => Date.now(),
      });
      let message = '';
      try {
        await provider.getCredential(context);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toContain('secret-material');
      expect(message).not.toContain('eyJ');
    }
  });

  it('supports custom apiBaseUrl, fetch and clock options', async () => {
    const { privateKey } = makeKeys();
    const fetch = vi.fn(async (_input?: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse(201, { token: 't', expires_at: '2030-01-01T00:00:00Z' }),
    );
    const provider = createGitHubAppCredentialProvider({
      appId: 1,
      installationId: 2,
      privateKeyPem: privateKey,
      apiBaseUrl: 'https://github.example.com',
      fetch,
      now: () => Date.parse('2026-01-01T00:00:00Z'),
    });
    await provider.getCredential(context);
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      'https://github.example.com/app/installations/2/access_tokens',
    );
  });

  it.each([
    undefined,
    null,
    {},
    { appId: 1 },
    { appId: 0, installationId: 1, privateKeyPem: 'x' },
    { appId: 'abc', installationId: 1, privateKeyPem: 'x' },
    { appId: 1, installationId: -1, privateKeyPem: 'x' },
    { appId: 1, installationId: 1, privateKeyPem: '' },
    { appId: 1, installationId: 1, privateKeyPem: 'not a key' },
    { appId: 1, installationId: 1, privateKeyPem: 'x', apiBaseUrl: 'http://github.example' },
    { appId: 1, installationId: 1, privateKeyPem: 'x', apiBaseUrl: 'https://github.example/path' },
    { appId: 1, installationId: 1, privateKeyPem: 'x', fetch: 'nope' },
    { appId: 1, installationId: 1, privateKeyPem: 'x', refreshMarginMs: -1 },
    { appId: 1, installationId: 1, privateKeyPem: 'x', requestTimeoutMs: 0 },
    { appId: 1, installationId: 1, privateKeyPem: 'x', extra: true },
  ] as unknown[])('rejects invalid options %#', (options) => {
    expect(() =>
      createGitHubAppCredentialProvider(options as GitHubAppCredentialProviderOptions),
    ).toThrow(BridgeConfigError);
  });

  it('rejects non-RSA private keys', () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() =>
      createGitHubAppCredentialProvider({ appId: 1, installationId: 2, privateKeyPem: pem }),
    ).toThrow(/RSA/);
  });

  it('accepts PKCS#8 RSA private keys too', () => {
    const { privateKey } = makeKeys();
    const pkcs8Pem = createPrivateKey(privateKey).export({ type: 'pkcs8', format: 'pem' });
    expect(() =>
      createGitHubAppCredentialProvider({
        appId: 1,
        installationId: 2,
        privateKeyPem: String(pkcs8Pem),
      }),
    ).not.toThrow();
    expect(createPublicKey(createPrivateKey(pkcs8Pem)).asymmetricKeyType).toBe('rsa');
  });
});
