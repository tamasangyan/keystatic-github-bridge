import { chromium, expect, test } from '@playwright/test';
import { startBrowserTestServer } from '../server/harness';
import { newTestContext } from './helpers';

test('smoke: unmodified Keystatic UI loads through real bridge and /client', async () => {
  const server = await startBrowserTestServer();
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await newTestContext(browser, server);
    const page = await context.newPage();
    await page.goto(`${server.url}/keystatic/collection/posts/item/hello-world`, {
      waitUntil: 'networkidle',
    });
    await page.getByLabel('Summary').waitFor({ state: 'visible' });
    await expect(page.getByLabel('Summary')).toHaveValue('Original summary');
    expect(await page.evaluate(() => Boolean(window.__ksbClient))).toBe(true);
    await context.close();
  } finally {
    await browser.close();
    await server.close();
  }
});
