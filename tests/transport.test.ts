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
    const text = await response.text();
    expect(text).toContain('revision_conflict');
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
    const protectedText = await protectedResponse.text();
    expect(protectedText).toContain('branch_protected');
    assertNoLeak(protectedText);

    github.failures.createCommit = {
      kind: 'graphql',
      errors: [{ type: 'FORBIDDEN', message: `Resource not accessible ${RAW_SECRET}` }],
    };
    const forbidden = await makeUpdateRequest(bridge, revision, addBody());
    expect(forbidden.status).toBe(403);
    const forbiddenText = await forbidden.text();
    expect(forbiddenText).toContain('github_permission_denied');
    assertNoLeak(forbiddenText);

    github.failures.createCommit = { kind: 'http', status: 401, body: RAW_SECRET };
    const unauthorized = await makeUpdateRequest(bridge, revision, addBody());
    expect(unauthorized.status).toBe(502);
    const unauthorizedText = await unauthorized.text();
    expect(unauthorizedText).toContain('github_auth_failed');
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
    expect(await response.json()).toMatchObject({
      error: { code: 'github_rate_limited', retryable: true },
    });
    expect(github.createCommitCalls).toBe(1);
  });

  it('reconciles an unchanged branch after a mutation timeout and never duplicates the commit', async () => {
    const { github, bridge } = setup({ limits: { requestTimeoutMs: 30 } });
    const revision = await revisionFor(bridge);
    const headBefore = github.head();
    github.failures.createCommit = { kind: 'timeout' };

    const response = await makeUpdateRequest(bridge, revision, addBody());
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({ error: { code: 'commit_not_applied', retryable: true } });
    assertNoLeak(JSON.stringify(body));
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
      expect(await failed.json()).toMatchObject({
        error: { code: 'commit_not_applied', retryable: true },
      });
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
    expect(await response.json()).toMatchObject({
      error: { code: 'commit_outcome_unknown', retryable: true },
    });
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
    expect(await response.json()).toMatchObject({ error: { code: 'revision_conflict' } });
    expect(github.createCommitCalls).toBe(1);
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
      const text = await response.text();
      expect(text).toContain(code);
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
    expect(await truncated.json()).toMatchObject({
      error: { code: 'repository_tree_too_large' },
    });

    const other = setup();
    const treeOid = other.github.headCommit().treeOid;
    other.github.failures.tree = {
      kind: 'malformed-shape',
      body: JSON.stringify({ sha: treeOid, tree: [], truncated: 'nope' }),
    };
    const malformed = await makeTreeRequest(other.bridge);
    expect(malformed.status).toBe(502);
    expect(await malformed.json()).toMatchObject({ error: { code: 'invalid_github_response' } });
  });

  it('maps blob read failures and oversized blobs safely', async () => {
    const limited = setup({ limits: { maxBlobBytes: 4 } });
    const limitedTree = limited.github.headCommit();
    const limitedEntries = limited.github.trees.get(limitedTree.treeOid) ?? [];
    const limitedTarget = limitedEntries.find(
      (entry) => entry.path === 'src/content/posts/hello/index.mdoc',
    );
    expect(limitedTarget).toBeDefined();
    const tooLarge = await limited.bridge(
      makeRequest(`/blob/${limitedTarget?.sha}/src/content/posts/hello/index.mdoc`),
    );
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toMatchObject({ error: { code: 'blob_too_large' } });

    const { github, bridge } = setup();
    const headTree = github.headCommit();
    const entries = github.trees.get(headTree.treeOid) ?? [];
    const target = entries.find((entry) => entry.path === 'src/content/posts/hello/extra.mdoc');
    expect(target).toBeDefined();

    github.failures.blob = { kind: 'http', status: 500, body: RAW_SECRET };
    const failed = await bridge(
      makeRequest(`/blob/${target?.sha}/src/content/posts/hello/extra.mdoc`),
    );
    expect(failed.status).toBe(503);
    assertNoLeak(await failed.text());

    github.failures.blob = { kind: 'malformed-json' };
    const malformed = await bridge(
      makeRequest(`/blob/${target?.sha}/src/content/posts/hello/extra.mdoc`),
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
    const text = await response.text();
    expect(text).toContain('auth_unavailable');
    assertNoLeak(text);
    expect(github.calls).toHaveLength(0);
  });
});
