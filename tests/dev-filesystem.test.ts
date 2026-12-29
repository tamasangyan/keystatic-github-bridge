import { describe, expect, it } from 'vitest';
import { Buffer } from 'node:buffer';
import { lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createBridge, BridgeConfigError } from '../src/index.js';
import { encodeBase64 } from '../src/internal/base64.js';
import {
  defaultFiles,
  makeRequest,
  readTreeRevision,
  REVISION_SECRET,
  schemaA,
  createTestAuth,
} from './helpers/fixtures.js';
import { withTempDir } from './helpers/paths.js';
import type { BridgeConfig, BridgeHandler } from '../src/types.js';

const DEV_ORIGIN = 'http://localhost:3000';
const DEV_HOST = 'localhost:3000';

function devConfig(root: string, overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  return {
    keystatic: schemaA,
    auth: createTestAuth(),
    trustedOrigins: [DEV_ORIGIN],
    revisionSigningSecret: REVISION_SECRET,
    development: { enabled: true, allowInsecureHttp: true, filesystemRoot: root },
    ...overrides,
  };
}

async function seedFiles(root: string, files: Record<string, string | Uint8Array>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, ...path.split('/'));
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, typeof content === 'string' ? Buffer.from(content, 'utf8') : content);
  }
}

function devRequest(path: string, options: Parameters<typeof makeRequest>[1] = {}): Request {
  return makeRequest(path, {
    url: `${DEV_ORIGIN}${path}`,
    origin: DEV_ORIGIN,
    host: DEV_HOST,
    ...options,
  });
}

async function tree(
  bridge: BridgeHandler,
): Promise<{ entries: { path: string; sha: string }[]; revision: string }> {
  const response = await bridge(devRequest('/tree'));
  expect(response.status).toBe(200);
  return {
    entries: (await response.json()) as { path: string; sha: string }[],
    revision: await readTreeRevision(response),
  };
}

async function update(
  bridge: BridgeHandler,
  revision: string | null,
  body: unknown,
): Promise<Response> {
  return bridge(
    devRequest('/update', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(revision !== null ? { 'x-keystatic-revision': revision } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

describe('development filesystem backend', () => {
  it('reads permitted entries and blobs from an explicit filesystem root', async () => {
    await withTempDir(async (root) => {
      await seedFiles(root, defaultFiles);
      const bridge = createBridge(devConfig(root));
      const { entries, revision } = await tree(bridge);
      expect(entries.map((entry) => entry.path)).toContain('src/content/posts/hello/index.mdoc');
      expect(entries.map((entry) => entry.path)).not.toContain('README.md');
      expect(entries.map((entry) => entry.path)).not.toContain('secrets/private.txt');
      expect(revision).toBeTruthy();

      const target = entries.find((entry) => entry.path === 'src/content/posts/hello/extra.mdoc');
      expect(target).toBeDefined();
      const blob = await bridge(
        devRequest(`/blob/${target?.sha}/src/content/posts/hello/extra.mdoc`, {
          headers: { 'x-keystatic-revision': revision },
        }),
      );
      expect(blob.status).toBe(200);
      expect(await blob.text()).toBe('extra');

      const noRevision = await bridge(
        devRequest(`/blob/${target?.sha}/src/content/posts/hello/extra.mdoc`),
      );
      expect(noRevision.status).toBe(428);

      const outOfScope = await bridge(devRequest(`/blob/${target?.sha}/README.md`));
      expect(outOfScope.status).toBe(403);
      const traversal = await bridge(devRequest(`/blob/${target?.sha}/%2e%2e/README.md`));
      expect(traversal.status).toBe(400);
    });
  });

  it('edits files atomically for additions, deletions, renames and binary media', async () => {
    await withTempDir(async (root) => {
      await seedFiles(root, defaultFiles);
      const bridge = createBridge(devConfig(root));
      const { revision } = await tree(bridge);
      const media = new Uint8Array([0, 255, 1, 2]);
      const result = await update(bridge, revision, {
        additions: [
          {
            path: 'src/content/posts/renamed/index.mdoc',
            contents: encodeBase64(Buffer.from('renamed')),
          },
          { path: 'public/images/posts/renamed/pic.bin', contents: encodeBase64(media) },
        ],
        deletions: [{ path: 'src/content/posts/hello/index.mdoc' }],
      });
      expect(result.status).toBe(200);
      const newRevision = await readTreeRevision(result);
      expect(newRevision).not.toBe(revision);
      const entries = (await result.json()) as { path: string }[];
      expect(entries.map((entry) => entry.path)).toContain('src/content/posts/renamed/index.mdoc');
      expect(entries.map((entry) => entry.path)).not.toContain(
        'src/content/posts/hello/index.mdoc',
      );
      expect(entries.map((entry) => entry.path)).toContain('public/images/posts/renamed/pic.bin');

      expect(await readFile(join(root, 'src/content/posts/renamed/index.mdoc'), 'utf8')).toBe(
        'renamed',
      );
      expect(await readFile(join(root, 'public/images/posts/renamed/pic.bin'))).toEqual(
        Buffer.from(media),
      );
      await expect(lstat(join(root, 'src/content/posts/hello/index.mdoc'))).rejects.toThrow();

      // The old revision is now stale.
      const stale = await update(bridge, revision, {
        additions: [{ path: 'src/content/posts/hello/new.mdoc', contents: '' }],
        deletions: [],
      });
      expect(stale.status).toBe(409);
      expect(stale.headers.get('x-keystatic-error')).toBe('revision_conflict');
      expect(await stale.text()).toContain('Your work was NOT saved');
    });
  });

  it('treats any workspace change, including out-of-scope files, as a branch-wide conflict', async () => {
    await withTempDir(async (root) => {
      await seedFiles(root, defaultFiles);
      const bridge = createBridge(devConfig(root));
      const { revision } = await tree(bridge);

      await writeFile(join(root, 'README.md'), 'changed outside the schema');

      const response = await update(bridge, revision, {
        additions: [{ path: 'src/content/posts/hello/new.mdoc', contents: '' }],
        deletions: [],
      });
      expect(response.status).toBe(409);
      expect(response.headers.get('x-keystatic-error')).toBe('revision_conflict');
      expect(await response.text()).toContain('Your work was NOT saved');
      await expect(lstat(join(root, 'src/content/posts/hello/new.mdoc'))).rejects.toThrow();
    });
  });

  it('rejects unsafe and out-of-scope updates without touching files', async () => {
    await withTempDir(async (root) => {
      await seedFiles(root, defaultFiles);
      const bridge = createBridge(devConfig(root));
      const { revision } = await tree(bridge);
      for (const body of [
        { additions: [{ path: 'README.md', contents: '' }], deletions: [] },
        { additions: [{ path: '../outside.md', contents: '' }], deletions: [] },
        {
          additions: [{ path: 'src/content/posts/../../outside.md', contents: '' }],
          deletions: [],
        },
        { additions: [], deletions: [{ path: 'secrets/private.txt' }] },
      ]) {
        const response = await update(bridge, revision, body);
        expect([400, 403]).toContain(response.status);
      }
      expect(await readFile(join(root, 'README.md'), 'utf8')).toBe(defaultFiles['README.md']);
    });
  });

  it('fails closed on symlinks and nested Git metadata', async () => {
    await withTempDir(async (root) => {
      await seedFiles(root, { 'src/content/posts/hello/index.mdoc': 'x' });
      const outside = `${root}-outside`;
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, 'secret.txt'), 'secret');
      const link = join(root, 'src/content/posts/hello/link');
      try {
        try {
          await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
        } catch {
          // If the platform does not permit symlink creation, skip only the link assertion.
          return;
        }
        const bridge = createBridge(devConfig(root));
        const response = await bridge(devRequest('/tree'));
        expect(response.status).toBe(500);
        expect(response.headers.get('x-keystatic-error')).toBe('unsupported_repository_entry');
        expect(await response.text()).toMatch(/not supported/i);
      } finally {
        const { rm } = await import('node:fs/promises');
        await rm(outside, { recursive: true, force: true });
      }
    });
  });

  it('fails closed on a nested .git file (submodule-like shape)', async () => {
    await withTempDir(async (root) => {
      await seedFiles(root, { 'src/content/posts/hello/index.mdoc': 'x' });
      await writeFile(join(root, 'src/content/posts/hello/.git'), 'gitdir: ../..');
      const bridge = createBridge(devConfig(root));
      const response = await bridge(devRequest('/tree'));
      expect(response.status).toBe(500);
      expect(response.headers.get('x-keystatic-error')).toBe('unsupported_repository_entry');
      expect(await response.text()).toMatch(/Git|metadata/i);
    });
  });

  it('rejects unauthorized requests and non-directory roots', async () => {
    await withTempDir(async (root) => {
      await seedFiles(root, defaultFiles);
      const bridgeWithoutAuth = createBridge(
        devConfig(root, {
          auth: { authenticate: () => ({ ok: false }) },
        }),
      );
      const denied = await bridgeWithoutAuth(devRequest('/tree', { authorization: null }));
      expect(denied.status).toBe(401);

      const file = join(root, 'not-a-directory');
      await writeFile(file, 'x');
      expect(() => createBridge(devConfig(file))).toThrow(BridgeConfigError);
    });
  });

  it('leaves no temporary directories behind after updates', async () => {
    await withTempDir(async (root) => {
      await seedFiles(root, defaultFiles);
      const bridge = createBridge(devConfig(root));
      const { revision } = await tree(bridge);
      const response = await update(bridge, revision, {
        additions: [{ path: 'src/content/posts/hello/new.mdoc', contents: '' }],
        deletions: [],
      });
      expect(response.status).toBe(200);
      const { readdir } = await import('node:fs/promises');
      const names = await readdir(root);
      expect(names.some((name) => name.startsWith('.keystatic-bridge-tmp-'))).toBe(false);
    });
  });
});
