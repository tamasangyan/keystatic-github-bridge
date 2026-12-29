import { TestRepository } from './repo';

/** Standard 1x1 transparent PNG used as the deterministic fixture image. */
export const FIXTURE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

/** Second valid 1x1 PNG (blue) used under a filename containing a space. */
export const SPACE_IMAGE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQqbjzHwAEdAJoYorqwwAAAABJRU5ErkJggg==';

/** Valid 2x2 red PNG used for upload assertions. */
export const UPLOAD_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGO4o6HxH4QZYAwATUwIraFLCzAAAAAASUVORK5CYII=';

export const FIXTURE_SECRET = 'test-only-bridge-stub-secret-not-for-production-0123456789';
export const FIXTURE_BRANCH = 'main';

export function fixturePngBytes(): Uint8Array {
  return new Uint8Array(Buffer.from(FIXTURE_PNG_BASE64, 'base64'));
}

export function spaceImagePngBytes(): Uint8Array {
  return new Uint8Array(Buffer.from(SPACE_IMAGE_PNG_BASE64, 'base64'));
}

export function uploadPngBytes(): Uint8Array {
  return new Uint8Array(Buffer.from(UPLOAD_PNG_BASE64, 'base64'));
}

export function fixtureText(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

export function seedFixtureRepository(): TestRepository {
  const repo = new TestRepository({ branch: FIXTURE_BRANCH });
  const files = new Map<string, Uint8Array>();
  files.set(
    'content/posts/hello-world.json',
    fixtureText(
      JSON.stringify(
        {
          title: 'Hello World',
          summary: 'Original summary',
          cover: '/images/posts/hello-world/cover.png',
        },
        null,
        2
      ) + '\n'
    )
  );
  files.set(
    'content/posts/second-post.json',
    fixtureText(
      JSON.stringify(
        {
          title: 'Second Post',
          summary: 'Second summary',
          cover: '/images/posts/second-post/cover.png',
        },
        null,
        2
      ) + '\n'
    )
  );
  files.set(
    'content/settings.json',
    fixtureText(
      JSON.stringify(
        {
          siteTitle: 'Bridge Demo',
          tagline: 'Original tagline',
        },
        null,
        2
      ) + '\n'
    )
  );
  files.set('public/images/posts/hello-world/cover.png', fixturePngBytes());
  files.set('public/images/posts/hello-world/space name.png', spaceImagePngBytes());
  files.set('public/images/posts/second-post/cover.png', fixturePngBytes());
  files.set('docs/unrelated.txt', fixtureText('Unrelated fixture file.\n'));
  files.set('README.md', fixtureText('# Fixture repository\n'));
  repo.seedInitial(files, 'Seed fixture repository');
  return repo;
}
