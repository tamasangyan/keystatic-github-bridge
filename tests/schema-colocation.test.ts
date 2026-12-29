import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { createBridge } from '../src/index.js';
import { encodeBase64 } from '../src/internal/base64.js';
import { FakeGitHub } from './helpers/fake-github.js';
import {
  createTestConfig,
  makeRequest,
  makeTreeRequest,
  makeUpdateRequest,
  readTreeRevision,
} from './helpers/fixtures.js';
import type { BridgeConfig } from '../src/types.js';

const browserLikeSchema = {
  storage: { kind: 'local' as const },
  collections: {
    posts: {
      path: 'content/posts/*',
      format: 'json',
      schema: {
        title: { kind: 'form', formKind: 'slug' },
        summary: { kind: 'form' },
        cover: { kind: 'form', formKind: 'asset', directory: 'public/images/posts' },
      },
    },
  },
  singletons: {
    settings: {
      path: 'content/settings',
      format: 'json',
      schema: {
        siteTitle: { kind: 'form' },
        tagline: { kind: 'form' },
      },
    },
  },
};

const files: Record<string, string> = {
  'content/posts/hello-world.json': '{"title":"Hello World","summary":"Original"}',
  'public/images/posts/hello-world/cover.png': 'PNG',
  'content/settings.json': '{"siteTitle":"Bridge Demo"}',
  // Unrelated siblings that a text-only singleton/external-media collection
  // must never grant access to.
  'content/settings/private.js': 'secret',
  'content/posts/metadata/build.js': 'secret',
  'content/posts/hello-world/private.js': 'secret',
  'docs/unrelated.txt': 'unrelated',
  'README.md': 'unrelated',
};

function setup(overrides: Partial<BridgeConfig> = {}) {
  const github = new FakeGitHub({ files });
  const bridge = createBridge(
    createTestConfig(github, {
      keystatic: browserLikeSchema,
      ...overrides,
    }),
  );
  return { github, bridge };
}

describe('schema co-location authorization', () => {
  it('filters unrelated siblings from /tree, rejects /blob and refuses /update before GitHub calls', async () => {
    const { github, bridge } = setup();
    const treeResponse = await makeTreeRequest(bridge);
    expect(treeResponse.status).toBe(200);
    const revision = await readTreeRevision(treeResponse);
    const entries = (await treeResponse.json()) as { path: string; sha: string }[];
    const paths = entries.map((entry) => entry.path);

    expect(paths).toContain('content/posts/hello-world.json');
    expect(paths).toContain('public/images/posts/hello-world/cover.png');
    expect(paths).toContain('content/settings.json');
    expect(paths).not.toContain('content/settings/private.js');
    expect(paths).not.toContain('content/posts/metadata/build.js');
    expect(paths).not.toContain('content/posts/hello-world/private.js');
    expect(paths).not.toContain('docs/unrelated.txt');
    expect(paths).not.toContain('README.md');

    const headTree = github.headCommit();
    const allEntries = github.trees.get(headTree.treeOid) ?? [];
    const siblingTargets = [
      'content/settings/private.js',
      'content/posts/metadata/build.js',
      'content/posts/hello-world/private.js',
    ];
    const callsBeforeReads = github.calls.length;
    for (const path of siblingTargets) {
      const entry = allEntries.find((candidate) => candidate.path === path);
      expect(entry).toBeDefined();
      const response = await bridge(
        makeRequest(`/blob/${entry?.sha}/${path}`, {
          headers: { 'x-keystatic-revision': revision },
        }),
      );
      expect(response.status).toBe(403);
      expect(response.headers.get('x-keystatic-error')).toBe('path_not_allowed');
    }
    expect(github.calls.length).toBe(callsBeforeReads);

    for (const body of [
      {
        additions: [
          { path: 'content/settings/private.js', contents: encodeBase64(Buffer.from('x')) },
        ],
        deletions: [],
      },
      {
        additions: [
          { path: 'content/posts/metadata/build.js', contents: encodeBase64(Buffer.from('x')) },
        ],
        deletions: [],
      },
      {
        additions: [
          {
            path: 'content/posts/hello-world/private.js',
            contents: encodeBase64(Buffer.from('x')),
          },
        ],
        deletions: [],
      },
      {
        additions: [],
        deletions: [{ path: 'content/settings/private.js' }],
      },
      {
        additions: [],
        deletions: [{ path: 'content/posts/metadata/build.js' }],
      },
    ]) {
      const response = await makeUpdateRequest(bridge, revision, body);
      expect(response.status).toBe(403);
      expect(response.headers.get('x-keystatic-error')).toBe('path_not_allowed');
    }
    expect(github.calls.length).toBe(callsBeforeReads);
    expect(github.createCommitCalls).toBe(0);
  });
});
