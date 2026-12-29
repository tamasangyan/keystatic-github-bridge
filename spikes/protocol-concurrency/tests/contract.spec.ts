import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createBridgeStub, MESSAGES } from '../server/bridge';
import {
  FIXTURE_SECRET,
  SPACE_IMAGE_PNG_BASE64,
  UPLOAD_PNG_BASE64,
  fixtureText,
  seedFixtureRepository,
  spaceImagePngBytes,
  uploadPngBytes,
} from '../server/fixtures';
import { TestRepository, gitBlobSha, bytesToBase64 } from '../server/repo';
import { createRevisionCodec } from '../server/revision';
import { ALLOWED_PATHS } from './helpers';

const fixturePath = path.resolve(process.cwd(), 'fixtures', 'protocol', 'observed-flow.json');

interface RecordedExchange {
  seq: number;
  method: string;
  path: string;
  requestHeaders: Record<string, string>;
  requestBodyBase64: string | null;
  status: number;
  responseHeaders: Record<string, string>;
  responseBodyBase64: string;
}

interface RecordedStep {
  name: string;
  exchanges: RecordedExchange[];
}

interface FlowFixture {
  schemaVersion: number;
  keystaticCoreVersion: string;
  description: string;
  seedCommitOid: string;
  steps: RecordedStep[];
}

function loadFixture(): FlowFixture {
  return JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as FlowFixture;
}

function makeProtocolBridge(options: { prefixes?: string[]; repo?: TestRepository } = {}) {
  const repo = options.repo ?? seedFixtureRepository();
  const bridge = createBridgeStub({
    repo,
    mode: 'protocol',
    secret: FIXTURE_SECRET,
    allowedPathPrefixes: options.prefixes,
  });
  return { repo, bridge };
}

function makeGuardedBridge(options: { prefixes?: string[]; repo?: TestRepository } = {}) {
  const repo = options.repo ?? seedFixtureRepository();
  const bridge = createBridgeStub({
    repo,
    mode: 'guarded',
    secret: FIXTURE_SECRET,
    allowedPathPrefixes: options.prefixes,
  });
  return { repo, bridge };
}

function request(
  method: string,
  urlPath: string,
  options: { headers?: Record<string, string>; body?: string | Uint8Array } = {}
): Request {
  const headers = new Headers(options.headers ?? {});
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    body = typeof options.body === 'string' ? options.body : (Buffer.from(options.body) as unknown as BodyInit);
  }
  return new Request(`http://bridge.test${urlPath}`, { method, headers, body });
}

function baseUpdatePayload(path = 'content/posts/test.json', text = '{"title":"Test"}\n') {
  return {
    additions: [{ path, contents: Buffer.from(text, 'utf8').toString('base64') }],
    deletions: [],
  };
}

async function updateRequest(
  urlPath: string,
  body: unknown,
  headers: Record<string, string> = {
    'no-cors': '1',
    'content-type': 'application/json',
  }
): Promise<Request> {
  return request('POST', urlPath, {
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function treeRequest(): Promise<Request> {
  return request('GET', '/api/keystatic/tree', { headers: { 'no-cors': '1' } });
}

async function blobRequest(
  sha: string,
  filepath: string,
  headers: Record<string, string> = { 'no-cors': '1' },
  rawPath?: string
): Promise<Request> {
  return request('GET', rawPath ?? `/api/keystatic/blob/${sha}/${filepath}`, { headers });
}

async function responseText(response: Response): Promise<string> {
  return Buffer.from(await response.arrayBuffer()).toString('utf8');
}

test.describe('dependency pin and captured protocol fixture', () => {
  test('support is pinned to exactly @keystatic/core@0.6.10 without patches/overrides', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      overrides?: Record<string, string>;
      pnpm?: unknown;
    };
    expect(pkg.dependencies?.['@keystatic/core']).toBe('0.6.10');
    expect(pkg.overrides).toBeUndefined();
    expect(pkg.pnpm).toBeUndefined();
    const installed = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'node_modules', '@keystatic', 'core', 'package.json'), 'utf8')
    ) as { name: string; version: string };
    expect(installed.name).toBe('@keystatic/core');
    expect(installed.version).toBe('0.6.10');
    const lock = fs.readFileSync(path.resolve(process.cwd(), 'package-lock.json'), 'utf8');
    expect(lock).toContain('node_modules/@keystatic/core');
    expect(lock).toContain('"version": "0.6.10"');
    expect(fs.existsSync(path.resolve(process.cwd(), 'patches'))).toBe(false);
    const fixture = loadFixture();
    expect(fixture.keystaticCoreVersion).toBe('0.6.10');
  });

  test('captured flow fixture covers all required Stage 1 operations', () => {
    const fixture = loadFixture();
    const names = fixture.steps.map((step) => step.name);
    expect(names).toEqual([
      'load-entry-and-media',
      'edit-entry',
      'rename-entry',
      'upload-image',
      'load-singleton',
      'update-singleton',
      'load-create-form',
      'create-entry',
      'load-renamed-entry-and-media',
      'delete-entry',
    ]);

    const all = fixture.steps.flatMap((step) => step.exchanges);
    // Tree requests have shape {path, mode, type, sha}, including parent-before-child entries.
    const firstTree = all.find((exchange) => exchange.path === '/api/keystatic/tree');
    expect(firstTree).toBeDefined();
    const treeEntries = JSON.parse(Buffer.from(firstTree!.responseBodyBase64, 'base64').toString('utf8')) as Array<{
      path: string;
      mode: string;
      type: string;
      sha: string;
    }>;
    expect(treeEntries.length).toBeGreaterThan(10);
    for (const entry of treeEntries) {
      expect(Object.keys(entry).sort()).toEqual(['mode', 'path', 'sha', 'type']);
      expect(['040000', '100644']).toContain(entry.mode);
      expect(['blob', 'tree']).toContain(entry.type);
      expect(entry.sha).toMatch(/^[0-9a-f]{40}$/);
    }
    const indexByPath = new Map(treeEntries.map((entry, index) => [entry.path, index]));
    expect(treeEntries.some((entry) => entry.mode === '040000' && entry.type === 'tree')).toBe(true);
    for (const entry of treeEntries) {
      const slash = entry.path.lastIndexOf('/');
      if (slash === -1) continue;
      const parent = entry.path.slice(0, slash);
      expect(indexByPath.has(parent)).toBe(true);
      expect(indexByPath.get(parent)!).toBeLessThan(indexByPath.get(entry.path)!);
    }

    // Blob requests include entry JSON and media, with space percent-encoded on the wire.
    const blobPaths = all
      .filter((exchange) => exchange.method === 'GET' && exchange.path.startsWith('/api/keystatic/blob/'))
      .map((exchange) => exchange.path);
    expect(blobPaths.some((p) => p.endsWith('/content/posts/hello-world.json'))).toBe(true);
    expect(blobPaths.some((p) => p.endsWith('/public/images/posts/hello-world/cover.png'))).toBe(true);
    expect(blobPaths.some((p) => p.endsWith('/public/images/posts/hello-world/space%20name.png'))).toBe(true);

    // All update steps requested no-cors + application/json and returned 200 JSON tree.
    const updateSteps = fixture.steps.filter((step) =>
      step.exchanges.some((exchange) => exchange.path === '/api/keystatic/update')
    );
    for (const step of updateSteps) {
      const exchange = step.exchanges.find((e) => e.path === '/api/keystatic/update')!;
      expect(exchange.requestHeaders['no-cors']).toBe('1');
      expect(exchange.requestHeaders['content-type']).toBe('application/json');
      expect(exchange.status).toBe(200);
      expect(exchange.responseHeaders['content-type']).toBe('application/json');
      const body = JSON.parse(Buffer.from(exchange.requestBodyBase64!, 'base64').toString('utf8')) as {
        additions: Array<{ path: string; contents: string }>;
        deletions: Array<{ path: string }>;
      };
      expect(Object.keys(body).sort()).toEqual(['additions', 'deletions']);
      for (const addition of body.additions) {
        expect(Object.keys(addition).sort()).toEqual(['contents', 'path']);
        expect(addition.contents).toMatch(/^[A-Za-z0-9+/]*={0,2}$/);
      }
      for (const deletion of body.deletions) {
        expect(Object.keys(deletion)).toEqual(['path']);
      }
    }

    // Rename = addition + deletion in the same update.
    const rename = fixture.steps.find((step) => step.name === 'rename-entry')!.exchanges[0];
    const renameBody = JSON.parse(Buffer.from(rename.requestBodyBase64!, 'base64').toString('utf8')) as {
      additions: Array<{ path: string }>;
      deletions: Array<{ path: string }>;
    };
    expect(renameBody.additions.map((a) => a.path).sort()).toEqual([
      'content/posts/renamed-post.json',
      'public/images/posts/renamed-post/cover.png',
    ]);
    expect(renameBody.deletions.map((d) => d.path).sort()).toEqual([
      'content/posts/hello-world.json',
      'public/images/posts/hello-world/cover.png',
    ]);

    // Image upload is binary base64 data in additions, matching uploaded PNG bytes.
    const upload = fixture.steps.find((step) => step.name === 'upload-image')!.exchanges[0];
    const uploadBody = JSON.parse(Buffer.from(upload.requestBodyBase64!, 'base64').toString('utf8')) as {
      additions: Array<{ path: string; contents: string }>;
      deletions: Array<{ path: string }>;
    };
    expect(uploadBody.additions.map((a) => a.path)).toEqual(['public/images/posts/renamed-post/cover.png']);
    expect(uploadBody.additions[0].contents).toBe(UPLOAD_PNG_BASE64);
    expect(uploadBody.deletions).toEqual([]);

    // Singleton update and delete payloads.
    const singleton = fixture.steps.find((step) => step.name === 'update-singleton')!.exchanges[0];
    const singletonBody = JSON.parse(
      Buffer.from(singleton.requestBodyBase64!, 'base64').toString('utf8')
    ) as { additions: Array<{ path: string }>; deletions: unknown[] };
    expect(singletonBody.additions.map((a) => a.path)).toEqual(['content/settings.json']);
    expect(singletonBody.deletions).toEqual([]);
    const del = fixture.steps.find((step) => step.name === 'delete-entry')!.exchanges[0];
    const delBody = JSON.parse(Buffer.from(del.requestBodyBase64!, 'base64').toString('utf8')) as {
      additions: unknown[];
      deletions: Array<{ path: string }>;
    };
    expect(delBody.additions).toEqual([]);
    expect(delBody.deletions.map((d) => d.path).sort()).toEqual([
      'content/posts/renamed-post.json',
      'public/images/posts/renamed-post/cover.png',
    ]);
  });

  test('bridge stub replays every captured browser exchange byte-for-byte', async () => {
    const fixture = loadFixture();
    const { repo, bridge } = makeProtocolBridge({ prefixes: ALLOWED_PATHS });
    expect(repo.headOid()).toBe(fixture.seedCommitOid);

    for (const step of fixture.steps) {
      for (const exchange of step.exchanges) {
        const body = exchange.requestBodyBase64
          ? Buffer.from(exchange.requestBodyBase64, 'base64')
          : undefined;
        const req = request(exchange.method, exchange.path, {
          headers: exchange.requestHeaders,
          body: body ? new Uint8Array(body) : undefined,
        });
        const response = await bridge.handler(req);
        expect(response.status, `${step.name} ${exchange.method} ${exchange.path} status`).toBe(
          exchange.status
        );
        const responseBody = Buffer.from(await response.arrayBuffer());
        expect(
          responseBody.toString('base64'),
          `${step.name} ${exchange.method} ${exchange.path} response body`
        ).toBe(exchange.responseBodyBase64);
        for (const [name, value] of Object.entries(exchange.responseHeaders)) {
          expect(response.headers.get(name), `${step.name} response header ${name}`).toBe(value);
        }
        // Spot-check blob SHA contract on every captured blob response.
        if (exchange.path.startsWith('/api/keystatic/blob/')) {
          const oid = exchange.path.split('/')[4];
          expect(oid).toBe(gitBlobSha(new Uint8Array(responseBody)));
        }
      }
    }

    const finalFiles = Object.keys(repo.listFiles()).sort();
    expect(finalFiles).toEqual([
      'README.md',
      'content/posts/brand-new-post.json',
      'content/posts/second-post.json',
      'content/settings.json',
      'docs/unrelated.txt',
      'public/images/posts/hello-world/space name.png',
      'public/images/posts/second-post/cover.png',
    ]);
  });
});

test.describe('protocol mode contract (Keystatic 0.6.10 local API compatibility)', () => {
  test('GET /tree returns full tree entries in parent-before-child order', async () => {
    const { repo, bridge } = makeProtocolBridge({ prefixes: ALLOWED_PATHS });
    const missingHeader = await bridge.handler(
      await request('GET', '/api/keystatic/tree')
    );
    expect(missingHeader.status).toBe(400);
    expect(await responseText(missingHeader)).toBe('Bad Request');

    const response = await bridge.handler(await treeRequest());
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-keystatic-revision')).toBeNull();
    const entries = (await response.json()) as Array<{
      path: string;
      mode: string;
      type: string;
      sha: string;
    }>;
    expect(entries.length).toBe(repo.head().entries.length);
    // Includes directory entries (with tree mode) and file entries.
    expect(entries.find((e) => e.path === 'content')).toEqual(
      expect.objectContaining({ mode: '040000', type: 'tree' })
    );
    const hello = entries.find((e) => e.path === 'content/posts/hello-world.json')!;
    expect(hello).toEqual({
      path: 'content/posts/hello-world.json',
      mode: '100644',
      type: 'blob',
      sha: gitBlobSha(repo.head().files.get('content/posts/hello-world.json')!),
    });
    const idx = new Map(entries.map((entry, i) => [entry.path, i]));
    for (const entry of entries) {
      const slash = entry.path.lastIndexOf('/');
      if (slash > 0) expect(idx.get(entry.path.slice(0, slash))!).toBeLessThan(idx.get(entry.path)!);
    }
  });

  test('tree entries and Git tree oids use UTF-8 byte ordering for sibling names', () => {
    const repo = new TestRepository();
    const e000Bytes = new Uint8Array([1, 2, 3]);
    const emojiBytes = new Uint8Array([4, 5, 6]);
    repo.seedInitial(
      new Map([
        ['\uE000.png', e000Bytes],
        ['😀.png', emojiBytes],
      ])
    );
    const entries = repo.head().entries;
    const e000Index = entries.findIndex((entry) => entry.path === '\uE000.png');
    const emojiIndex = entries.findIndex((entry) => entry.path === '😀.png');
    expect(e000Index).toBeGreaterThanOrEqual(0);
    expect(emojiIndex).toBeGreaterThanOrEqual(0);
    // Git compares tree names as UTF-8 bytes: U+E000 (EE 80 80) sorts before
    // U+1F600 (F0 9F 98 80), unlike JavaScript UTF-16 order.
    expect(e000Index).toBeLessThan(emojiIndex);

    const body = Buffer.concat([
      Buffer.from(`100644 \uE000.png\0`, 'utf8'),
      Buffer.from(gitBlobSha(e000Bytes), 'hex'),
      Buffer.from('100644 😀.png\0', 'utf8'),
      Buffer.from(gitBlobSha(emojiBytes), 'hex'),
    ]);
    const expectedTreeOid = createHash('sha1')
      .update(Buffer.concat([Buffer.from(`tree ${body.byteLength}\0`, 'utf8'), body]))
      .digest('hex');
    expect(repo.head().treeOid).toBe(expectedTreeOid);
  });

  test('GET /blob/{sha}/{path} verifies path + Git blob sha and decodes URL-encoded paths', async () => {
    const { repo, bridge } = makeProtocolBridge({ prefixes: ALLOWED_PATHS });
    const tree = (await (await bridge.handler(await treeRequest())).json()) as Array<{
      path: string;
      sha: string;
    }>;
    const shaFor = (p: string) => tree.find((e) => e.path === p)!.sha;
    const helloPath = 'content/posts/hello-world.json';
    const helloBytes = repo.head().files.get(helloPath)!;
    const helloSha = shaFor(helloPath);
    expect(helloSha).toBe(gitBlobSha(helloBytes));

    const ok = await bridge.handler(
      await blobRequest(helloSha, helloPath, { 'no-cors': '1' })
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('application/octet-stream');
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await ok.arrayBuffer()).toString('base64')).toBe(bytesToBase64(helloBytes));

    // Space in media path is percent-encoded on the wire by the unmodified UI.
    const spacePath = 'public/images/posts/hello-world/space name.png';
    const spaceSha = shaFor(spacePath);
    const space = await bridge.handler(
      await blobRequest(spaceSha, '', { 'no-cors': '1' }, `/api/keystatic/blob/${spaceSha}/public/images/posts/hello-world/space%20name.png`)
    );
    expect(space.status).toBe(200);
    expect(bytesToBase64(new Uint8Array(await space.arrayBuffer()))).toBe(SPACE_IMAGE_PNG_BASE64);

    // Non-ASCII path percent-encoding (UTF-8) is decoded correctly.
    const unicodeRepo = new TestRepository();
    unicodeRepo.seedInitial(
      new Map([
        ['public/images/posts/café image.png', spaceImagePngBytes()],
      ])
    );
    const unicodeBridge = createBridgeStub({
      repo: unicodeRepo,
      mode: 'protocol',
      secret: FIXTURE_SECRET,
      allowedPathPrefixes: ['public/images/posts/'],
    });
    const unicodeSha = gitBlobSha(spaceImagePngBytes());
    const unicode = await unicodeBridge.handler(
      await blobRequest(
        unicodeSha,
        '',
        { 'no-cors': '1' },
        `/api/keystatic/blob/${unicodeSha}/public/images/posts/caf%C3%A9%20image.png`
      )
    );
    expect(unicode.status).toBe(200);
    expect(bytesToBase64(new Uint8Array(await unicode.arrayBuffer()))).toBe(SPACE_IMAGE_PNG_BASE64);

    // Wrong sha / missing file / invalid paths.
    expect((await bridge.handler(await blobRequest('0'.repeat(40), helloPath))).status).toBe(404);
    expect((await bridge.handler(await blobRequest(helloSha, 'content/posts/missing.json'))).status).toBe(404);
    expect((await bridge.handler(await blobRequest(helloSha, helloPath, {}))).status).toBe(400);
    expect(
      (
        await bridge.handler(
          await blobRequest(
            helloSha,
            '',
            { 'no-cors': '1' },
            `/api/keystatic/blob/${helloSha}/content/posts/%2e%2e/%2e%2e/README.md`
          )
        )
      ).status
    ).toBe(400);
    expect(
      (
        await bridge.handler(
          await blobRequest(helloSha, '', { 'no-cors': '1' }, `/api/keystatic/blob/${helloSha}/docs/unrelated.txt`)
        )
      ).status
    ).toBe(400);
    expect(
      (
        await bridge.handler(
          await blobRequest(helloSha, 'content/posts/hello-world.json', { 'no-cors': '1' }, `/api/keystatic/blob/${helloSha}/content/posts/hello-world.json?x=1`)
        )
      ).status
    ).toBe(200);

    // Documented unmodified-protocol edge: raw # and ? in a file path are
    // interpreted by URL parsing (fragment/query), so the path is truncated.
    const hashRequest = new Request(
      `http://bridge.test/api/keystatic/blob/${helloSha}/content/posts/hello-world.json#fragment`,
      { headers: { 'no-cors': '1' } }
    );
    expect((await hashRequest).url.endsWith('#fragment')).toBe(true);
    expect(new URL(hashRequest.url).pathname).toBe(
      `/api/keystatic/blob/${helloSha}/content/posts/hello-world.json`
    );
    const queryRequest = new Request(
      `http://bridge.test/api/keystatic/blob/${helloSha}/content/posts/hello%3Fname.json`,
      { headers: { 'no-cors': '1' } }
    );
    expect(decodeURIComponent(new URL(queryRequest.url).pathname)).toContain('hello?name.json');
    // Invalid percent escape is rejected rather than crashing.
    const badEscape = await bridge.handler(
      request('GET', `/api/keystatic/blob/${helloSha}/content/posts/%E0%A4%A`, {
        headers: { 'no-cors': '1' },
      })
    );
    expect(badEscape.status).toBe(400);
    expect(await responseText(badEscape)).toBe('Bad Request');
  });

  test('POST /update validates payloads, applies atomic additions/deletions, returns new tree', async () => {
    const { repo, bridge } = makeProtocolBridge({ prefixes: ALLOWED_PATHS });
    const headBefore = repo.headOid();
    const treeBefore = (await (await bridge.handler(await treeRequest())).json()) as Array<{
      path: string;
      sha: string;
    }>;
    const oldHelloSha = treeBefore.find((e) => e.path === 'content/posts/hello-world.json')!.sha;

    // Header requirements mirror the local API.
    const noCorsMissing = await bridge.handler(
      await updateRequest('/api/keystatic/update', baseUpdatePayload(), { 'content-type': 'application/json' })
    );
    expect(noCorsMissing.status).toBe(400);
    expect(await responseText(noCorsMissing)).toBe('Bad Request');
    const contentTypeWrong = await bridge.handler(
      await updateRequest('/api/keystatic/update', baseUpdatePayload(), {
        'no-cors': '1',
        'content-type': 'text/plain',
      })
    );
    expect(contentTypeWrong.status).toBe(400);
    expect(await responseText(contentTypeWrong)).toBe('Bad Request');

    // Malformed bodies and paths return 400 Bad data without partial writes.
    const badBodies: Array<{ label: string; body: unknown }> = [
      { label: 'invalid json', body: '{not json' },
      { label: 'unknown top-level key', body: { ...baseUpdatePayload(), extra: true } },
      { label: 'addition extra key', body: { additions: [{ path: 'content/posts/x.json', contents: 'e30=', extra: 1 }], deletions: [] } },
      { label: 'path traversal', body: baseUpdatePayload('content/posts/../settings.json') },
      { label: 'absolute path', body: baseUpdatePayload('/etc/passwd') },
      { label: 'backslash path', body: baseUpdatePayload('content\\posts\\x.json') },
      { label: 'empty segment', body: baseUpdatePayload('content//x.json') },
      { label: 'out of scope path', body: baseUpdatePayload('src/index.ts') },
      { label: 'invalid base64', body: { additions: [{ path: 'content/posts/x.json', contents: '!!!!' }], deletions: [] } },
      { label: 'duplicate addition', body: { additions: [baseUpdatePayload().additions[0], baseUpdatePayload().additions[0]], deletions: [] } },
      { label: 'overlapping add/delete', body: { additions: baseUpdatePayload().additions, deletions: [{ path: 'content/posts/test.json' }] } },
      { label: 'duplicate deletion', body: { additions: [], deletions: [{ path: 'content/posts/hello-world.json' }, { path: 'content/posts/hello-world.json' }] } },
      { label: 'empty update', body: { additions: [], deletions: [] } },
      { label: 'deletion object extra key', body: { additions: [], deletions: [{ path: 'content/posts/hello-world.json', extra: 1 }] } },
    ];
    for (const testCase of badBodies) {
      const response = await bridge.handler(
        await updateRequest('/api/keystatic/update', testCase.body)
      );
      expect(response.status, testCase.label).toBe(400);
      expect(await responseText(response), testCase.label).toBe('Bad data');
    }

    // Missing deletion and atomicity: valid addition + missing deletion must write nothing.
    const missingDeletion = await bridge.handler(
      await updateRequest('/api/keystatic/update', {
        additions: baseUpdatePayload('content/posts/atomic.json').additions,
        deletions: [{ path: 'content/posts/does-not-exist.json' }],
      })
    );
    expect(missingDeletion.status).toBe(400);
    expect(await responseText(missingDeletion)).toContain('Cannot delete missing path');
    expect(repo.headOid()).toBe(headBefore);
    expect(repo.head().files.has('content/posts/atomic.json')).toBe(false);

    // Valid multi-file atomic update (rename-style addition + deletion in one commit).
    const editBody = {
      additions: [
        {
          path: 'content/posts/hello-world.json',
          contents: Buffer.from('{"title":"Hello World","summary":"Changed"}\n').toString('base64'),
        },
        {
          path: 'public/images/posts/hello-world/new image.png',
          contents: UPLOAD_PNG_BASE64,
        },
      ],
      deletions: [{ path: 'public/images/posts/hello-world/space name.png' }],
    };
    const update = await bridge.handler(await updateRequest('/api/keystatic/update', editBody));
    expect(update.status).toBe(200);
    expect(update.headers.get('content-type')).toBe('application/json');
    expect(update.headers.get('x-keystatic-revision')).toBeNull();
    const newTree = (await update.json()) as Array<{ path: string; sha: string; type: string }>;
    const paths = newTree.map((e) => e.path);
    expect(paths).toContain('content/posts/hello-world.json');
    expect(paths).toContain('public/images/posts/hello-world/new image.png');
    expect(paths).not.toContain('public/images/posts/hello-world/space name.png');
    expect(repo.head().parent).toBe(headBefore);
    expect(repo.head().files.get('content/posts/hello-world.json')!.length).toBeGreaterThan(0);
    expect(bytesToBase64(repo.head().files.get('public/images/posts/hello-world/new image.png')!)).toBe(
      UPLOAD_PNG_BASE64
    );

    // New blob fetch works for the new path; deleted blob is 404 in the new snapshot.
    const newImageSha = gitBlobSha(uploadPngBytes());
    const newBlob = await bridge.handler(
      await blobRequest(newImageSha, '', { 'no-cors': '1' }, `/api/keystatic/blob/${newImageSha}/public/images/posts/hello-world/new%20image.png`)
    );
    expect(newBlob.status).toBe(200);
    const deletedBlob = await bridge.handler(
      await blobRequest(oldHelloSha, 'public/images/posts/hello-world/space name.png')
    );
    expect(deletedBlob.status).toBe(404);

    // URL-safe base64 (accepted by local API) is also accepted by the stub.
    const urlSafe = Buffer.from('{"title":"URL safe"}\n').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const urlSafeResponse = await bridge.handler(
      await updateRequest('/api/keystatic/update', {
        additions: [{ path: 'content/posts/url-safe.json', contents: urlSafe }],
        deletions: [],
      })
    );
    expect(urlSafeResponse.status).toBe(200);
    expect(Buffer.from(repo.head().files.get('content/posts/url-safe.json')!).toString('utf8')).toBe(
      '{"title":"URL safe"}\n'
    );

    // Unknown routes/methods -> 404 Not Found.
    const unknown = await bridge.handler(request('GET', '/api/keystatic/nope', { headers: { 'no-cors': '1' } }));
    expect(unknown.status).toBe(404);
    expect(await responseText(unknown)).toBe('Not Found');
    const wrongMethod = await bridge.handler(request('PUT', '/api/keystatic/tree', { headers: { 'no-cors': '1' } }));
    expect(wrongMethod.status).toBe(404);
  });

  test('payload limits fail closed', async () => {
    const repo = seedFixtureRepository();
    const bridge = createBridgeStub({
      repo,
      mode: 'protocol',
      secret: FIXTURE_SECRET,
      allowedPathPrefixes: ALLOWED_PATHS,
      maxBodyBytes: 512,
    });
    const big = await bridge.handler(
      await updateRequest('/api/keystatic/update', baseUpdatePayload('content/posts/big.json', 'x'.repeat(2000)))
    );
    expect(big.status).toBe(413);
    expect(await responseText(big)).toBe('Payload too large');
    expect(repo.head().parent).toBeNull();
  });
});

test.describe('guarded mode server-side revision contract', () => {
  test('GET /tree mints a signed opaque revision token with no secret leakage', async () => {
    const { repo, bridge } = makeGuardedBridge({ prefixes: ALLOWED_PATHS });
    const response = await bridge.handler(await treeRequest());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const token = response.headers.get('x-keystatic-revision');
    expect(token).toBeTruthy();
    expect(token).not.toContain(FIXTURE_SECRET);
    const [encoded, signature] = token!.split('.');
    expect(signature).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const payload = JSON.parse(Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as Record<string, unknown>;
    expect(payload).toEqual({
      v: 1,
      branch: 'main',
      headOid: repo.headOid(),
      treeOid: repo.head().treeOid,
      generation: repo.headGeneration(),
    });
    expect(JSON.stringify(payload)).not.toContain(FIXTURE_SECRET);
    // Same token can be verified by the server codec (stateless HMAC).
    const verified = createRevisionCodec(FIXTURE_SECRET).verify(token!);
    expect(verified.ok).toBe(true);
  });

  test('missing, malformed, tampered and wrong-branch revisions are rejected for update and blob', async () => {
    const { repo, bridge } = makeGuardedBridge({ prefixes: ALLOWED_PATHS });
    const headBefore = repo.headOid();
    const tree = (await (await bridge.handler(await treeRequest())).json()) as Array<{
      path: string;
      sha: string;
    }>;
    const hello = tree.find((e) => e.path === 'content/posts/hello-world.json')!;
    const freshToken = (await bridge.handler(await treeRequest())).headers.get('x-keystatic-revision')!;

    // Update: missing revision -> 428 with actionable message.
    const missing = await bridge.handler(
      await updateRequest('/api/keystatic/update', baseUpdatePayload())
    );
    expect(missing.status).toBe(428);
    const missingMessage = await responseText(missing);
    expect(missingMessage).toBe(MESSAGES.missingRevisionUpdate);
    expect(missingMessage).toContain('Copy your changes');
    expect(missingMessage).toContain('discard the draft');
    expect(missingMessage).toContain('reload the page');
    expect(missingMessage).toContain('still in the editor');
    expect(await responseText(await bridge.handler(await updateRequest('/api/keystatic/update', baseUpdatePayload())))).toContain('still in the editor');

    // Update: malformed token -> 400; tampered/invalid signature -> 403; wrong branch -> 403.
    const malformed = await bridge.handler(
      await updateRequest('/api/keystatic/update', baseUpdatePayload(), {
        'no-cors': '1',
        'content-type': 'application/json',
        'x-keystatic-revision': 'not-a-token',
      })
    );
    expect(malformed.status).toBe(400);
    const malformedMessage = await responseText(malformed);
    expect(malformedMessage).toBe(MESSAGES.malformedRevisionUpdate);
    expect(malformedMessage).toContain('Copy your changes');
    expect(malformedMessage).toContain('discard the draft');
    expect(malformedMessage).toContain('reload the page');

    const tamperedToken = freshToken.slice(0, -2) + (freshToken.endsWith('a') ? 'bb' : 'aa');
    const tampered = await bridge.handler(
      await updateRequest('/api/keystatic/update', baseUpdatePayload(), {
        'no-cors': '1',
        'content-type': 'application/json',
        'x-keystatic-revision': tamperedToken,
      })
    );
    expect(tampered.status).toBe(403);
    const tamperedMessage = await responseText(tampered);
    expect(tamperedMessage).toBe(MESSAGES.invalidRevisionUpdate);
    expect(tamperedMessage).toContain('Copy your changes');
    expect(tamperedMessage).toContain('discard the draft');
    expect(tamperedMessage).toContain('reload the page');

    const wrongBranchToken = createRevisionCodec(FIXTURE_SECRET).sign({
      branch: 'other',
      headOid: repo.headOid(),
      treeOid: repo.head().treeOid,
      generation: repo.headGeneration(),
    });
    const wrongBranch = await bridge.handler(
      await updateRequest('/api/keystatic/update', baseUpdatePayload(), {
        'no-cors': '1',
        'content-type': 'application/json',
        'x-keystatic-revision': wrongBranchToken,
      })
    );
    expect(wrongBranch.status).toBe(403);
    expect(await responseText(wrongBranch)).toBe(MESSAGES.invalidRevisionUpdate);

    // Blob: missing/malformed/invalid revisions rejected; valid token accepted.
    expect((await bridge.handler(await blobRequest(hello.sha, hello.path, { 'no-cors': '1' }))).status).toBe(428);
    expect(
      (
        await bridge.handler(
          await blobRequest(hello.sha, hello.path, {
            'no-cors': '1',
            'x-keystatic-revision': 'not-a-token',
          })
        )
      ).status
    ).toBe(400);
    expect(
      (
        await bridge.handler(
          await blobRequest(hello.sha, hello.path, {
            'no-cors': '1',
            'x-keystatic-revision': tamperedToken,
          })
        )
      ).status
    ).toBe(403);
    expect(
      (
        await bridge.handler(
          await blobRequest(hello.sha, hello.path, {
            'no-cors': '1',
            'x-keystatic-revision': freshToken,
          })
        )
      ).status
    ).toBe(200);

    expect(repo.headOid()).toBe(headBefore);
  });

  test('stale revision is rejected on save and delete after any intervening push, including unrelated files', async () => {
    const { repo, bridge } = makeGuardedBridge({ prefixes: ALLOWED_PATHS });
    const initialTree = await bridge.handler(await treeRequest());
    expect(initialTree.status).toBe(200);
    const tokenR0 = initialTree.headers.get('x-keystatic-revision')!;
    const headR0 = repo.headOid();
    const generationR0 = repo.headGeneration();

    // Intervening push to an unrelated file.
    const headR1 = repo.externalPush(
      new Map([['docs/unrelated.txt', fixtureText('unrelated external change\n')]]),
      'Unrelated push'
    ).oid;
    expect(headR1).not.toBe(headR0);
    expect(repo.headGeneration()).toBeGreaterThan(generationR0);

    // Save using R0 token -> 409, no commit, actionable message, work is not saved.
    const save = await bridge.handler(
      await updateRequest(
        '/api/keystatic/update',
        baseUpdatePayload('content/posts/hello-world.json', '{"title":"Stale save"}\n'),
        {
          'no-cors': '1',
          'content-type': 'application/json',
          'x-keystatic-revision': tokenR0,
        }
      )
    );
    expect(save.status).toBe(409);
    const saveMessage = await responseText(save);
    expect(saveMessage).toBe(MESSAGES.staleRevision('main', headR0, headR1));
    expect(saveMessage).toContain('changed since this page loaded its revision');
    expect(saveMessage).toContain('NOT saved');
    expect(saveMessage).toContain('still in the editor');
    expect(saveMessage).toContain('reload the page');
    expect(repo.headOid()).toBe(headR1);

    // Delete using R0 token -> 409, entry remains.
    const deletion = await bridge.handler(
      await updateRequest(
        '/api/keystatic/update',
        { additions: [], deletions: [{ path: 'content/posts/hello-world.json' }] },
        {
          'no-cors': '1',
          'content-type': 'application/json',
          'x-keystatic-revision': tokenR0,
        }
      )
    );
    expect(deletion.status).toBe(409);
    expect(repo.headOid()).toBe(headR1);
    expect(repo.head().files.has('content/posts/hello-world.json')).toBe(true);

    // Replaying a valid token twice: first succeeds atomically, second is stale.
    const tokenR1Response = await treeRequest();
    const tokenR1 = (await bridge.handler(tokenR1Response)).headers.get('x-keystatic-revision')!;
    expect(tokenR1).not.toBe(tokenR0);
    const validBody = {
      additions: [{ path: 'content/posts/hello-world.json', contents: Buffer.from('{"title":"Fresh"}\n').toString('base64') }],
      deletions: [],
    };
    const first = await bridge.handler(
      await updateRequest('/api/keystatic/update', validBody, {
        'no-cors': '1',
        'content-type': 'application/json',
        'x-keystatic-revision': tokenR1,
      })
    );
    expect(first.status).toBe(200);
    const newToken = first.headers.get('x-keystatic-revision');
    expect(newToken).toBeTruthy();
    expect(newToken).not.toBe(tokenR1);
    expect(repo.head().parent).toBe(headR1);
    expect(repo.headGeneration()).toBe(generationR0 + 2);
    expect(Buffer.from(repo.head().files.get('content/posts/hello-world.json')!).toString('utf8')).toContain('Fresh');
    const replay = await bridge.handler(
      await updateRequest('/api/keystatic/update', validBody, {
        'no-cors': '1',
        'content-type': 'application/json',
        'x-keystatic-revision': tokenR1,
      })
    );
    expect(replay.status).toBe(409);
    expect(repo.head().parent).toBe(headR1);
  });

  test('blob snapshots are revision-pinned: path + sha must belong to the token snapshot', async () => {
    const { repo, bridge } = makeGuardedBridge({ prefixes: ALLOWED_PATHS });
    const treeR0Res = await bridge.handler(await treeRequest());
    const tokenR0 = treeR0Res.headers.get('x-keystatic-revision')!;
    const treeR0 = (await (await bridge.handler(await treeRequest())).json()) as Array<{
      path: string;
      sha: string;
    }>;
    const oldEntry = treeR0.find((e) => e.path === 'content/posts/hello-world.json')!;
    const oldContents = repo.head().files.get(oldEntry.path)!;

    // Branch advances with changed entry content.
    const newContents = new TextEncoder().encode('{"title":"Remotely Updated"}\n');
    const r1 = repo.externalPush(new Map([[oldEntry.path, newContents]]), 'Remote content change');
    const treeR1Res = await bridge.handler(await treeRequest());
    const tokenR1 = treeR1Res.headers.get('x-keystatic-revision')!;
    const treeR1 = (await treeR1Res.json()) as Array<{ path: string; sha: string }>;
    const newEntry = treeR1.find((e) => e.path === oldEntry.path)!;
    expect(newEntry.sha).not.toBe(oldEntry.sha);

    // Old revision token reads the old snapshot; new revision token reads the new snapshot.
    const oldWithR0 = await bridge.handler(
      await blobRequest(oldEntry.sha, oldEntry.path, {
        'no-cors': '1',
        'x-keystatic-revision': tokenR0,
      })
    );
    expect(oldWithR0.status).toBe(200);
    expect(Buffer.from(await oldWithR0.arrayBuffer()).toString('base64')).toBe(bytesToBase64(oldContents));

    const newWithR1 = await bridge.handler(
      await blobRequest(newEntry.sha, newEntry.path, {
        'no-cors': '1',
        'x-keystatic-revision': tokenR1,
      })
    );
    expect(newWithR1.status).toBe(200);
    expect(Buffer.from(await newWithR1.arrayBuffer()).toString()).toBe('{"title":"Remotely Updated"}\n');

    // Cross-snapshot mixing is rejected.
    const oldWithR1 = await bridge.handler(
      await blobRequest(oldEntry.sha, oldEntry.path, {
        'no-cors': '1',
        'x-keystatic-revision': tokenR1,
      })
    );
    expect(oldWithR1.status).toBe(404);
    const newWithR0 = await bridge.handler(
      await blobRequest(newEntry.sha, newEntry.path, {
        'no-cors': '1',
        'x-keystatic-revision': tokenR0,
      })
    );
    expect(newWithR0.status).toBe(404);

    // Blob read with an old token is consistent with its snapshot even after push.
    expect(repo.headOid()).toBe(r1.oid);
  });
});
