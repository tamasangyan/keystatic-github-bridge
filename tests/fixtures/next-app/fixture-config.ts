// @ts-nocheck -- fixture is typechecked by its own Next.js tsconfig during `next build`.
import { resolve } from 'node:path';
import { createBasicAuth } from 'keystatic-github-bridge/auth';
import type { BridgeConfig, KeystaticConfigLike } from 'keystatic-github-bridge';

const ORIGIN = 'https://editor.example';
const USERNAME = 'editor';
const PASSWORD = 'correct horse battery staple';
const REVISION_SECRET = 'revision-signing-secret-at-least-32-bytes-long';

const schema: KeystaticConfigLike = {
  storage: { kind: 'local' },
  collections: {
    posts: {
      label: 'Posts',
      path: 'src/content/posts/*/',
      format: { data: 'yaml', contentField: 'content' },
      schema: {
        title: { kind: 'form' },
        slug: { kind: 'form', formKind: 'slug' },
        content: {
          kind: 'form',
          formKind: 'content',
          contentExtension: '.mdoc',
          directories: ['public/images/posts'],
        },
        cover: { kind: 'form', formKind: 'asset', directory: 'public/images/covers' },
      },
    },
  },
  singletons: {
    settings: {
      label: 'Settings',
      path: 'src/content/settings/',
      format: 'json',
      schema: {
        title: { kind: 'form' },
      },
    },
  },
};

export function createFixtureBridgeConfig(): BridgeConfig {
  const testRoot = process.env.KEYSTATIC_BRIDGE_TEST_ROOT;
  const auth = createBasicAuth({ username: USERNAME, password: PASSWORD });
  if (testRoot !== undefined && testRoot.length > 0) {
    return {
      keystatic: schema,
      auth,
      trustedOrigins: [ORIGIN],
      revisionSigningSecret: REVISION_SECRET,
      development: { enabled: true, filesystemRoot: testRoot },
    };
  }
  return {
    keystatic: schema,
    github: {
      repository: 'acme/content',
      branch: 'main',
      apiBaseUrl: 'https://api.github.com',
      fetch: async () => new Response('{"message":"unconfigured"}', { status: 503 }),
    },
    credentials: {
      getCredential: () => ({ token: 'fixture-token' }),
    },
    auth,
    trustedOrigins: [ORIGIN],
    revisionSigningSecret: REVISION_SECRET,
    development:
      process.env.NODE_ENV === 'development'
        ? { enabled: true, filesystemRoot: resolve(process.cwd(), 'content-repo') }
        : undefined,
  } as BridgeConfig;
}
