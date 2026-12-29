import { afterEach, describe, expect, it, vi } from 'vitest';
import { Buffer } from 'node:buffer';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { createRouteHandlers, type NextRouteHandlers } from '../src/next.js';
import { BridgeConfigError, createBridge } from '../src/index.js';
import { encodeBase64 } from '../src/internal/base64.js';
import { FakeGitHub } from './helpers/fake-github.js';
import {
  createTestConfig,
  defaultFiles,
  ORIGIN,
  REVISION_SECRET,
  schemaA,
  createTestAuth,
} from './helpers/fixtures.js';
import { withTempDir } from './helpers/paths.js';
import type { BridgeConfig } from '../src/types.js';

const HOST = 'editor.example';
const USERNAME = 'editor';
const PASSWORD = 'correct horse battery staple';

function authHeader(): string {
  return `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64')}`;
}

function nextRequest(
  url: string,
  options: {
    method?: string;
    authorization?: string | null;
    origin?: string | null;
    host?: string | null;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): NextRequest {
  const headers = new Headers();
  const host = options.host === undefined ? HOST : options.host;
  const origin = options.origin === undefined ? ORIGIN : options.origin;
  const authorization = options.authorization === undefined ? authHeader() : options.authorization;
  if (host !== null) headers.set('host', host);
  if (origin !== null) headers.set('origin', origin);
  if (authorization !== null) headers.set('authorization', authorization);
  for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
  return new NextRequest(url, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body !== undefined ? { body: options.body } : {}),
  });
}

async function seed(root: string): Promise<void> {
  for (const [path, content] of Object.entries(defaultFiles)) {
    const full = join(root, ...path.split('/'));
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, Buffer.from(content, 'utf8'));
  }
}

interface ApiRouteModule {
  readonly runtime: string;
  readonly GET: (request: Request) => Promise<Response>;
  readonly POST: (request: Request) => Promise<Response>;
}

interface EditorRouteModule {
  readonly runtime: string;
  readonly GET: (request: Request) => Promise<Response>;
}

async function importFixtureRoute(
  root: string,
): Promise<{ api: ApiRouteModule; editor: EditorRouteModule }> {
  vi.resetModules();
  process.env.KEYSTATIC_BRIDGE_TEST_ROOT = root;
  const api =
    (await import('./fixtures/next-app/app/api/keystatic/[...path]/route.js')) as unknown as ApiRouteModule;
  const editor =
    (await import('./fixtures/next-app/app/keystatic/route.js')) as unknown as EditorRouteModule;
  return { api, editor };
}

describe('Next.js adapter createRouteHandlers', () => {
  const originalRoot = process.env.KEYSTATIC_BRIDGE_TEST_ROOT;
  afterEach(() => {
    if (originalRoot === undefined) delete process.env.KEYSTATIC_BRIDGE_TEST_ROOT;
    else process.env.KEYSTATIC_BRIDGE_TEST_ROOT = originalRoot;
  });

  it('wires NextRequest route handlers for GET /tree, GET /blob and POST /update in explicit dev filesystem mode', async () => {
    await withTempDir(async (root) => {
      await seed(root);
      const { api } = await importFixtureRoute(root);
      expect(api.runtime).toBe('nodejs');

      // GET /tree
      const treeResponse = await api.GET(nextRequest(`${ORIGIN}/api/keystatic/tree`));
      expect(treeResponse.status).toBe(200);
      expect(treeResponse.headers.get('cache-control')).toBe('no-store');
      const entries = (await treeResponse.json()) as { path: string; sha: string }[];
      const revision = treeResponse.headers.get('x-keystatic-revision');
      expect(revision).toBeTruthy();
      const target = entries.find((entry) => entry.path === 'src/content/posts/hello/extra.mdoc');
      expect(target).toBeDefined();

      // GET /blob/{sha}/{path}
      const blobResponse = await api.GET(
        nextRequest(
          `${ORIGIN}/api/keystatic/blob/${target?.sha}/src/content/posts/hello/extra.mdoc`,
          { headers: { 'x-keystatic-revision': revision ?? '' } },
        ),
      );
      expect(blobResponse.status).toBe(200);
      expect(await blobResponse.text()).toBe('extra');

      const blobWithoutRevision = await api.GET(
        nextRequest(
          `${ORIGIN}/api/keystatic/blob/${target?.sha}/src/content/posts/hello/extra.mdoc`,
        ),
      );
      expect(blobWithoutRevision.status).toBe(428);

      // POST /update
      const newDoc = 'next adapter update';
      const updateResponse = await api.POST(
        nextRequest(`${ORIGIN}/api/keystatic/update`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-keystatic-revision': revision ?? '',
          },
          body: JSON.stringify({
            additions: [
              {
                path: 'src/content/posts/next/index.mdoc',
                contents: encodeBase64(Buffer.from(newDoc, 'utf8')),
              },
            ],
            deletions: [{ path: 'src/content/posts/hello/index.mdoc' }],
          }),
        }),
      );
      expect(updateResponse.status).toBe(200);
      const updated = (await updateResponse.json()) as { path: string }[];
      expect(updated.map((entry) => entry.path)).toContain('src/content/posts/next/index.mdoc');
      expect(updated.map((entry) => entry.path)).not.toContain(
        'src/content/posts/hello/index.mdoc',
      );
      expect(await readFile(join(root, 'src/content/posts/next/index.mdoc'), 'utf8')).toBe(newDoc);
      expect(updateResponse.headers.get('x-keystatic-revision')).not.toBe(revision);

      // Authorization failures are enforced through the adapter too.
      const unauthenticated = await api.GET(
        nextRequest(`${ORIGIN}/api/keystatic/tree`, { authorization: null }),
      );
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.headers.get('www-authenticate')).toContain('Basic realm="Keystatic"');

      const crossOrigin = await api.POST(
        nextRequest(`${ORIGIN}/api/keystatic/update`, {
          method: 'POST',
          origin: 'https://evil.example',
          headers: { 'content-type': 'application/json', 'x-keystatic-revision': revision ?? '' },
          body: JSON.stringify({ additions: [], deletions: [] }),
        }),
      );
      expect(crossOrigin.status).toBe(403);

      const insecure = await api.GET(
        nextRequest('http://editor.example/api/keystatic/tree', {
          origin: 'http://editor.example',
        }),
      );
      expect(insecure.status).toBe(403);
      expect(insecure.headers.get('x-keystatic-error')).toBe('https_required');
      expect(await insecure.text()).toBe('HTTPS is required.');
    });
  });

  it('protects editor routes with createBasicAuth and origin checks', async () => {
    await withTempDir(async (root) => {
      await seed(root);
      const { editor } = await importFixtureRoute(root);
      expect(editor.runtime).toBe('nodejs');
      const protectedEditor = editor.GET;

      const denied = await protectedEditor(
        nextRequest(`${ORIGIN}/keystatic`, { authorization: null }),
      );
      expect(denied?.status).toBe(401);
      expect(await denied?.text()).not.toContain('editor');

      const untrusted = await protectedEditor(
        nextRequest(`${ORIGIN}/keystatic`, { origin: 'https://evil.example' }),
      );
      expect(untrusted?.status).toBe(403);

      const allowed = await protectedEditor(nextRequest(`${ORIGIN}/keystatic`));
      expect(allowed?.status).toBe(200);
      expect(await allowed?.text()).toBe('<main>editor</main>');
    });
  });

  it('supports a custom basePath and rejects invalid configuration synchronously', async () => {
    const github = new FakeGitHub({ files: defaultFiles });
    const config = createTestConfig(github, { basePath: '/custom/bridge' });
    const handlers = createRouteHandlers(config);
    expect(typeof handlers.GET).toBe('function');
    expect(typeof handlers.POST).toBe('function');
    expect(typeof handlers.protectEditor).toBe('function');

    const response = await handlers.GET(nextRequest(`${ORIGIN}/custom/bridge/tree`));
    expect(response.status).toBe(200);
    const wrongPrefix = await handlers.GET(nextRequest(`${ORIGIN}/api/keystatic/tree`));
    expect(wrongPrefix.status).toBe(404);

    expect(() =>
      createRouteHandlers({
        keystatic: schemaA,
        auth: createTestAuth(),
        trustedOrigins: [ORIGIN],
        revisionSigningSecret: 'too-short',
      } as BridgeConfig),
    ).toThrow(BridgeConfigError);
  });

  it('works with a root basePath when explicitly configured', async () => {
    const github = new FakeGitHub({ files: defaultFiles });
    const handlers: NextRouteHandlers = createRouteHandlers(
      createTestConfig(github, { basePath: '' }),
    );
    const response = await handlers.GET(nextRequest(`${ORIGIN}/tree`));
    expect(response.status).toBe(200);
  });

  it('delegates to the core handler and keeps next as an optional peer', async () => {
    // Core itself does not import next: createBridge works from a plain Request.
    const github = new FakeGitHub({ files: defaultFiles });
    const bridge = createBridge(createTestConfig(github));
    const response = await bridge(
      new Request(`${ORIGIN}/tree`, {
        headers: { host: HOST, origin: ORIGIN, authorization: authHeader() },
      }),
    );
    expect(response.status).toBe(200);
    void REVISION_SECRET;
  });
});
