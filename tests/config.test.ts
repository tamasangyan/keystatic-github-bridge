import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridge, BridgeConfigError, REVISION_SECRET } from './helpers/public.js';
import { createTestAuth, ORIGIN, schemaA } from './helpers/fixtures.js';
import { createFakeCredentialProvider } from '../src/testing.js';
import { FakeGitHub } from './helpers/fake-github.js';
import type { BridgeConfig } from '../src/types.js';

function validConfig(github: FakeGitHub): BridgeConfig {
  return {
    keystatic: schemaA,
    github: {
      repository: `${github.owner}/${github.name}`,
      branch: github.branch,
      fetch: github.fetch,
    },
    credentials: createFakeCredentialProvider(),
    auth: createTestAuth(),
    trustedOrigins: [ORIGIN],
    revisionSigningSecret: REVISION_SECRET,
  };
}

describe('createBridge config validation', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('creates a standard Fetch handler for a valid GitHub config', async () => {
    const github = new FakeGitHub();
    const bridge = createBridge(validConfig(github));
    expect(typeof bridge).toBe('function');
    const response = await bridge(
      new Request(`${ORIGIN}/tree`, {
        headers: {
          host: 'editor.example',
          authorization: `Basic ${Buffer.from('editor:correct horse battery staple').toString('base64')}`,
        },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('x-keystatic-revision')).toBeTruthy();
  });

  it('requires github configuration unless explicit development filesystem mode is set', () => {
    const github = new FakeGitHub();
    const config: Record<string, unknown> = { ...validConfig(github) };
    delete config.github;
    expect(() => createBridge(config as unknown as BridgeConfig)).toThrow(
      /github.*required|required.*github/i,
    );
  });

  it.each([
    'repository',
    'branch',
    'credentials',
    'auth',
    'trustedOrigins',
    'revisionSigningSecret',
    'keystatic',
    'github',
  ] as const)('fails closed when %s is missing', (field) => {
    const github = new FakeGitHub();
    const config: Record<string, unknown> = { ...validConfig(github) };
    if (field === 'repository' || field === 'branch') {
      const githubConfig = { ...(config.github as Record<string, unknown>) };
      delete githubConfig[field];
      config.github = githubConfig;
    } else {
      delete config[field];
    }
    expect(() => createBridge(config as unknown as BridgeConfig)).toThrow(BridgeConfigError);
  });

  it('validates repository coordinates and branch names', () => {
    const github = new FakeGitHub();
    const config = validConfig(github);
    for (const repository of [
      '',
      'single',
      'a/b/c',
      '../x',
      'owner/..',
      'owner/name space',
      null,
    ]) {
      expect(() =>
        createBridge({ ...config, github: { repository: repository as string, branch: 'main' } }),
      ).toThrow(BridgeConfigError);
    }
    for (const repository of [
      { owner: '', name: 'x' },
      { owner: 'x', name: '' },
      { owner: 'x', name: '../y' },
      { owner: 'x', name: 'y' },
      { owner: 'x', name: 'y', extra: true },
    ]) {
      const shouldThrow =
        repository.owner === '' ||
        repository.name === '' ||
        repository.name === '../y' ||
        'extra' in repository;
      if (shouldThrow) {
        expect(() =>
          createBridge({
            ...config,
            github: { repository: repository as never, branch: 'main' },
          }),
        ).toThrow(BridgeConfigError);
      } else {
        expect(() =>
          createBridge({ ...config, github: { repository, branch: 'main' } }),
        ).not.toThrow();
      }
    }
    for (const branch of [
      '',
      'feature/ok',
      'a..b',
      'bad branch',
      'bad~branch',
      'x.lock',
      '/main',
      'main/',
    ]) {
      const shouldThrow =
        branch === '' ||
        branch === 'a..b' ||
        branch === 'bad branch' ||
        branch === 'bad~branch' ||
        branch === 'x.lock' ||
        branch === '/main' ||
        branch === 'main/';
      if (shouldThrow) {
        expect(() =>
          createBridge({ ...config, github: { repository: 'acme/content', branch } }),
        ).toThrow(BridgeConfigError);
      } else {
        expect(() =>
          createBridge({ ...config, github: { repository: 'acme/content', branch } }),
        ).not.toThrow();
      }
    }
  });

  it('validates credentials provider shape', () => {
    const github = new FakeGitHub();
    const config = validConfig(github);
    for (const credentials of [undefined, null, {}, { getCredential: 'yes' }, () => {}]) {
      expect(() => createBridge({ ...config, credentials: credentials as never })).toThrow(
        BridgeConfigError,
      );
    }
  });

  it('validates auth provider shape', () => {
    const github = new FakeGitHub();
    const config = validConfig(github);
    for (const auth of [undefined, null, {}, { authenticate: 'yes' }]) {
      expect(() => createBridge({ ...config, auth: auth as never })).toThrow(BridgeConfigError);
    }
  });

  it('validates limit overrides and never allows disabling limits', () => {
    const github = new FakeGitHub();
    const config = validConfig(github);
    for (const limits of [
      null,
      'limits',
      [],
      { maxBodyBytes: 0 },
      { maxBodyBytes: -1 },
      { maxBlobBytes: 1.5 },
      { maxTotalDecodedBytes: Number.POSITIVE_INFINITY },
      { maxUpdateFiles: Number.NaN },
      { maxPathBytes: '100' },
      { unbounded: 1 },
    ]) {
      expect(() => createBridge({ ...config, limits: limits as never })).toThrow(BridgeConfigError);
    }
    expect(() =>
      createBridge({ ...config, limits: { maxBlobBytes: 1024, maxUpdateFiles: 5 } }),
    ).not.toThrow();
  });

  it('validates trusted origins strictly', () => {
    const github = new FakeGitHub();
    const config = validConfig(github);
    for (const trustedOrigins of [
      [],
      'https://editor.example',
      ['*'],
      ['https://editor.example/path'],
      ['https://user:pass@editor.example'],
      ['https://editor.example?x=1'],
      ['https://editor.example#x'],
      ['http://editor.example'],
      ['ftp://editor.example'],
      ['not a url'],
      [42],
    ]) {
      expect(() => createBridge({ ...config, trustedOrigins: trustedOrigins as never })).toThrow(
        BridgeConfigError,
      );
    }
    expect(() =>
      createBridge({
        ...config,
        trustedOrigins: ['https://editor.example', 'https://editor.example:8443'],
      }),
    ).not.toThrow();
  });

  it('requires https for apiBaseUrl unless loopback dev exception is explicit', () => {
    const github = new FakeGitHub();
    const config = validConfig(github);
    expect(() =>
      createBridge({
        ...config,
        github: { repository: 'acme/content', branch: 'main', apiBaseUrl: 'http://api.github.com' },
      }),
    ).toThrow(/https/);
    expect(() =>
      createBridge({
        ...config,
        github: {
          repository: 'acme/content',
          branch: 'main',
          apiBaseUrl: 'https://api.github.com/prefix',
        },
      }),
    ).toThrow(BridgeConfigError);
    expect(() =>
      createBridge({
        ...config,
        github: { repository: 'acme/content', branch: 'main', apiBaseUrl: 'https://gh.example' },
      }),
    ).not.toThrow();
  });

  it('requires a strong revision signing secret and does not echo it', () => {
    const github = new FakeGitHub();
    const config = validConfig(github);
    for (const secret of [undefined, '', 'short', 'x'.repeat(31), 123]) {
      let message = '';
      try {
        createBridge({ ...config, revisionSigningSecret: secret as never });
      } catch (error) {
        expect(error).toBeInstanceOf(BridgeConfigError);
        message = (error as Error).message;
      }
      expect(message).not.toContain('short');
      expect(message).not.toContain('x'.repeat(31));
    }
    expect(() => createBridge({ ...config, revisionSigningSecret: 'x'.repeat(32) })).not.toThrow();
  });

  it('rejects unknown top-level options and invalid basePath', () => {
    const github = new FakeGitHub();
    const config = validConfig(github);
    expect(() => createBridge({ ...config, unknownOption: true } as never)).toThrow(
      BridgeConfigError,
    );
    for (const basePath of ['api/keystatic', '/api/keystatic/', '/api//keystatic', '/../x', 42]) {
      expect(() => createBridge({ ...config, basePath: basePath as never })).toThrow(
        BridgeConfigError,
      );
    }
    expect(() => createBridge({ ...config, basePath: '/api/keystatic' })).not.toThrow();
    expect(() => createBridge({ ...config, basePath: '' })).not.toThrow();
  });

  describe('development configuration', () => {
    it('rejects development config when NODE_ENV=production', () => {
      vi.stubEnv('NODE_ENV', 'production');
      const github = new FakeGitHub();
      const config = validConfig(github);
      expect(() =>
        createBridge({
          ...config,
          development: { enabled: true, allowInsecureHttp: true },
        }),
      ).toThrow(/NODE_ENV=production/);
    });

    it('requires enabled: true and explicit filesystem root when configuring filesystem mode', () => {
      const github = new FakeGitHub();
      const config = validConfig(github);
      expect(() => createBridge({ ...config, development: {} as never })).toThrow(
        BridgeConfigError,
      );
      expect(() => createBridge({ ...config, development: { enabled: false } as never })).toThrow(
        BridgeConfigError,
      );
      expect(() =>
        createBridge({ ...config, development: { enabled: true, filesystemRoot: 'relative' } }),
      ).toThrow(BridgeConfigError);

      const dir = mkdtempSync(join(tmpdir(), 'bridge-config-'));
      try {
        expect(() =>
          createBridge({
            ...config,
            development: { enabled: true, filesystemRoot: dir },
          }),
        ).toThrow(/not both/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('allows loopback http only with explicit development exception', () => {
      const github = new FakeGitHub();
      const config = validConfig(github);
      expect(() =>
        createBridge({
          ...config,
          trustedOrigins: ['http://localhost:3000'],
          development: { enabled: true, allowInsecureHttp: true },
        }),
      ).not.toThrow();
      expect(() =>
        createBridge({
          ...config,
          trustedOrigins: ['http://edge.example'],
          development: { enabled: true, allowInsecureHttp: true },
        }),
      ).toThrow(BridgeConfigError);
      expect(() =>
        createBridge({
          ...config,
          trustedOrigins: ['http://localhost:3000'],
          development: { enabled: true },
        }),
      ).toThrow(BridgeConfigError);
    });

    it('validates filesystem root in explicit development filesystem mode', () => {
      const makeConfig = (root: string): BridgeConfig => ({
        keystatic: schemaA,
        auth: createTestAuth(),
        trustedOrigins: ['http://localhost:3000'],
        revisionSigningSecret: REVISION_SECRET,
        development: { enabled: true, allowInsecureHttp: true, filesystemRoot: root },
      });

      expect(() => createBridge(makeConfig('relative'))).toThrow(BridgeConfigError);
      const dir = mkdtempSync(join(tmpdir(), 'bridge-fs-'));
      const link = `${dir}-link`;
      try {
        writeFileSync(join(dir, 'file.txt'), 'x');
        expect(() => createBridge(makeConfig(dir))).not.toThrow();

        mkdirSync(join(dir, 'nested'));
        const missing = join(dir, 'missing');
        expect(() => createBridge(makeConfig(missing))).toThrow(/filesystemRoot/);

        symlinkSync(dir, link, 'junction');
        expect(() => createBridge(makeConfig(link))).toThrow(/symlink|real directory/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
        try {
          rmSync(link, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    });

    it('does not leak secrets in config errors', () => {
      const github = new FakeGitHub();
      try {
        createBridge({
          ...validConfig(github),
          trustedOrigins: ['https://user:supersecret@editor.example'],
        });
      } catch (error) {
        expect((error as Error).message).not.toContain('supersecret');
      }
      try {
        createBridge({
          ...validConfig(github),
          github: {
            repository: 'acme/content',
            branch: 'main',
            fetch: 'supersecret-token' as never,
          },
        });
      } catch (error) {
        expect((error as Error).message).not.toContain('supersecret-token');
      }
    });
  });
});
