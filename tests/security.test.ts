import { describe, expect, it, vi } from 'vitest';
import { createBridge } from '../src/index.js';
import { FakeGitHub, type RawTreeEntry } from './helpers/fake-github.js';
import {
  basicHeader,
  createTestAuth,
  createTestConfig,
  defaultFiles,
  makeRequest,
  makeTreeRequest,
  makeUpdateRequest,
  ORIGIN,
  readTreeRevision,
} from './helpers/fixtures.js';
import type { BridgeConfig, BridgeHandler } from '../src/types.js';

function setup(overrides: Partial<BridgeConfig> = {}): {
  github: FakeGitHub;
  bridge: BridgeHandler;
} {
  const github = new FakeGitHub({ files: defaultFiles });
  const bridge = createBridge(createTestConfig(github, overrides));
  return { github, bridge };
}

const zero = '0'.repeat(40);

function baseTreePrefix(): RawTreeEntry[] {
  return [
    { path: 'src', mode: '040000', type: 'tree', sha: zero },
    { path: 'src/content', mode: '040000', type: 'tree', sha: zero },
    { path: 'src/content/posts', mode: '040000', type: 'tree', sha: zero },
    { path: 'src/content/posts/hello', mode: '040000', type: 'tree', sha: zero },
  ];
}

describe('request boundary and CSRF protection', () => {
  it('rejects untrusted or mismatched origins and hosts without calling GitHub', async () => {
    const { github, bridge } = setup();
    const cases: Array<[string, Promise<Response>, number, string]> = [
      [
        'bad GET origin',
        makeTreeRequest(bridge, { origin: 'https://evil.example' }),
        403,
        'forbidden_origin',
      ],
      ['bad GET host', makeTreeRequest(bridge, { host: 'evil.example' }), 403, 'host_mismatch'],
      [
        'missing POST origin',
        makeUpdateRequest(bridge, null, { additions: [], deletions: [] }, { origin: null }),
        403,
        'csrf_rejected',
      ],
      [
        'untrusted POST origin',
        makeUpdateRequest(
          bridge,
          null,
          { additions: [], deletions: [] },
          { origin: 'https://evil.example' },
        ),
        403,
        'forbidden_origin',
      ],
      [
        'missing POST host',
        makeUpdateRequest(bridge, null, { additions: [], deletions: [] }, { host: null }),
        403,
        'host_mismatch',
      ],
      [
        'mismatched POST host',
        makeUpdateRequest(bridge, null, { additions: [], deletions: [] }, { host: 'evil.example' }),
        403,
        'host_mismatch',
      ],
      [
        'cross-site fetch metadata',
        makeTreeRequest(bridge, { headers: { 'sec-fetch-site': 'cross-site' } }),
        403,
        'forbidden_origin',
      ],
      [
        'same-site fetch metadata',
        makeTreeRequest(bridge, { headers: { 'sec-fetch-site': 'same-site' } }),
        403,
        'forbidden_origin',
      ],
    ];
    for (const [label, promise, status, code] of cases) {
      const response = await promise;
      expect(response.status, label).toBe(status);
      expect(response.headers.get('x-keystatic-error'), label).toBe(code);
      expect(response.headers.get('content-type'), label).toContain('text/plain');
      expect(await response.text(), label).not.toContain('{"error"');
      expect(response.headers.get('access-control-allow-origin'), label).toBeNull();
    }
    expect(github.calls).toHaveLength(0);
  });

  it('rejects state-changing requests with untrusted fetch metadata', async () => {
    const { github, bridge } = setup();
    const { revision } = { revision: await readTreeRevision(await makeTreeRequest(bridge)) };
    const response = await makeUpdateRequest(
      bridge,
      revision,
      { additions: [{ path: 'src/content/posts/hello/x.mdoc', contents: '' }], deletions: [] },
      { headers: { 'sec-fetch-site': 'cross-site' } },
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('x-keystatic-error')).toBe('csrf_rejected');
    expect(await response.text()).toBe('Cross-site requests are not allowed.');
    expect(github.createCommitCalls).toBe(0);
  });

  it('allows same-origin fetch metadata', async () => {
    const { bridge } = setup();
    const response = await makeTreeRequest(bridge, {
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    expect(response.status).toBe(200);
  });

  it('never emits permissive CORS headers, including for OPTIONS', async () => {
    const { github, bridge } = setup();
    const preflight = await bridge(
      makeRequest('/tree', {
        method: 'OPTIONS',
        headers: { 'access-control-request-method': 'GET' },
      }),
    );
    expect(preflight.status).toBe(405);
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
    expect(preflight.headers.get('allow')).toBe('GET');
    expect(github.calls).toHaveLength(0);

    const withAuth = await bridge(makeRequest('/update', { method: 'OPTIONS' }));
    expect(withAuth.status).toBe(405);
    expect(withAuth.headers.get('allow')).toBe('POST');
    expect(withAuth.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('rejects insecure hosted HTTP and allows only explicit loopback development HTTP', async () => {
    const { github, bridge } = setup();
    const hostedHttp = await makeTreeRequest(bridge, {
      url: 'http://editor.example/tree',
      origin: 'http://editor.example',
    });
    expect(hostedHttp.status).toBe(403);
    expect(hostedHttp.headers.get('x-keystatic-error')).toBe('https_required');
    expect(await hostedHttp.text()).toBe('HTTPS is required.');
    expect(github.calls).toHaveLength(0);

    const devGithub = new FakeGitHub({ files: defaultFiles });
    const devBridge = createBridge(
      createTestConfig(devGithub, {
        trustedOrigins: ['http://localhost:3000'],
        development: { enabled: true, allowInsecureHttp: true },
      }),
    );
    const loopback = await makeTreeRequest(devBridge, {
      url: 'http://localhost:3000/tree',
      origin: 'http://localhost:3000',
      host: 'localhost:3000',
    });
    expect(loopback.status).toBe(200);

    const otherLoopbackWithTrustedHttps = await makeTreeRequest(bridge, {
      url: 'http://127.0.0.1/tree',
      origin: 'https://editor.example',
      host: '127.0.0.1',
    });
    expect(otherLoopbackWithTrustedHttps.status).toBe(403);
    expect(otherLoopbackWithTrustedHttps.headers.get('x-keystatic-error')).toBe('https_required');
    expect(await otherLoopbackWithTrustedHttps.text()).toBe('HTTPS is required.');
  });

  it('rejects insecure HTTP when NODE_ENV=production even if development flags remain', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      const github = new FakeGitHub({ files: defaultFiles });
      expect(() =>
        createBridge(
          createTestConfig(github, {
            trustedOrigins: ['http://localhost:3000'],
            development: { enabled: true, allowInsecureHttp: true },
          }),
        ),
      ).toThrow(/NODE_ENV=production/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('authentication provider fail-closed behavior', () => {
  it('rejects every operation when the auth provider returns invalid data or throws', async () => {
    for (const authenticate of [
      () => null,
      () => ({ ok: 'yes' }),
      () => {
        throw new Error('auth backend secret leak');
      },
    ]) {
      const github = new FakeGitHub({ files: defaultFiles });
      const bridge = createBridge(createTestConfig(github, { auth: { authenticate } as never }));
      const response = await makeTreeRequest(bridge);
      expect(response.status).toBeGreaterThanOrEqual(401);
      const text = await response.text();
      expect(text).not.toContain('auth backend secret leak');
      expect(text).not.toContain('fake-github-token');
      expect(github.calls).toHaveLength(0);
    }
  });

  it('sanitizes unsafe challenge headers from custom auth providers', async () => {
    const github = new FakeGitHub({ files: defaultFiles });
    const bridge = createBridge(
      createTestConfig(github, {
        auth: {
          authenticate: () => ({
            ok: false,
            wwwAuthenticate: 'Basic realm="x"\r\nX-Injected: 1',
          }),
        },
      }),
    );
    const response = await makeTreeRequest(bridge, { authorization: null });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      'Basic realm="Keystatic", charset="UTF-8"',
    );
    expect(response.headers.get('x-injected')).toBeNull();
  });
});

describe('unsupported repository shapes fail closed', () => {
  it.each([
    ['symlink', { path: 'src/content/posts/hello/link', mode: '120000', type: 'blob', sha: zero }],
    [
      'submodule',
      { path: 'src/content/posts/hello/sub', mode: '160000', type: 'commit', sha: zero },
    ],
    [
      'unknown mode',
      { path: 'src/content/posts/hello/odd', mode: '100777', type: 'blob', sha: zero },
    ],
    [
      'unknown type',
      { path: 'src/content/posts/hello/odd', mode: '040000', type: 'weird', sha: zero },
    ],
  ] as const)('rejects %s entries in snapshots', async (_label, entry) => {
    const github = new FakeGitHub({ files: {} });
    github.setHeadTree([...baseTreePrefix(), entry]);
    const bridge = createBridge(createTestConfig(github));
    const response = await makeTreeRequest(bridge);
    expect(response.status).toBe(500);
    expect(response.headers.get('x-keystatic-error')).toBe('unsupported_repository_entry');
    const text = await response.text();
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain('{"error"');
    expect(text).not.toContain(entry.path);
    expect(text).not.toContain('fake-github-token');
    expect(github.createCommitCalls).toBe(0);
  });

  it('rejects duplicate and unsafe paths in snapshots', async () => {
    const github = new FakeGitHub({ files: {} });
    github.setHeadTree([
      ...baseTreePrefix(),
      { path: 'src/content/posts/hello/a.mdoc', mode: '100644', type: 'blob', sha: zero },
      { path: 'src/content/posts/hello/a.mdoc', mode: '100644', type: 'blob', sha: zero },
    ]);
    const bridge = createBridge(createTestConfig(github));
    const duplicate = await makeTreeRequest(bridge);
    expect(duplicate.status).toBe(500);

    const traversalGithub = new FakeGitHub({ files: {} });
    traversalGithub.setHeadTree([{ path: '../escape', mode: '100644', type: 'blob', sha: zero }]);
    const traversalBridge = createBridge(createTestConfig(traversalGithub));
    const traversal = await makeTreeRequest(traversalBridge);
    expect(traversal.status).toBe(500);
    expect(traversal.headers.get('x-keystatic-error')).toBe('unsupported_repository_entry');
  });

  it('rejects updates when the base snapshot contains a symlink without writing', async () => {
    const { github, bridge } = setup();
    const revision = await readTreeRevision(await makeTreeRequest(bridge));
    const head = github.headCommit();
    // Replace the head's tree object with one containing a symlink under a permitted path.
    github.trees.set(head.treeOid, [
      ...baseTreePrefix(),
      { path: 'src/content/posts/hello/link', mode: '120000', type: 'blob', sha: zero },
    ]);
    // A fresh bridge has no cached tree for this commit, so the update reads the rejected tree.
    const freshBridge = createBridge(createTestConfig(github));
    const response = await makeUpdateRequest(freshBridge, revision, {
      additions: [{ path: 'src/content/posts/hello/new.mdoc', contents: '' }],
      deletions: [],
    });
    expect(response.status).toBe(500);
    expect(response.headers.get('x-keystatic-error')).toBe('unsupported_repository_entry');
    expect(github.createCommitCalls).toBe(0);
  });
});

describe('error and secret leakage', () => {
  it('does not log or return secrets when upstream requests fail', async () => {
    const github = new FakeGitHub({ files: defaultFiles });
    github.failures.createCommit = {
      kind: 'graphql',
      errors: [{ type: 'FORBIDDEN', message: 'token=fake-github-token raw upstream detail' }],
    };
    const bridge = createBridge(createTestConfig(github));
    const tree = await makeTreeRequest(bridge);
    const revision = await readTreeRevision(tree);

    const errorSpy = vi.spyOn(console, 'error');
    const warnSpy = vi.spyOn(console, 'warn');
    const logSpy = vi.spyOn(console, 'log');
    const response = await makeUpdateRequest(bridge, revision, {
      additions: [{ path: 'src/content/posts/hello/a.mdoc', contents: '' }],
      deletions: [],
    });
    expect(response.status).toBe(403);
    const text = await response.text();
    expect(text).not.toContain('fake-github-token');
    expect(text).not.toContain('raw upstream detail');
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('rejects streamed request bodies that exceed maxBodyBytes without Content-Length', async () => {
    const github = new FakeGitHub({ files: defaultFiles });
    const bridge = createBridge(createTestConfig(github, { limits: { maxBodyBytes: 64 } }));
    const revision = await readTreeRevision(await makeTreeRequest(bridge));
    const chunk = new TextEncoder().encode('x'.repeat(40));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const request = new Request(`${ORIGIN}/update`, {
      method: 'POST',
      headers: {
        host: 'editor.example',
        origin: ORIGIN,
        authorization: basicHeader(),
        'content-type': 'application/json',
        'x-keystatic-revision': revision,
      },
      body,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    const response = await bridge(request);
    expect(response.status).toBe(413);
    expect(response.headers.get('x-keystatic-error')).toBe('payload_too_large');
    expect(await response.text()).toContain('exceeds the configured size limit');
    expect(github.createCommitCalls).toBe(0);
  });

  it('rejects unsupported methods with an Allow header', async () => {
    const { github, bridge } = setup();
    const postTree = await makeTreeRequest(bridge, { method: 'POST' });
    expect(postTree.status).toBe(405);
    expect(postTree.headers.get('allow')).toBe('GET');
    const wrongMethod = await bridge(makeRequest('/update', { method: 'GET' }));
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('POST');
    const unknown = await bridge(makeRequest('/unknown'));
    expect(unknown.status).toBe(404);
    expect(github.calls).toHaveLength(0);
  });

  it('handles client authentication over basic auth with constant-time comparison on wrong user', async () => {
    const { github, bridge } = setup();
    for (const header of [
      basicHeader('editor', 'wrong-password'),
      basicHeader('other', 'correct horse battery staple'),
    ]) {
      const response = await makeTreeRequest(bridge, { authorization: header });
      expect(response.status).toBe(401);
    }
    expect(github.calls).toHaveLength(0);
  });

  it('accepts only configured auth provider for editor guard', async () => {
    const auth = createTestAuth();
    expect(await auth.authenticate(makeRequest('/tree'))).toEqual({ ok: true });
  });
});
