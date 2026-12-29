import { Buffer } from 'node:buffer';
import { createBasicAuth } from '../../src/auth.js';
import { createFakeCredentialProvider } from '../../src/testing.js';
import type { FakeGitHub } from './fake-github.js';
import type { BridgeConfig, BridgeHandler, KeystaticConfigLike } from '../../src/types.js';

export const ORIGIN = 'https://editor.example';
export const HOST = 'editor.example';
export const USERNAME = 'editor';
export const PASSWORD = 'correct horse battery staple';
export const REVISION_SECRET = 'revision-signing-secret-at-least-32-bytes-long';

export function basicHeader(username = USERNAME, password = PASSWORD): string {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

export const schemaA: KeystaticConfigLike = {
  storage: { kind: 'local' },
  collections: {
    posts: {
      label: 'Posts',
      path: 'src/content/posts/*/',
      format: { data: 'yaml', contentField: 'content' },
      schema: {
        title: { kind: 'form' },
        slug: { kind: 'form', formKind: 'slug' },
        content: {
          kind: 'form',
          formKind: 'content',
          contentExtension: '.mdoc',
          directories: ['public/images/posts'],
        },
        cover: { kind: 'form', formKind: 'asset', directory: 'public/images/covers' },
      },
    },
  },
  singletons: {
    settings: {
      label: 'Settings',
      path: 'src/content/settings/',
      format: 'json',
      schema: {
        title: { kind: 'form' },
      },
    },
  },
};

export const schemaB: KeystaticConfigLike = {
  storage: { kind: 'local' },
  collections: {
    docs: {
      label: 'Docs',
      path: 'content/docs/**',
      format: 'json',
      schema: {
        title: { kind: 'form' },
        body: {
          kind: 'form',
          formKind: 'content',
          contentExtension: '.md',
          directories: ['public/docs-media'],
        },
        nested: {
          kind: 'object',
          fields: {
            hero: { kind: 'form', formKind: 'asset' },
            items: {
              kind: 'array',
              element: {
                kind: 'object',
                fields: {
                  image: {
                    kind: 'form',
                    formKind: 'asset',
                    directory: 'public/docs-media/nested',
                  },
                },
              },
            },
          },
        },
        choice: {
          kind: 'conditional',
          values: {
            a: { kind: 'form', formKind: 'asset', directory: 'public/conditional-media' },
            b: { kind: 'form' },
          },
        },
      },
    },
  },
  singletons: {
    home: {
      label: 'Home',
      path: 'content/home',
      format: 'yaml',
      schema: {
        hero: { kind: 'form', formKind: 'asset', directory: 'public/home-media' },
        body: { kind: 'form', formKind: 'content', contentExtension: '.mdoc' },
      },
    },
  },
};

export const defaultFiles: Record<string, string> = {
  'src/content/posts/hello/index.mdoc': '---\ntitle: Hello\n---\nBody',
  'src/content/posts/hello/extra.mdoc': 'extra',
  'src/content/posts/hello/cover.png': 'PNG',
  'public/images/posts/hello/hero.png': 'HERO',
  'public/images/covers/hello/cover.jpg': 'COVER',
  'src/content/settings/index.json': '{"title":"Settings"}',
  'src/content/settings/logo.png': 'LOGO',
  'README.md': 'This file is out of scope.',
  'secrets/private.txt': 'top secret',
};

export function createTestAuth(): ReturnType<typeof createBasicAuth> {
  return createBasicAuth({ username: USERNAME, password: PASSWORD });
}

export function createTestConfig(
  github: FakeGitHub,
  overrides: Partial<BridgeConfig> = {},
): BridgeConfig {
  return {
    keystatic: schemaA,
    github: {
      repository: `${github.owner}/${github.name}`,
      branch: github.branch,
      fetch: github.fetch,
    },
    credentials: createFakeCredentialProvider('fake-github-token'),
    auth: createTestAuth(),
    trustedOrigins: [ORIGIN],
    revisionSigningSecret: REVISION_SECRET,
    ...overrides,
  };
}

export interface RequestOptions {
  method?: string;
  authorization?: string | null;
  origin?: string | null;
  host?: string | null;
  headers?: Record<string, string>;
  body?: string;
  url?: string;
}

export function makeRequest(path: string, options: RequestOptions = {}): Request {
  const method = options.method ?? 'GET';
  const headers = new Headers();
  const host = options.host === undefined ? HOST : options.host;
  const origin = options.origin === undefined ? ORIGIN : options.origin;
  const authorization = options.authorization === undefined ? basicHeader() : options.authorization;
  if (host !== null) headers.set('host', host);
  if (origin !== null) headers.set('origin', origin);
  if (authorization !== null) headers.set('authorization', authorization);
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    headers.set(name, value);
  }
  const url = options.url ?? `${ORIGIN}${path}`;
  return new Request(url, {
    method,
    headers,
    ...(options.body !== undefined ? { body: options.body } : {}),
  });
}

export function makeUpdateRequest(
  handler: BridgeHandler,
  revision: string | null,
  body: unknown,
  options: RequestOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(options.headers ?? {}),
  };
  if (revision !== null) headers['x-keystatic-revision'] = revision;
  return handler(
    makeRequest('/update', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
      ...options,
      headers,
    }),
  );
}

export function makeTreeRequest(
  handler: BridgeHandler,
  options: RequestOptions = {},
): Promise<Response> {
  return handler(makeRequest('/tree', options));
}

export async function readTreeRevision(response: Response): Promise<string> {
  const revision = response.headers.get('x-keystatic-revision');
  if (revision === null) throw new Error('Missing revision header');
  return revision;
}

export interface TreeEntryLike {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

export interface BridgeErrorResponse {
  readonly status: number;
  readonly code: string | null;
  readonly retryable: boolean;
  readonly text: string;
}

/** Reads the plain-text editor error body plus its stable diagnostic headers. */
export async function readBridgeError(response: Response): Promise<BridgeErrorResponse> {
  return {
    status: response.status,
    code: response.headers.get('x-keystatic-error'),
    retryable: response.headers.get('x-keystatic-retryable') === 'true',
    text: await response.text(),
  };
}
