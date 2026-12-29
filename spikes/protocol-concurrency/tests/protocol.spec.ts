import { chromium, expect, test } from '@playwright/test';
import type { Browser } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer } from '../server/http-server';
import { ALLOWED_PATHS, startProtocolServer } from './helpers';
import { runProtocolScenario } from './protocol-scenario';

const fixturePath = path.resolve(process.cwd(), 'fixtures', 'protocol', 'observed-flow.json');

test.describe('Stage 1 protocol feasibility with unmodified @keystatic/core@0.6.10 UI', () => {
  test('loads entries/media and performs create, edit, rename, delete, singleton update and image upload through the Fetch bridge stub', async () => {
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
      steps: Array<{ name: string; exchanges: Array<{ path: string }> }>;
      seedCommitOid: string;
    };
    const server = await startProtocolServer();
    expect(server.repo.headOid()).toBe(fixture.seedCommitOid);
    let browser: Browser | null = null;
    try {
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext();
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));

      const live = await runProtocolScenario(page, server);

      // The live wire capture must match the committed fixture byte-for-byte.
      expect(live.steps).toEqual(fixture.steps);

      // All three protocol operations were observed on the wire.
      const paths = server.httpLog.map((exchange) => exchange.path);
      expect(paths).toContain('/api/keystatic/tree');
      expect(paths.some((p) => p.startsWith('/api/keystatic/blob/'))).toBe(true);
      expect(paths).toContain('/api/keystatic/update');

      // URL encoding of media paths with spaces is visible on the wire.
      expect(
        paths.some((p) => p.endsWith('/public/images/posts/hello-world/space%20name.png'))
      ).toBe(true);

      // Repository state after six updates over the seed commit.
      expect(Object.keys(server.repo.listFiles()).sort()).toEqual([
        'README.md',
        'content/posts/brand-new-post.json',
        'content/posts/second-post.json',
        'content/settings.json',
        'docs/unrelated.txt',
        'public/images/posts/hello-world/space name.png',
        'public/images/posts/second-post/cover.png',
      ]);
      const files = server.repo.head().files;
      expect(Buffer.from(files.get('content/posts/brand-new-post.json')!).toString('utf8')).toContain(
        '"summary": "Created from UI"'
      );
      expect(Buffer.from(files.get('content/settings.json')!).toString('utf8')).toContain(
        '"siteTitle": "Bridge Demo Updated"'
      );
      expect(files.has('content/posts/renamed-post.json')).toBe(false);
      expect(files.has('public/images/posts/renamed-post/cover.png')).toBe(false);

      // Chromium/React 19 can emit a benign minified warning on route updates;
      // no other page errors are expected.
      expect(pageErrors.filter((message) => !message.includes('Minified React error #520'))).toEqual([]);
    } finally {
      try {
        if (browser) await browser.close();
      } finally {
        await server.close();
      }
    }
  });

  test('guarded bridge fails closed for the unmodified UI when the browser adapter is absent', async () => {
    const server = await startTestServer({
      mode: 'guarded',
      adapterEnabled: false,
      allowedPathPrefixes: ALLOWED_PATHS,
    });
    let browser: Browser | null = null;
    try {
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(`${server.url}/keystatic/collection/posts/item/hello-world`, {
        waitUntil: 'networkidle',
      });
      // The unmodified UI fetches /tree (and receives the revision header) but
      // has no way to attach it to /blob or /update, so blob reads are rejected.
      await expect(page.getByText(/Could not fetch blob/)).toBeVisible();
      const tree = server.httpLog.find((exchange) => exchange.path === '/api/keystatic/tree');
      expect(tree?.status).toBe(200);
      const blob = server.httpLog.find((exchange) => exchange.path.startsWith('/api/keystatic/blob/'));
      expect(blob?.status).toBe(428);
      expect(server.httpLog.some((exchange) => exchange.path === '/api/keystatic/update')).toBe(false);
    } finally {
      try {
        if (browser) await browser.close();
      } finally {
        await server.close();
      }
    }
  });
});
