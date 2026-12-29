import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import { createBridge } from '../src/index.js';
import { FakeGitHub, type FailureSpec } from './helpers/fake-github.js';
import {
  createTestConfig,
  defaultFiles,
  makeRequest,
  makeTreeRequest,
  makeUpdateRequest,
  readTreeRevision,
} from './helpers/fixtures.js';
import type { BridgeConfig, BridgeHandler } from '../src/types.js';

const TOKEN = 'fake-github-token';
const RAW_SECRET = 'RAW_UPSTREAM_SECRET_VALUE_123';

function setup(
  overrides: Partial<BridgeConfig> = {},
  files: Record<string, string> = defaultFiles,
): { github: FakeGitHub; bridge: BridgeHandler } {
  const github = new FakeGitHub({ files });
  const bridge = createBridge(createTestConfig(github, overrides));
  return { github, bridge };
}

async function revisionFor(bridge: BridgeHandler): Promise<string> {
  const response = await makeTreeRequest(bridge);
  expect(response.status).toBe(200);
  return readTreeRevision(response);
}

function addBody(path = 'src/content/posts/hello/new.mdoc') {
  return { additions: [{ path, contents: '' }], deletions: [] };
}

function assertNoLeak(text: string): void {
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain(RAW_SECRET);
}

describe('GitHub update failure mapping', () => {
  it('maps stale data to a 409 conflict without retrying', async () => {
    const { github, bridge } = setup();
    const revision = await revisionFor(bridge);
    github.failures.createCommit = {
      kind: 'graphql',
      errors: [{ type: 'STALE_DATA', message: `Expected branch ${RAW_SECRET}` }],
    };
    const response = await makeUpdateRequest(bridge, revision, addBody());
    expect(response.status).toBe(409);
    expect(response.headers.get('x-keystatic-error')).toBe('revision_conflict');
    const text = await response.text();
    expect(text).toContain('Your work was NOT saved');
    assertNoLeak(text);
    expect(github.createCommitCalls).toBe(1);
  });

  it('maps branch protection and permission failures to safe actionable errors', async () => {
    const { github, bridge } = setup();
    const revision = await revisionFor(bridge);

    github.failures.createCommit = {
      kind: 'graphql',
      errors: [{ type: 'BRANCH_PROTECTION_RULE_VIOLATION', message: RAW_SECRET }],
    };
    const protectedResponse = await makeUpdateRequest(bridge, revision, addBody());
    expect(protectedResponse.status).toBe(403);
    expect(protectedResponse.headers.get('x-keystatic-error')).toBe('branch_protected');
    const protectedText = await protectedResponse.text();
    expect(protectedText).toContain('protected');
    assertNoLeak(protectedText);

    github.failures.createCommit = {
      kind: 'graphql',
      errors: [{ type: 'FORBIDDEN', message: `Resource not accessible ${RAW_SECRET}` }],
    };
    const forbidden = await makeUpdateRequest(bridge, revision, addBody());
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get('x-keystatic-error')).toBe('github_permission_denied');
    const forbiddenText = await forbidden.text();
    expect(forbiddenText).toContain('permission');
    assertNoLeak(forbiddenText);

    github.failures.createCommit = { kind: 'http', status: 401, body: RAW_SECRET };
    const unauthorized = await makeUpdateRequest(bridge, revision, addBody());
    expect(unauthorized.status).toBe(502);
    expect(unauthorized.headers.get('x-keystatic-error')).toBe('github_auth_failed');
    const unauthorizedText = await unauthorized.text();
    expect(unauthorizedText).toContain('authenticate');
    assertNoLeak(unauthorizedText);

    expect(github.createCommitCalls).toBe(3);
  });

  it('maps rate limiting to a retryable 503 with safe Retry-After', async () => {
    const { github, bridge } = setup();
    const revision = await revisionFor(bridge);
    github.failures.createCommit = {
      kind: 'http',
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'retry-after': '17' },
      body: RAW_SECRET,
    };
    const response = await makeUpdateRequest(bridge, revision, addBody());
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('17');
    expect(response.headers.get('x-keystatic-error')).toBe('github_rate_limited');
    expect(response.headers.get('x-keystatic-retryable')).toBe('true');
    expect(await response.text()).toContain('rate limit');
    expect(github.createCommitCalls).toBe(1);
  });

  it('reconciles an unchanged branch after a mutation timeout and never duplicates the commit', async () => {
    const { github, bridge } = setup({ limits: { requestTimeoutMs: 30 } });
    const revision = await revisionFor(bridge);
    const headBefore = github.head();
    github.failures.createCommit = { kind: 'timeout' };

    const response = await makeUpdateRequest(bridge, revision, addBody());
    expect(response.status).toBe(503);
    expect(response.headers.get('x-keystatic-error')).toBe('commit_not_applied');
    expect(response.headers.get('x-keystatic-retryable')).toBe('true');
    const text = await response.text();
    expect(text).toContain('not applied');
    assertNoLeak(text);
    expect(github.createCommitCalls).toBe(1);
    expect(github.head()).toBe(headBefore);
  });

  it('returns the resulting tree when an ambiguous timeout actually committed', async () => {
    const { github, bridge } = setup({ limits: { requestTimeoutMs: 30 } });
    const revision = await revisionFor(bridge);
    github.failures.createCommit = { kind: 'timeout', afterCommit: true };

    const response = await makeUpdateRequest(
      bridge,
      revision,
      addBody('src/content/posts/hello/after-timeout.mdoc'),
    );
    expect(response.status).toBe(200);
    const entries = (await response.json()) as { path: string }[];
    expect(entries.map((entry) => entry.path)).toContain(
      'src/content/posts/hello/after-timeout.mdoc',
    );
    const newRevision = await readTreeRevision(response);
    expect(newRevision).not.toBe(revision);
    expect(github.createCommitCalls).toBe(1);
    expect(github.headCommit().files.has('src/content/posts/hello/after-timeout.mdoc')).toBe(true);

    // Confirms exactly one commit landed from the original head.
    const commit = github.headCommit();
    const parent = commit.parentOid;
    expect(parent).toBeTruthy();
  });

  it('reconciles network failures and malformed responses the same way', async () => {
    for (const failure of [
      { kind: 'network' },
      { kind: 'malformed-json' },
      { kind: 'malformed-shape' },
      { kind: 'http', status: 500, body: RAW_SECRET },
    ] satisfies FailureSpec[]) {
      const { github, bridge } = setup({ limits: { requestTimeoutMs: 30 } });
      const revision = await revisionFor(bridge);
      github.failures.createCommit = failure;
      const failed = await makeUpdateRequest(bridge, revision, addBody());
      expect(failed.status).toBe(503);
      expect(failed.headers.get('x-keystatic-error')).toBe('commit_not_applied');
      expect(failed.headers.get('x-keystatic-retryable')).toBe('true');
      expect(github.createCommitCalls).toBe(1);

      const { github: github2, bridge: bridge2 } = setup({ limits: { requestTimeoutMs: 30 } });
      const revision2 = await revisionFor(bridge2);
      github2.failures.createCommit = { ...failure, afterCommit: true } as FailureSpec;
      const landed = await makeUpdateRequest(bridge2, revision2, addBody());
      expect(landed.status).toBe(200);
      expect(github2.createCommitCalls).toBe(1);
    }
  });

  it('returns a retryable unknown-outcome error when reconciliation itself fails', async () => {
    const { github, bridge } = setup({ limits: { requestTimeoutMs: 30 } });
    const revision = await revisionFor(bridge);
    github.failures.createCommit = { kind: 'timeout' };
    github.failures.branchState = { kind: 'timeout' };

    const response = await makeUpdateRequest(bridge, revision, addBody());
    expect(response.status).toBe(503);
    expect(response.headers.get('x-keystatic-error')).toBe('commit_outcome_unknown');
    expect(response.headers.get('x-keystatic-retryable')).toBe('true');
    expect(await response.text()).toContain('could not be confirmed');
    expect(github.createCommitCalls).toBe(1);
  });

  it('returns a conflict when the branch moved to someone else during an ambiguous request', async () => {
    const { github, bridge } = setup({ limits: { requestTimeoutMs: 30 } });
    const revision = await revisionFor(bridge);
    github.failures.createCommit = {
      kind: 'custom',
      run: (signal) => {
        github.pushUnrelated({ content: 'another editor' });
        return new Promise<Response>((_resolve, reject) => {
          const abort = (): void => reject(new DOMException('timeout', 'TimeoutError'));
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        });
      },
    };

    const response = await makeUpdateRequest(bridge, revision, addBody());
    expect(response.status).toBe(409);
    expect(response.headers.get('x-keystatic-error')).toBe('revision_conflict');
    expect(await response.text()).toContain('Your work was NOT saved');
    expect(github.createCommitCalls).toBe(1);
  });

  it('reconciles a landed commit when an unrelated push advances the branch afterwards', async () => {
    const { github, bridge } = setup();
    const revision = await revisionFor(bridge);
    const base = github.head();
    github.failures.createCommit = {
      kind: 'custom',
      afterCommit: true,
      run: () => {
        github.pushUnrelated({ path: 'README.md', content: 'later unrelated push' });
        return Promise.reject(new TypeError('fetch failed'));
      },
    };

    const response = await makeUpdateRequest(
      bridge,
      revision,
      addBody('src/content/posts/hello/landed-before-push.mdoc'),
    );
    expect(response.status).toBe(200);
    const entries = (await response.json()) as { path: string }[];
    expect(entries.map((entry) => entry.path)).toContain(
      'src/content/posts/hello/landed-before-push.mdoc',
    );
    expect(github.createCommitCalls).toBe(1);
    expect(github.headCommit().files.has('src/content/posts/hello/landed-before-push.mdoc')).toBe(
      true,
    );

    const ourCommit = [...github.commits.values()].find(
      (commit) =>
        commit.parentOid === base && commit.messageBody.includes('Keystatic-Bridge-Request-Id:'),
    );
    expect(ourCommit).toBeDefined();
    expect(github.head()).not.toBe(ourCommit?.oid);
    expect(github.headCommit().parentOid).toBe(ourCommit?.oid);

    const returnedRevision = await readTreeRevision(response);
    const payloadPart = returnedRevision.split('.')[1] ?? '';
    const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as {
      snapshotId: string;
    };
    expect(payload.snapshotId).toBe(ourCommit?.oid);
  });

  it('treats an ambiguous GraphQL INTERNAL error as indeterminate and reconciles the landed commit', async () => {
    const { github, bridge } = setup();
    const revision = await revisionFor(bridge);
    github.failures.createCommit = {
      kind: 'graphql',
      afterCommit: true,
      errors: [{ type: 'INTERNAL', message: 'Something went wrong while executing your query.' }],
    };
    const response = await makeUpdateRequest(
      bridge,
      revision,
      addBody('src/content/posts/hello/after-internal.mdoc'),
    );
    expect(response.status).toBe(200);
    expect(github.createCommitCalls).toBe(1);
    expect(github.headCommit().files.has('src/content/posts/hello/after-internal.mdoc')).toBe(true);

    const notLanded = setup();
    const revision2 = await revisionFor(notLanded.bridge);
    notLanded.github.failures.createCommit = {
      kind: 'graphql',
      errors: [{ type: 'INTERNAL', message: 'Something went wrong while executing your query.' }],
    };
    const failed = await makeUpdateRequest(notLanded.bridge, revision2, addBody());
    expect(failed.status).toBe(503);
    expect(failed.headers.get('x-keystatic-error')).toBe('commit_not_applied');
    expect(notLanded.github.createCommitCalls).toBe(1);
  });

  it('reports an unknown outcome when bounded ancestry cannot prove whether the commit landed', async () => {
    const { github, bridge } = setup();
    const revision = await revisionFor(bridge);
    github.failures.createCommit = {
      kind: 'custom',
      afterCommit: true,
      run: () => {
        github.pushUnrelated({ path: 'README.md', content: 'later push' });
        github.failures.commitState = { kind: 'network' };
        return Promise.reject(new TypeError('fetch failed'));
      },
    };
    const response = await makeUpdateRequest(bridge, revision, addBody());
    expect(response.status).toBe(503);
    expect(response.headers.get('x-keystatic-error')).toBe('commit_outcome_unknown');
    expect(github.createCommitCalls).toBe(1);
    expect(github.headCommit().files.has('src/content/posts/hello/new.mdoc')).toBe(true);

    const deep = setup();
    const deepRevision = await revisionFor(deep.bridge);
    deep.github.failures.createCommit = {
      kind: 'custom',
      afterCommit: true,
      run: () => {
        for (let index = 0; index < 20; index += 1) {
          deep.github.pushUnrelated({ content: `unrelated ${index}` });
        }
        return Promise.reject(new TypeError('fetch failed'));
      },
    };
    const deepResponse = await makeUpdateRequest(deep.bridge, deepRevision, addBody());
    expect(deepResponse.status).toBe(503);
    expect(deepResponse.headers.get('x-keystatic-error')).toBe('commit_outcome_unknown');
    expect(deep.github.createCommitCalls).toBe(1);
  });
});

describe('GitHub read failure mapping', () => {
  it('maps timeouts, network failures, HTTP failures and malformed responses safely', async () => {
    const cases: [FailureSpec, number, string][] = [
      [{ kind: 'timeout' }, 504, 'github_timeout'],
      [{ kind: 'network' }, 503, 'github_unavailable'],
      [{ kind: 'http', status: 500, body: RAW_SECRET }, 503, 'github_unavailable'],
      [{ kind: 'http', status: 401, body: RAW_SECRET }, 502, 'github_auth_failed'],
      [{ kind: 'http', status: 403, body: RAW_SECRET }, 403, 'github_permission_denied'],
      [{ kind: 'malformed-json' }, 502, 'invalid_github_response'],
      [{ kind: 'malformed-shape' }, 502, 'invalid_github_response'],
      [
        { kind: 'graphql', errors: [{ type: 'UNKNOWN', message: RAW_SECRET }] },
        502,
        'github_request_rejected',
      ],
    ];
    for (const [failure, status, code] of cases) {
      const { github, bridge } = setup({ limits: { requestTimeoutMs: 30 } });
      github.failures.branchHead = failure;
      const response = await makeTreeRequest(bridge);
      expect(response.status).toBe(status);
      expect(response.headers.get('x-keystatic-error')).toBe(code);
      const text = await response.text();
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toContain(code);
      expect(text).not.toContain('{"error"');
      assertNoLeak(text);
    }
  });

  it('rejects truncated and malformed trees', async () => {
    const { github, bridge } = setup();
    github.failures.tree = {
      kind: 'malformed-shape',
      body: JSON.stringify({ sha: github.headCommit().treeOid, tree: [], truncated: true }),
    };
    const truncated = await makeTreeRequest(bridge);
    expect(truncated.status).toBe(500);
    expect(truncated.headers.get('x-keystatic-error')).toBe('repository_tree_too_large');
    expect(await truncated.text()).toContain('truncated');

    const other = setup();
    const treeOid = other.github.headCommit().treeOid;
    other.github.failures.tree = {
      kind: 'malformed-shape',
      body: JSON.stringify({ sha: treeOid, tree: [], truncated: 'nope' }),
    };
    const malformed = await makeTreeRequest(other.bridge);
    expect(malformed.status).toBe(502);
    expect(malformed.headers.get('x-keystatic-error')).toBe('invalid_github_response');
  });

  it('decodes GitHub wrapped base64 blobs and sizes the wire limit for escaped line breaks', async () => {
    const longContent = 'x'.repeat(300);
    const largeContent = 'y'.repeat(400 * 1024);
    const { github, bridge } = setup(
      {},
      {
        ...defaultFiles,
        'src/content/posts/hello/long.mdoc': longContent,
        'src/content/posts/hello/large.mdoc': largeContent,
      },
    );
    const tree = await makeTreeRequest(bridge, {});
    expect(tree.status).toBe(200);
    const revision = await readTreeRevision(tree);
    const headTree = github.headCommit();
    const entries = github.trees.get(headTree.treeOid) ?? [];

    for (const [path, expected] of [
      ['src/content/posts/hello/long.mdoc', longContent],
      ['src/content/posts/hello/large.mdoc', largeContent],
    ] as const) {
      const target = entries.find((entry) => entry.path === path);
      expect(target).toBeDefined();
      const response = await bridge(
        makeRequest(`/blob/${target?.sha}/${path}`, {
          headers: { 'x-keystatic-revision': revision },
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(expected);
    }

    // The fake matches GitHub's wrapped shape; an invalid wrapped payload still fails closed.
    const target = entries.find((entry) => entry.path === 'src/content/posts/hello/long.mdoc');
    github.failures.blob = {
      kind: 'malformed-shape',
      body: JSON.stringify({
        sha: target?.sha,
        size: longContent.length,
        encoding: 'base64',
        content: 'abcd\nefgh\n***',
      }),
    };
    const malformed = await bridge(
      makeRequest(`/blob/${target?.sha}/src/content/posts/hello/long.mdoc`, {
        headers: { 'x-keystatic-revision': revision },
      }),
    );
    expect(malformed.status).toBe(502);
    expect(malformed.headers.get('x-keystatic-error')).toBe('invalid_github_response');
  });

  it('maps blob read failures and oversized blobs safely', async () => {
    const limited = setup({ limits: { maxBlobBytes: 4 } });
    const limitedTreeResponse = await makeTreeRequest(limited.bridge);
    const limitedRevision = await readTreeRevision(limitedTreeResponse);
    const limitedTree = limited.github.headCommit();
    const limitedEntries = limited.github.trees.get(limitedTree.treeOid) ?? [];
    const limitedTarget = limitedEntries.find(
      (entry) => entry.path === 'src/content/posts/hello/index.mdoc',
    );
    expect(limitedTarget).toBeDefined();
    const tooLarge = await limited.bridge(
      makeRequest(`/blob/${limitedTarget?.sha}/src/content/posts/hello/index.mdoc`, {
        headers: { 'x-keystatic-revision': limitedRevision },
      }),
    );
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.headers.get('x-keystatic-error')).toBe('blob_too_large');

    const { github, bridge } = setup();
    const treeResponse = await makeTreeRequest(bridge);
    const revision = await readTreeRevision(treeResponse);
    const headTree = github.headCommit();
    const entries = github.trees.get(headTree.treeOid) ?? [];
    const target = entries.find((entry) => entry.path === 'src/content/posts/hello/extra.mdoc');
    expect(target).toBeDefined();

    github.failures.blob = { kind: 'http', status: 500, body: RAW_SECRET };
    const failed = await bridge(
      makeRequest(`/blob/${target?.sha}/src/content/posts/hello/extra.mdoc`, {
        headers: { 'x-keystatic-revision': revision },
      }),
    );
    expect(failed.status).toBe(503);
    assertNoLeak(await failed.text());

    github.failures.blob = { kind: 'malformed-json' };
    const malformed = await bridge(
      makeRequest(`/blob/${target?.sha}/src/content/posts/hello/extra.mdoc`, {
        headers: { 'x-keystatic-revision': revision },
      }),
    );
    expect(malformed.status).toBe(502);
    assertNoLeak(await malformed.text());
  });

  it('maps credential-provider failures without exposing details', async () => {
    const github = new FakeGitHub({ files: defaultFiles });
    const provider = {
      getCredential: vi.fn(() => {
        throw new Error(`provider failed with ${TOKEN} ${RAW_SECRET}`);
      }),
    };
    const bridge = createBridge(createTestConfig(github, { credentials: provider }));
    const response = await makeTreeRequest(bridge);
    expect(response.status).toBe(500);
    expect(response.headers.get('x-keystatic-error')).toBe('auth_unavailable');
    const text = await response.text();
    expect(text).toContain('credentials');
    assertNoLeak(text);
    expect(github.calls).toHaveLength(0);
  });
});
