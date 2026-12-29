import { describe, expect, it } from 'vitest';
import { createPathAuthorizer } from '../src/internal/schema-authorizer.js';
import { BridgeConfigError } from '../src/internal/errors.js';
import { schemaA, schemaB } from './helpers/fixtures.js';

describe('schema path authorization', () => {
  describe('shape A: index collection, singleton and explicit media directories', () => {
    const authorizer = createPathAuthorizer(schemaA, 512);

    it.each([
      'src/content/posts/hello/index.mdoc',
      'src/content/posts/hello/extra.mdoc',
      'src/content/posts/hello/cover.png',
      'src/content/posts/hello/assets/deep/file.bin',
      'public/images/posts/hello/hero.png',
      'public/images/covers/hello/cover.jpg',
      'src/content/settings/index.json',
    ])('permits %s', (path) => {
      expect(authorizer.isAllowed(path)).toBe(true);
    });

    it.each([
      'README.md',
      'secrets/private.txt',
      'src/content/pages/hello/index.mdoc',
      'src/content/posts/index.mdoc',
      'src/content/posts/README.md',
      'src/content/posts/hello/../../secret',
      'public/images/other/hero.png',
      'public/images',
      'src/content/settings-other/index.json',
      'src/content/settings/logo.png',
      'package.json',
    ])('denies %s', (path) => {
      expect(authorizer.isAllowed(path)).toBe(false);
    });
  });

  describe('shape B: ** outer collection, nested/conditional fields and outer singleton', () => {
    const authorizer = createPathAuthorizer(schemaB, 512);

    it.each([
      'content/docs/guide.json',
      'content/docs/guide/intro.json',
      'content/docs/guide/intro/file.md',
      'content/docs/guide/intro/assets/image.png',
      'public/docs-media/guide/image.png',
      'public/docs-media/nested/item/image.png',
      'public/conditional-media/image.png',
      'content/home.yaml',
      'content/home/logo.png',
      'public/home-media/logo.png',
      'public/home-media/nested/logo.png',
    ])('permits %s', (path) => {
      expect(authorizer.isAllowed(path)).toBe(true);
    });

    it.each([
      'content/docs/README.md',
      'content/docs/guide.txt',
      'content/other/guide.json',
      'content/docs/guide/../../secret',
      'public/other/image.png',
      'public/home-media',
      'content/home/../home.yaml',
    ])('denies %s', (path) => {
      expect(authorizer.isAllowed(path)).toBe(false);
    });
  });

  describe('unsupported and ambiguous schema shapes fail closed', () => {
    const base = () => ({
      storage: { kind: 'local' },
      collections: {
        posts: {
          path: 'src/content/posts/*/',
          format: 'yaml',
          schema: { title: { kind: 'form' } },
        },
      },
    });

    it('requires local storage', () => {
      expect(() => createPathAuthorizer({ ...base(), storage: { kind: 'github' } }, 512)).toThrow(
        BridgeConfigError,
      );
      expect(() => createPathAuthorizer({ ...base(), storage: { kind: 'cloud' } }, 512)).toThrow(
        BridgeConfigError,
      );
    });

    it('rejects pathPrefix in local storage', () => {
      expect(() =>
        createPathAuthorizer({ ...base(), storage: { kind: 'local', pathPrefix: 'site' } }, 512),
      ).toThrow(/pathPrefix/);
    });

    it('rejects empty schemas', () => {
      expect(() => createPathAuthorizer({ storage: { kind: 'local' } }, 512)).toThrow(
        BridgeConfigError,
      );
      expect(() =>
        createPathAuthorizer({ storage: { kind: 'local' }, collections: {}, singletons: {} }, 512),
      ).toThrow(BridgeConfigError);
    });

    it.each([
      'src/content/posts',
      'src/content/posts/',
      'src/content/posts/*/*/',
      'src/content/posts/post*',
      'src/content/posts/[a]/',
      'src/content/**/suffix/',
      '/src/content/posts/*/',
      'src/content/../posts/*/',
      'src/content\\posts/*/',
      'src/content/%2e%2e/*/',
      'src/.git/*/',
      '*/',
    ])('rejects unsupported collection path %j', (path) => {
      expect(() =>
        createPathAuthorizer(
          {
            storage: { kind: 'local' },
            collections: { posts: { path, format: 'yaml', schema: { title: { kind: 'form' } } } },
          },
          512,
        ),
      ).toThrow(BridgeConfigError);
    });

    it.each([
      {
        schema: { title: { kind: 'unknown' } },
      },
      {
        schema: { title: { kind: 'form', formKind: 'mystery' } },
      },
      {
        schema: { image: { kind: 'form', formKind: 'asset', directory: '../outside' } },
      },
      {
        schema: { image: { kind: 'form', formKind: 'asset', directory: '/absolute' } },
      },
      {
        schema: {
          body: {
            kind: 'form',
            formKind: 'content',
            directories: ['public/images', 'public/../escape'],
          },
        },
      },
      {
        schema: { image: { kind: 'form', formKind: 'asset', directory: 'src/.git' } },
      },
    ])('rejects unsupported field shapes %#', ({ schema }) => {
      expect(() =>
        createPathAuthorizer(
          {
            storage: { kind: 'local' },
            collections: { posts: { path: 'src/posts/*/', format: 'yaml', schema } },
          },
          512,
        ),
      ).toThrow(BridgeConfigError);
    });

    it('rejects invalid formats and contentField targets', () => {
      for (const format of [
        'toml',
        { data: 'xml' },
        { contentField: 'missing' },
        { contentField: 'title' },
        { contentField: [] },
        { contentField: 'body', extra: true },
      ]) {
        expect(() =>
          createPathAuthorizer(
            {
              storage: { kind: 'local' },
              collections: {
                posts: { path: 'src/posts/*/', format, schema: { title: { kind: 'form' } } },
              },
            },
            512,
          ),
        ).toThrow(BridgeConfigError);
      }
    });

    it('resolves contentField through nested objects and conditionals', () => {
      expect(() =>
        createPathAuthorizer(
          {
            storage: { kind: 'local' },
            collections: {
              posts: {
                path: 'src/posts/*/',
                format: { contentField: ['nested', 'value', 'body'] },
                schema: {
                  nested: {
                    kind: 'conditional',
                    values: {
                      a: {
                        kind: 'object',
                        fields: {
                          body: { kind: 'form', formKind: 'content', contentExtension: '.mdoc' },
                        },
                      },
                      b: {
                        kind: 'object',
                        fields: {
                          body: { kind: 'form', formKind: 'content', contentExtension: '.md' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          512,
        ),
      ).toThrow(/conflicting content extensions/);
    });

    it('rejects overlapping content and media locations', () => {
      const overlapping = (collectionPath: string, mediaDir: string) => ({
        storage: { kind: 'local' },
        collections: {
          posts: {
            path: collectionPath,
            format: 'yaml',
            schema: {
              image: { kind: 'form', formKind: 'asset', directory: mediaDir },
            },
          },
        },
      });
      expect(() =>
        createPathAuthorizer(overlapping('src/posts/*/', 'src/posts/images'), 512),
      ).toThrow(/overlapping/);
      expect(() => createPathAuthorizer(overlapping('src/posts/*/', 'src'), 512)).toThrow(
        /overlapping/,
      );
      expect(() =>
        createPathAuthorizer(overlapping('src/posts/*/', 'src/content/posts-other'), 512),
      ).not.toThrow();
    });

    it('rejects overlapping collections and singletons', () => {
      expect(() =>
        createPathAuthorizer(
          {
            storage: { kind: 'local' },
            collections: {
              a: { path: 'src/content/*/', format: 'yaml', schema: { title: { kind: 'form' } } },
              b: {
                path: 'src/content/pages/*/',
                format: 'yaml',
                schema: { title: { kind: 'form' } },
              },
            },
          },
          512,
        ),
      ).toThrow(/overlapping/);
      expect(() =>
        createPathAuthorizer(
          {
            storage: { kind: 'local' },
            collections: {
              posts: {
                path: 'src/content/*/',
                format: 'yaml',
                schema: { title: { kind: 'form' } },
              },
            },
            singletons: {
              settings: {
                path: 'src/content/settings/',
                format: 'yaml',
                schema: { title: { kind: 'form' } },
              },
            },
          },
          512,
        ),
      ).toThrow(/overlapping/);
    });

    it('rejects cyclic schemas', () => {
      const cyclic: Record<string, unknown> = { kind: 'object' };
      cyclic.fields = { self: cyclic };
      expect(() =>
        createPathAuthorizer(
          {
            storage: { kind: 'local' },
            collections: {
              posts: { path: 'src/posts/*/', format: 'yaml', schema: { nested: cyclic } },
            },
          },
          512,
        ),
      ).toThrow(/cyclic/);
    });

    it('supports outer collection with suffix', () => {
      const authorizer = createPathAuthorizer(
        {
          storage: { kind: 'local' },
          collections: {
            posts: {
              path: 'src/content/posts/*/en/',
              format: 'yaml',
              schema: {
                image: { kind: 'form', formKind: 'asset', directory: 'public/posts-media' },
              },
            },
          },
        },
        512,
      );
      expect(authorizer.isAllowed('src/content/posts/hello/en/index.yaml')).toBe(true);
      expect(authorizer.isAllowed('src/content/posts/hello/en/image.png')).toBe(false);
      expect(authorizer.isAllowed('public/posts-media/x.png')).toBe(true);
      expect(authorizer.isAllowed('src/content/posts/hello/other/index.yaml')).toBe(false);
      expect(authorizer.isAllowed('src/content/posts/hello/index.yaml')).toBe(false);
    });

    it('supports outer collection suffix without trailing slash', () => {
      const authorizer = createPathAuthorizer(
        {
          storage: { kind: 'local' },
          collections: {
            posts: {
              path: 'src/content/posts/*/en',
              format: 'yaml',
              schema: { title: { kind: 'form' } },
            },
          },
        },
        512,
      );
      expect(authorizer.isAllowed('src/content/posts/hello/en.yaml')).toBe(true);
      expect(authorizer.isAllowed('src/content/posts/hello/en/image.png')).toBe(false);
      expect(authorizer.isAllowed('src/content/posts/hello/en')).toBe(false);
    });

    it('supports singleton outer layout data and co-located files only when the schema needs them', () => {
      const authorizer = createPathAuthorizer(
        {
          storage: { kind: 'local' },
          singletons: {
            home: { path: 'home', format: 'yaml', schema: { title: { kind: 'form' } } },
          },
        },
        512,
      );
      expect(authorizer.isAllowed('home.yaml')).toBe(true);
      expect(authorizer.isAllowed('home/image.png')).toBe(false);
      expect(authorizer.isAllowed('home')).toBe(false);

      const colocatedAuthorizer = createPathAuthorizer(
        {
          storage: { kind: 'local' },
          singletons: {
            home: {
              path: 'home',
              format: 'yaml',
              schema: {
                image: { kind: 'form', formKind: 'asset' },
                body: { kind: 'form', formKind: 'content', contentExtension: '.mdoc' },
              },
            },
          },
        },
        512,
      );
      expect(colocatedAuthorizer.isAllowed('home.yaml')).toBe(true);
      expect(colocatedAuthorizer.isAllowed('home/image.png')).toBe(true);
      expect(colocatedAuthorizer.isAllowed('home')).toBe(false);

      const defaultAuthorizer = createPathAuthorizer(
        {
          storage: { kind: 'local' },
          singletons: { home: { format: 'yaml', schema: { title: { kind: 'form' } } } },
        },
        512,
      );
      expect(defaultAuthorizer.isAllowed('home/index.yaml')).toBe(true);
      expect(defaultAuthorizer.isAllowed('home/private.js')).toBe(false);
      expect(defaultAuthorizer.isAllowed('home.yaml')).toBe(false);
    });

    it('grants unrelated sibling paths only when a field stores co-located files', () => {
      const config = {
        storage: { kind: 'local' },
        collections: {
          posts: {
            path: 'content/posts/*',
            format: 'json',
            schema: {
              title: { kind: 'form', formKind: 'slug' },
              summary: { kind: 'form' },
              cover: {
                kind: 'form',
                formKind: 'asset',
                directory: 'public/images/posts',
              },
            },
          },
        },
        singletons: {
          settings: {
            path: 'content/settings',
            format: 'json',
            schema: { siteTitle: { kind: 'form' }, tagline: { kind: 'form' } },
          },
        },
      };
      const authorizer = createPathAuthorizer(config, 512);
      expect(authorizer.isAllowed('content/posts/hello-world.json')).toBe(true);
      expect(authorizer.isAllowed('public/images/posts/hello-world/cover.png')).toBe(true);
      expect(authorizer.isAllowed('content/settings.json')).toBe(true);
      expect(authorizer.isAllowed('content/settings/private.js')).toBe(false);
      expect(authorizer.isAllowed('content/posts/metadata/build.js')).toBe(false);
      expect(authorizer.isAllowed('content/posts/hello-world/private.js')).toBe(false);
    });
  });
});
