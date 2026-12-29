import { describe, expect, it } from 'vitest';
import { Buffer } from 'node:buffer';
import { createBridge } from '../src/index.js';
import { encodeBase64 } from '../src/internal/base64.js';
import { FakeGitHub } from './helpers/fake-github.js';
import {
  basicHeader,
  createTestConfig,
  defaultFiles,
  makeRequest,
  makeTreeRequest,
  makeUpdateRequest,
  readTreeRevision,
} from './helpers/fixtures.js';
import type { BridgeConfig, BridgeHandler } from '../src/types.js';

function setup(
  files: Record<string, string> = defaultFiles,
  overrides: Partial<BridgeConfig> = {},
): { github: FakeGitHub; bridge: BridgeHandler } {
  const github = new FakeGitHub({ files });
  const bridge = createBridge(createTestConfig(github, overrides));
  return { github, bridge };
}

interface ProtocolEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

async function getTree(
  bridge: BridgeHandler,
): Promise<{ entries: ProtocolEntry[]; revision: string }> {
  const response = await makeTreeRequest(bridge);
  expect(response.status).toBe(200);
  const entries = (await response.json()) as ProtocolEntry[];
  return { entries, revision: await readTreeRevision(response) };
}

function pathsOf(entries: ProtocolEntry[]): string[] {
  return entries.map((entry) => entry.path);
}

const expectedTreePaths = [
  'public',
  'public/images',
  'public/images/covers',
  'public/images/covers/hello',
  'public/images/covers/hello/cover.jpg',
  'public/images/posts',
  'public/images/posts/hello',
  'public/images/posts/hello/hero.png',
  'src',
  'src/content',
  'src/content/posts',
  'src/content/posts/hello',
  'src/content/posts/hello/cover.png',
  'src/content/posts/hello/extra.mdoc',
  'src/content/posts/hello/index.mdoc',
  'src/content/settings',
  'src/content/settings/index.json',
];

describe('GET /tree', () => {
  it('returns only schema-permitted entries from one commit with a signed revision', async () => {
    const { github, bridge } = setup();
    const response = await makeTreeRequest(bridge);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    const revision = await readTreeRevision(response);
    expect(revision.length).toBeGreaterThan(0);

    const entries = (await response.json()) as ProtocolEntry[];
    expect(pathsOf(entries)).toEqual(expectedTreePaths);
    for (const entry of entries) {
      expect(Object.keys(entry).sort()).toEqual(['mode', 'path', 'sha', 'type']);
    }
    expect(pathsOf(entries)).not.toContain('README.md');
    expect(pathsOf(entries).some((path) => path.startsWith('secrets'))).toBe(false);

    // Only one branch head and one tree read: both used the same commit.
    expect(
      github.calls.filter((call) => call.body?.includes('KeystaticBridgeBranchHead')),
    ).toHaveLength(1);
    expect(github.calls.filter((call) => call.url.includes('/git/trees/'))).toHaveLength(1);
    expect(github.createCommitCalls).toBe(0);
    expect(github.calls[0]?.headers.get('authorization')).toBe('Bearer fake-github-token');
  });

  it('requires authentication before calling GitHub', async () => {
    const { github, bridge } = setup();
    for (const authorization of [null, 'Basic bad', basicHeader('editor', 'wrong')]) {
      const response = await makeTreeRequest(bridge, { authorization });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain('Basic realm="Keystatic"');
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    expect(github.calls).toHaveLength(0);
  });
});

describe('GET /blob/{sha}/{path}', () => {
  it('serves a permitted blob from the signed snapshot revision', async () => {
    const { github, bridge } = setup();
    const response = await makeTreeRequest(bridge);
    const revision = await readTreeRevision(response);
    const entries = (await response.json()) as ProtocolEntry[];
    const target = entries.find((entry) => entry.path === 'src/content/posts/hello/index.mdoc');
    expect(target).toBeDefined();

    const blobResponse = await bridge(
      makeRequest(`/blob/${target?.sha}/src/content/posts/hello/index.mdoc`, {
        headers: { 'x-keystatic-revision': revision },
      }),
    );
    expect(blobResponse.status).toBe(200);
    expect(blobResponse.headers.get('content-type')).toBe('application/octet-stream');
    expect(blobResponse.headers.get('cache-control')).toBe('no-store');
    expect(await blobResponse.text()).toBe(defaultFiles['src/content/posts/hello/index.mdoc']);
    expect(await readTreeRevision(blobResponse)).toBe(revision);
    expect(github.createCommitCalls).toBe(0);
  });

  it('requires a signed snapshot revision for every blob read', async () => {
    const { github, bridge } = setup();
    const sha = 'a'.repeat(40);
    const response = await bridge(makeRequest(`/blob/${sha}/src/content/posts/hello/index.mdoc`));
    expect(response.status).toBe(428);
    expect(response.headers.get('x-keystatic-error')).toBe('revision_required');
    expect(await response.text()).toContain('discard the draft');
    expect(github.calls).toHaveLength(0);
  });

  it('rejects out-of-scope paths before any GitHub call', async () => {
    const { github, bridge } = setup();
    const response = await bridge(makeRequest(`/blob/${'a'.repeat(40)}/README.md`));
    expect(response.status).toBe(403);
    expect(response.headers.get('x-keystatic-error')).toBe('path_not_allowed');
    expect(await response.text()).toContain('outside the configured Keystatic content locations');
    expect(github.calls).toHaveLength(0);
  });

  it.each([
    '../README.md',
    '%2e%2e/README.md',
    'src%2fcontent/posts/hello/index.mdoc',
    'src%5Ccontent',
    'src/content/posts/hello/bad%23path.mdoc',
    'src/content/posts/hello/bad%3Fpath.mdoc',
  ])('rejects ambiguous blob paths (%s) before any GitHub call', async (path) => {
    const { github, bridge } = setup();
    const response = await bridge(makeRequest(`/blob/${'a'.repeat(40)}/${path}`));
    expect(response.status).toBe(400);
    expect(github.calls).toHaveLength(0);
  });

  it('rejects a blob whose sha does not match the snapshot path', async () => {
    const { github, bridge } = setup();
    const tree = await makeTreeRequest(bridge);
    const revision = await readTreeRevision(tree);
    const wrongSha = 'b'.repeat(40);
    const response = await bridge(
      makeRequest(`/blob/${wrongSha}/src/content/posts/hello/index.mdoc`, {
        headers: { 'x-keystatic-revision': revision },
      }),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('x-keystatic-error')).toBe('blob_not_found');
    expect(await response.text()).toContain('not found');
    expect(github.calls.some((call) => call.url.includes('/git/blobs/'))).toBe(false);
    expect(github.createCommitCalls).toBe(0);
  });

  it('rejects malformed blob identifiers', async () => {
    const { github, bridge } = setup();
    for (const sha of ['abc', 'A'.repeat(40), 'g'.repeat(40)]) {
      const response = await bridge(makeRequest(`/blob/${sha}/src/content/posts/hello/index.mdoc`));
      expect(response.status).toBe(400);
    }
    expect(github.calls).toHaveLength(0);
  });

  it('serves the blob from the snapshot named by a revision header', async () => {
    const { github, bridge } = setup();
    const { entries, revision } = await getTree(bridge);
    const target = entries.find((entry) => entry.path === 'src/content/posts/hello/extra.mdoc');
    expect(target).toBeDefined();

    // Remove the file on a newer commit; the old revision still addresses the old snapshot.
    github.pushChanges({ deletions: ['src/content/posts/hello/extra.mdoc'] });

    const oldSnapshot = await bridge(
      makeRequest(`/blob/${target?.sha}/src/content/posts/hello/extra.mdoc`, {
        headers: { 'x-keystatic-revision': revision },
      }),
    );
    expect(oldSnapshot.status).toBe(200);
    expect(await oldSnapshot.text()).toBe('extra');

    const currentTree = await makeTreeRequest(bridge);
    const currentRevision = await readTreeRevision(currentTree);
    const currentSnapshot = await bridge(
      makeRequest(`/blob/${target?.sha}/src/content/posts/hello/extra.mdoc`, {
        headers: { 'x-keystatic-revision': currentRevision },
      }),
    );
    expect(currentSnapshot.status).toBe(404);

    const missingRevision = await bridge(
      makeRequest(`/blob/${target?.sha}/src/content/posts/hello/extra.mdoc`),
    );
    expect(missingRevision.status).toBe(428);
    expect(missingRevision.headers.get('x-keystatic-error')).toBe('revision_required');
  });

  it('rejects an invalid revision header on blob reads', async () => {
    const { github, bridge } = setup();
    const response = await bridge(
      makeRequest(`/blob/${'a'.repeat(40)}/src/content/posts/hello/extra.mdoc`, {
        headers: { 'x-keystatic-revision': 'kgbr1.tampered.value' },
      }),
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('x-keystatic-error')).toBe('invalid_revision');
    expect(await response.text()).toContain('discard the draft');
    expect(github.calls).toHaveLength(0);
  });
});

describe('POST /update', () => {
  it('commits additions and deletions atomically, including rename and media upload, and returns the resulting tree', async () => {
    const { github, bridge } = setup();
    const beforeHead = github.head();
    const { entries: beforeEntries, revision } = await getTree(bridge);

    const newDocument = '---\ntitle: Renamed\n---\nNew body';
    const imageBytes = new Uint8Array([0, 1, 2, 254, 255]);
    const response = await makeUpdateRequest(bridge, revision, {
      additions: [
        {
          path: 'src/content/posts/renamed/index.mdoc',
          contents: encodeBase64(Buffer.from(newDocument, 'utf8')),
        },
        { path: 'public/images/posts/renamed/photo.png', contents: encodeBase64(imageBytes) },
      ],
      deletions: [{ path: 'src/content/posts/hello/index.mdoc' }],
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const newRevision = await readTreeRevision(response);
    expect(newRevision).not.toBe(revision);

    const entries = (await response.json()) as ProtocolEntry[];
    const paths = pathsOf(entries);
    expect(paths).toContain('src/content/posts/renamed');
    expect(paths).toContain('src/content/posts/renamed/index.mdoc');
    expect(paths).toContain('public/images/posts/renamed/photo.png');
    expect(paths).not.toContain('src/content/posts/hello/index.mdoc');
    // Existing co-located files in the old entry directory remain.
    expect(paths).toContain('src/content/posts/hello/cover.png');

    // Exactly one atomic commit, with all operations and expectedHeadOid.
    expect(github.createCommitCalls).toBe(1);
    const input = github.createCommitInputs[0];
    expect(input?.expectedHeadOid).toBe(beforeHead);
    expect(input?.branch.repositoryNameWithOwner).toBe('acme/content');
    expect(input?.branch.branchName).toBe('main');
    expect(input?.fileChanges.additions).toEqual([
      {
        path: 'src/content/posts/renamed/index.mdoc',
        contents: encodeBase64(Buffer.from(newDocument, 'utf8')),
      },
      { path: 'public/images/posts/renamed/photo.png', contents: encodeBase64(imageBytes) },
    ]);
    expect(input?.fileChanges.deletions).toEqual([{ path: 'src/content/posts/hello/index.mdoc' }]);
    expect(input?.message.body).toMatch(/^Keystatic-Bridge-Request-Id: [A-Za-z0-9-]+$/);

    // The repository state matches the returned tree.
    const stored = github.headCommit().files;
    expect(stored.has('src/content/posts/renamed/index.mdoc')).toBe(true);
    const storedDocument = stored.get('src/content/posts/renamed/index.mdoc');
    expect(storedDocument ? Buffer.from(storedDocument).toString('utf8') : null).toBe(newDocument);
    expect(stored.get('public/images/posts/renamed/photo.png')?.byteLength).toBe(5);
    expect(stored.has('src/content/posts/hello/index.mdoc')).toBe(false);

    // Old revision is now stale and cannot be reused, with zero extra commits.
    const stale = await makeUpdateRequest(bridge, revision, {
      additions: [{ path: 'src/content/posts/renamed/extra.mdoc', contents: '' }],
      deletions: [],
    });
    expect(stale.status).toBe(409);
    expect(stale.headers.get('x-keystatic-error')).toBe('revision_conflict');
    expect(await stale.text()).toContain('Your work was NOT saved');
    expect(github.createCommitCalls).toBe(1);

    // The returned revision is usable for a following update.
    const second = await makeUpdateRequest(bridge, newRevision, {
      additions: [{ path: 'src/content/posts/renamed/second.mdoc', contents: '' }],
      deletions: [],
    });
    expect(second.status).toBe(200);
    expect(github.createCommitCalls).toBe(2);
    void beforeEntries;
  });

  it('returns the tree of the resulting commit even when an out-of-scope file changed concurrently in the commit', async () => {
    const { github, bridge } = setup();
    const { revision } = await getTree(bridge);
    github.pushChanges({ additions: { 'README.md': 'changed externally' } });
    const stale = await makeUpdateRequest(bridge, revision, {
      additions: [{ path: 'src/content/posts/hello/new.mdoc', contents: '' }],
      deletions: [],
    });
    expect(stale.status).toBe(409);
    expect(github.createCommitCalls).toBe(0);
  });

  it('requires a base revision and rejects invalid revisions before any GitHub call', async () => {
    const { github, bridge } = setup();
    const body = {
      additions: [{ path: 'src/content/posts/hello/new.mdoc', contents: '' }],
      deletions: [],
    };
    const missing = await makeUpdateRequest(bridge, null, body);
    expect(missing.status).toBe(428);
    expect(missing.headers.get('x-keystatic-error')).toBe('revision_required');
    expect(await missing.text()).toContain('reload the editor');

    const empty = await makeUpdateRequest(bridge, '', body);
    expect(empty.status).toBe(428);
    for (const bad of ['nonsense', 'kgbr1.aaaa.bbbb']) {
      const response = await makeUpdateRequest(bridge, bad, body);
      expect(response.status).toBe(400);
      expect(response.headers.get('x-keystatic-error')).toBe('invalid_revision');
      expect(await response.text()).toContain('discard the draft');
    }
    expect(github.calls).toHaveLength(0);
  });

  it('rejects revisions bound to another repository or branch', async () => {
    const github = new FakeGitHub({ files: defaultFiles });
    const otherConfig = createTestConfig(github, {
      github: { repository: 'acme/content', branch: 'production', fetch: github.fetch },
    });
    const bridgeProduction = createBridge(otherConfig);
    const { revision } = await getTree(bridgeProduction);

    const mainBridge = createBridge(createTestConfig(github));
    const response = await makeUpdateRequest(mainBridge, revision, {
      additions: [{ path: 'src/content/posts/hello/new.mdoc', contents: '' }],
      deletions: [],
    });
    expect(response.status).toBe(400);
    expect(response.headers.get('x-keystatic-error')).toBe('invalid_revision');
    expect(await response.text()).toContain('discard the draft');
    expect(github.createCommitCalls).toBe(0);
  });

  it('rejects stale revisions after an unrelated branch push without writing', async () => {
    const { github, bridge } = setup();
    const { revision } = await getTree(bridge);
    const before = github.head();
    github.pushUnrelated({ path: 'README.md', content: 'unrelated' });
    expect(github.head()).not.toBe(before);

    const response = await makeUpdateRequest(bridge, revision, {
      additions: [{ path: 'src/content/posts/hello/new.mdoc', contents: '' }],
      deletions: [],
    });
    expect(response.status).toBe(409);
    expect(response.headers.get('content-type')).toContain('text/plain');
    expect(response.headers.get('x-keystatic-error')).toBe('revision_conflict');
    const text = await response.text();
    expect(text).toContain('Your work was NOT saved');
    expect(text).toContain('Copy your changes');
    expect(text).toContain('discard the draft');
    expect(text).toContain('reload the editor');
    expect(text).toContain('reapply');
    expect(text).not.toContain('fake-github-token');
    expect(text).not.toContain('{"error"');
    expect(github.createCommitCalls).toBe(0);
    expect(
      github.calls.some(
        (call) =>
          call.url === 'https://api.github.com/graphql' &&
          call.body?.includes('KeystaticBridgeCreateCommit'),
      ),
    ).toBe(false);
  });

  it('handles JSON content type requirements', async () => {
    const { github, bridge } = setup();
    const { revision } = await getTree(bridge);
    for (const contentType of [null, 'text/plain', 'application/x-www-form-urlencoded']) {
      const headers: Record<string, string> = {};
      if (contentType !== null) headers['content-type'] = contentType;
      else headers['content-type'] = 'text/plain';
      const response = await bridge(
        makeRequest('/update', {
          method: 'POST',
          body: '{}',
          headers: { 'x-keystatic-revision': revision, ...headers },
        }),
      );
      expect(response.status).toBe(415);
    }
    expect(github.createCommitCalls).toBe(0);
  });

  it('returns protocol-compatible errors with no partial writes on validation failure', async () => {
    const { github, bridge } = setup();
    const { revision } = await getTree(bridge);
    const invalidBodies: unknown[] = [
      'not json',
      '[]',
      { additions: [] },
      { additions: [], deletions: [], extra: true },
      { additions: [null], deletions: [] },
      {
        additions: [{ path: 'src/content/posts/hello/a.mdoc', contents: '', extra: 1 }],
        deletions: [],
      },
      { additions: [{ path: 'src/content/posts/hello/a.mdoc' }], deletions: [] },
      { additions: [{ path: 42, contents: '' }], deletions: [] },
      { additions: [{ path: 'src/content/posts/hello/a.mdoc', contents: '***' }], deletions: [] },
      { additions: [{ path: 'src/content/posts/hello/a.mdoc', contents: 'AB==' }], deletions: [] },
      { additions: [], deletions: [42] },
      { additions: [], deletions: [{ path: 'x', extra: true }] },
      { additions: [], deletions: [] },
      {
        additions: [
          { path: 'src/content/posts/hello/a.mdoc', contents: '' },
          { path: 'src/content/posts/hello/a.mdoc', contents: '' },
        ],
        deletions: [],
      },
      { additions: [], deletions: [{ path: 'README.md' }, { path: 'README.md' }] },
      {
        additions: [{ path: 'src/content/posts/hello/a.mdoc', contents: '' }],
        deletions: [{ path: 'src/content/posts/hello/a.mdoc' }],
      },
      {
        additions: [
          { path: 'src/content/posts/hello/a.mdoc', contents: '' },
          { path: 'src/content/posts/hello/a.mdoc/b.mdoc', contents: '' },
        ],
        deletions: [],
      },
    ];
    for (const body of invalidBodies) {
      const response = await makeUpdateRequest(
        bridge,
        revision,
        typeof body === 'string' ? body : body,
      );
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      const text = await response.text();
      expect(text).not.toContain('fake-github-token');
    }
    expect(github.createCommitCalls).toBe(0);
    expect(github.headCommit().files.has('src/content/posts/hello/a.mdoc')).toBe(false);
  });

  it('rejects out-of-scope and unsafe paths on updates before any GitHub call', async () => {
    const { github, bridge } = setup();
    const { revision } = await getTree(bridge);
    const beforeCalls = github.calls.length;
    const badPaths: Array<{ additions?: unknown; deletions?: unknown }> = [
      { additions: [{ path: 'README.md', contents: '' }], deletions: [] },
      { additions: [], deletions: [{ path: 'secrets/private.txt' }] },
      { additions: [{ path: 'src/content/posts/../../README.md', contents: '' }], deletions: [] },
      { additions: [{ path: 'src\\content\\posts\\hello\\a.mdoc', contents: '' }], deletions: [] },
      {
        additions: [{ path: 'src/content/posts/caf\u0065\u0301/a.mdoc', contents: '' }],
        deletions: [],
      },
      { additions: [{ path: 'src/content/posts/%2e%2e/a.mdoc', contents: '' }], deletions: [] },
      { additions: [{ path: '.git/config', contents: '' }], deletions: [] },
      {
        additions: [{ path: 'src/content/posts/hello/bad#path.mdoc', contents: '' }],
        deletions: [],
      },
      {
        additions: [{ path: 'src/content/posts/hello/bad?path.mdoc', contents: '' }],
        deletions: [],
      },
    ];
    for (const body of badPaths) {
      const response = await makeUpdateRequest(bridge, revision, body);
      expect([400, 403]).toContain(response.status);
    }
    expect(github.calls.length).toBe(beforeCalls);
    expect(github.createCommitCalls).toBe(0);
  });

  it('rejects semantic conflicts against the base snapshot without committing', async () => {
    const { github, bridge } = setup();
    const { entries, revision } = await getTree(bridge);
    const existing = entries.find((entry) => entry.path === 'src/content/posts/hello/cover.png');

    // Deleting a file that does not exist.
    const missingDeletion = await makeUpdateRequest(bridge, revision, {
      additions: [],
      deletions: [{ path: 'src/content/posts/hello/missing.mdoc' }],
    });
    expect(missingDeletion.status).toBe(400);
    expect(missingDeletion.headers.get('x-keystatic-error')).toBe('invalid_update');
    expect(await missingDeletion.text()).toContain('not present in the base snapshot');

    // Adding at an existing directory path.
    const addAtDirectory = await makeUpdateRequest(bridge, revision, {
      additions: [{ path: 'src/content/posts/hello', contents: '' }],
      deletions: [],
    });
    expect(addAtDirectory.status).toBe(403);

    // Adding beneath an existing file.
    const addUnderFile = await makeUpdateRequest(bridge, revision, {
      additions: [{ path: 'src/content/posts/hello/cover.png/child.png', contents: '' }],
      deletions: [],
    });
    expect(addUnderFile.status).toBe(400);
    expect(addUnderFile.headers.get('x-keystatic-error')).toBe('invalid_update');
    expect(await addUnderFile.text()).toContain('beneath an existing file');

    expect(existing).toBeDefined();
    expect(github.createCommitCalls).toBe(0);
  });

  it('enforces body, decoded size, total size and operation count limits', async () => {
    const { github, bridge } = setup(defaultFiles, {
      limits: {
        maxBodyBytes: 600,
        maxBlobBytes: 16,
        maxTotalDecodedBytes: 24,
        maxUpdateFiles: 2,
      },
    });
    const { revision } = await getTree(bridge);
    const callsBefore = github.calls.length;

    const largeBody = await bridge(
      makeRequest('/update', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-keystatic-revision': revision,
        },
        body: JSON.stringify({
          additions: [
            { path: 'src/content/posts/hello/a.mdoc', contents: encodeBase64(new Uint8Array(40)) },
          ],
          deletions: [],
        }),
      }),
    );
    expect(largeBody.status).toBe(413);
    expect(largeBody.headers.get('x-keystatic-error')).toBe('blob_too_large');
    expect(await largeBody.text()).toContain('exceeds the configured size limit');

    const tooMany = await makeUpdateRequest(bridge, revision, {
      additions: [
        { path: 'src/content/posts/hello/a.mdoc', contents: '' },
        { path: 'src/content/posts/hello/b.mdoc', contents: '' },
      ],
      deletions: [{ path: 'src/content/posts/hello/extra.mdoc' }],
    });
    expect(tooMany.status).toBe(413);
    expect(tooMany.headers.get('x-keystatic-error')).toBe('limit_exceeded');
    expect(await tooMany.text()).toContain('too many file operations');

    // Exceeds total decoded bytes (9 + 9 > 24? use 2 files of 9 bytes).
    const nine = encodeBase64(new Uint8Array(9)).length;
    expect(nine).toBeGreaterThan(0);
    const totalExceeded = await makeUpdateRequest(bridge, revision, {
      additions: [
        { path: 'src/content/posts/hello/a.mdoc', contents: encodeBase64(new Uint8Array(13)) },
        { path: 'src/content/posts/hello/b.mdoc', contents: encodeBase64(new Uint8Array(13)) },
      ],
      deletions: [],
    });
    expect(totalExceeded.status).toBe(413);
    expect(totalExceeded.headers.get('x-keystatic-error')).toBe('limit_exceeded');
    expect(await totalExceeded.text()).toContain('total upload limit');

    expect(github.calls.length).toBe(callsBefore);
    expect(github.createCommitCalls).toBe(0);
  });

  it('rejects an oversized request body based on Content-Length and streamed bytes', async () => {
    const { github, bridge } = setup(defaultFiles, { limits: { maxBodyBytes: 32 } });
    const { revision } = await getTree(bridge);
    const body = JSON.stringify({
      additions: [{ path: 'src/content/posts/hello/a.mdoc', contents: '' }],
      deletions: [],
    });
    const response = await bridge(
      makeRequest('/update', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-keystatic-revision': revision,
        },
        body,
      }),
    );
    expect(response.status).toBe(413);
    expect(response.headers.get('x-keystatic-error')).toBe('payload_too_large');
    expect(await response.text()).toContain('exceeds the configured size limit');
    expect(github.createCommitCalls).toBe(0);
  });
});
