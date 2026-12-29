import { describe, expect, it } from 'vitest';
import { draftKeyFromLocation, installKeystaticBridgeClient } from '../src/client.js';

describe('client browser boundary', () => {
  it('derives Keystatic 0.6.10 draft keys from local-mode routes', () => {
    expect(
      draftKeyFromLocation({
        pathname: '/keystatic/collection/posts/item/hello-world',
        search: '',
      }),
    ).toEqual(['collection', 'posts', 'hello-world']);
    expect(
      draftKeyFromLocation({
        pathname: '/keystatic/collection/posts/item/hello%20world/',
        search: '',
      }),
    ).toEqual(['collection', 'posts', 'hello world']);
    expect(
      draftKeyFromLocation({
        pathname: '/keystatic/collection/posts/create',
        search: '',
      }),
    ).toEqual(['collection-create', 'posts']);
    expect(
      draftKeyFromLocation({
        pathname: '/keystatic/collection/posts/create',
        search: '?duplicate=hello-world',
      }),
    ).toEqual(['collection-create', 'posts', 'hello-world']);
    expect(
      draftKeyFromLocation({
        pathname: '/keystatic/singleton/settings',
        search: '',
      }),
    ).toEqual(['singleton', 'settings']);
  });

  it('returns null for routes that are not draft editors', () => {
    for (const pathname of [
      '/',
      '/keystatic',
      '/keystatic/collection/posts',
      '/keystatic/collection/posts/item',
      '/keystatic/singleton',
      '/keystatic/other',
      '/other/collection/posts/item/hello-world',
    ]) {
      expect(draftKeyFromLocation({ pathname, search: '' })).toBeNull();
    }
  });

  it('refuses to install outside an editor browser window', async () => {
    await expect(installKeystaticBridgeClient()).rejects.toThrow(/editor-only browser/);
  });
});
