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
  schemaB,
} from './helpers/fixtures.js';

const files = {
  'content/docs/guide.json': '{"title":"Guide"}',
  'content/docs/guide/intro.json': '{"title":"Intro"}',
  'content/docs/guide/notes.md': 'notes',
  'public/docs-media/guide/hero.png': 'HERO',
  'public/docs-media/nested/item/image.png': 'NESTED',
  'public/conditional-media/image.png': 'CONDITIONAL',
  'content/home.yaml': 'title: Home',
  'content/home/logo.png': 'LOGO',
  'public/home-media/logo.png': 'HOME LOGO',
  'content/other/secret.json': 'SECRET',
  'README.md': 'outside',
};

function setup() {
  const github = new FakeGitHub({ files });
  const bridge = createBridge(createTestConfig(github, { keystatic: schemaB }));
  return { github, bridge };
}

describe('second schema shape protocol enforcement', () => {
  it('filters /tree and /blob to the second schema and fails closed on rejected paths with zero GitHub calls', async () => {
    const { github, bridge } = setup();
    const treeResponse = await makeTreeRequest(bridge);
    expect(treeResponse.status).toBe(200);
    const entries = (await treeResponse.json()) as { path: string; sha: string }[];
    const paths = entries.map((entry) => entry.path);

    expect(paths).toContain('content/docs/guide.json');
    expect(paths).toContain('content/docs/guide/intro.json');
    expect(paths).toContain('content/docs/guide/notes.md');
    expect(paths).toContain('public/docs-media/nested/item/image.png');
    expect(paths).toContain('content/home.yaml');
    expect(paths).toContain('content/home/logo.png');
    expect(paths).toContain('public/home-media/logo.png');
    expect(paths).not.toContain('content/other/secret.json');
    expect(paths).not.toContain('README.md');

    const callsBefore = github.calls.length;
    const forbiddenPaths = [
      'content/other/secret.json',
      'README.md',
      'content/docs/README.md',
      'public/other/image.png',
    ];
    for (const path of forbiddenPaths) {
      const sha = 'a'.repeat(40);
      const blob = await bridge(makeRequest(`/blob/${sha}/${path}`));
      expect(blob.status).toBe(403);
    }
    const updateRevision = await readTreeRevision(treeResponse);
    for (const path of forbiddenPaths) {
      const update = await makeUpdateRequest(bridge, updateRevision, {
        additions: [{ path, contents: encodeBase64(Buffer.from('x')) }],
        deletions: [],
      });
      expect(update.status).toBe(403);
    }
    const badDelete = await makeUpdateRequest(bridge, updateRevision, {
      additions: [],
      deletions: [{ path: 'content/other/secret.json' }],
    });
    expect(badDelete.status).toBe(403);

    expect(github.calls.length).toBe(callsBefore);
    expect(github.createCommitCalls).toBe(0);
  });

  it('allows validated updates in the second schema shape', async () => {
    const { github, bridge } = setup();
    const treeResponse = await makeTreeRequest(bridge);
    const revision = await readTreeRevision(treeResponse);
    const update = await makeUpdateRequest(bridge, revision, {
      additions: [
        {
          path: 'content/docs/guide/intro.json',
          contents: encodeBase64(Buffer.from('{"title":"Updated"}')),
        },
        {
          path: 'public/docs-media/guide/new-image.png',
          contents: encodeBase64(new Uint8Array([1, 2, 3])),
        },
      ],
      deletions: [],
    });
    expect(update.status).toBe(200);
    expect(github.createCommitCalls).toBe(1);
    const entries = (await update.json()) as { path: string }[];
    expect(entries.map((entry) => entry.path)).toContain('content/docs/guide/intro.json');
    expect(entries.map((entry) => entry.path)).toContain('public/docs-media/guide/new-image.png');
  });
});
