import { Buffer } from 'node:buffer';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { encodeBase64 } from '../src/internal/base64.js';
import { createBridge } from '../src/index.js';
import { FakeGitHub } from './helpers/fake-github.js';
import {
  createTestAuth,
  createTestConfig,
  defaultFiles,
  makeRequest,
  makeTreeRequest,
  makeUpdateRequest,
  readTreeRevision,
} from './helpers/fixtures.js';
import { withTempDir } from './helpers/paths.js';
import type { BridgeConfig, KeystaticConfigLike } from '../src/types.js';

const smallTreeSchema: KeystaticConfigLike = {
  storage: { kind: 'local' },
  collections: {
    posts: {
      path: 'content/posts/*',
      format: 'json',
      schema: {
        title: { kind: 'form' },
      },
    },
  },
};

const smallTreeFiles = {
  'content/posts/item.json': '{"title":"Item"}',
};

describe('tree entry limit enforcement before mutation', () => {
  it('rejects a GitHub update projected over maxTreeEntries without committing', async () => {
    const github = new FakeGitHub({ files: smallTreeFiles });
    const bridge = createBridge(
      createTestConfig(github, {
        keystatic: smallTreeSchema,
        limits: { maxTreeEntries: 3 },
      }),
    );
    const treeResponse = await makeTreeRequest(bridge);
    expect(treeResponse.status).toBe(200);
    const revision = await readTreeRevision(treeResponse);
    const headBefore = github.head();

    const sibling = await makeUpdateRequest(bridge, revision, {
      additions: [
        {
          path: 'content/posts/sibling.json',
          contents: encodeBase64(Buffer.from('{"title":"Sibling"}')),
        },
      ],
      deletions: [],
    });
    expect(sibling.status).toBe(413);
    expect(sibling.headers.get('x-keystatic-error')).toBe('limit_exceeded');
    expect(await sibling.text()).toContain('entry limit');
    expect(github.createCommitCalls).toBe(0);
    expect(github.head()).toBe(headBefore);

    const after = await makeTreeRequest(bridge);
    expect(after.status).toBe(200);
    expect(((await after.json()) as { path: string }[]).map((entry) => entry.path)).not.toContain(
      'content/posts/sibling.json',
    );

    // Updating an existing file does not grow the projected tree and still works.
    const sameSize = await makeUpdateRequest(bridge, revision, {
      additions: [
        {
          path: 'content/posts/item.json',
          contents: encodeBase64(Buffer.from('{"title":"Updated"}')),
        },
      ],
      deletions: [],
    });
    expect(sameSize.status).toBe(200);
    expect(github.createCommitCalls).toBe(1);
  });

  it('rejects a filesystem update projected over maxTreeEntries without writing files', async () => {
    await withTempDir(async (root) => {
      for (const [path, content] of Object.entries(smallTreeFiles)) {
        const full = join(root, ...path.split('/'));
        await mkdir(join(full, '..'), { recursive: true });
        await writeFile(full, content, 'utf8');
      }
      const config: BridgeConfig = {
        keystatic: smallTreeSchema,
        auth: createTestAuth(),
        trustedOrigins: ['http://localhost:3000'],
        revisionSigningSecret: 'revision-signing-secret-at-least-32-bytes-long',
        development: { enabled: true, allowInsecureHttp: true, filesystemRoot: root },
        limits: { maxTreeEntries: 3 },
      };
      const bridge = createBridge(config);
      const request = (path: string, options: Parameters<typeof makeRequest>[1] = {}): Request =>
        makeRequest(path, {
          url: `http://localhost:3000${path}`,
          origin: 'http://localhost:3000',
          host: 'localhost:3000',
          ...options,
        });
      const treeResponse = await bridge(request('/tree'));
      expect(treeResponse.status).toBe(200);
      const revision = await readTreeRevision(treeResponse);

      const sibling = await bridge(
        request('/update', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-keystatic-revision': revision,
          },
          body: JSON.stringify({
            additions: [
              {
                path: 'content/posts/sibling.json',
                contents: encodeBase64(Buffer.from('{"title":"Sibling"}')),
              },
            ],
            deletions: [],
          }),
        }),
      );
      expect(sibling.status).toBe(413);
      expect(sibling.headers.get('x-keystatic-error')).toBe('limit_exceeded');
      await expect(readFile(join(root, 'content/posts/sibling.json'))).rejects.toThrow();

      const after = await bridge(request('/tree'));
      expect(after.status).toBe(200);
    });
  });
});

describe('default cap uploads', () => {
  it('accepts a canonical 4 MiB addition at the default limits', { timeout: 30_000 }, async () => {
    const github = new FakeGitHub({ files: defaultFiles });
    const bridge = createBridge(createTestConfig(github));
    const treeResponse = await makeTreeRequest(bridge);
    expect(treeResponse.status).toBe(200);
    const revision = await readTreeRevision(treeResponse);
    const bytes = new Uint8Array(4 * 1024 * 1024);
    bytes[0] = 1;
    bytes[bytes.length - 1] = 2;
    const contents = encodeBase64(bytes);

    const response = await makeUpdateRequest(bridge, revision, {
      additions: [{ path: 'src/content/posts/hello/four-megabytes.mdoc', contents }],
      deletions: [],
    });
    expect(response.status).toBe(200);
    const stored = github.headCommit().files.get('src/content/posts/hello/four-megabytes.mdoc');
    expect(stored?.byteLength).toBe(bytes.byteLength);
    expect(stored?.[0]).toBe(1);
    expect(stored?.[bytes.byteLength - 1]).toBe(2);
  });
});
