import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { HttpExchange, TestServer } from '../server/http-server';
import { UPLOAD_PNG_BASE64 } from '../server/fixtures';
import {
  latestUpdateExchange,
  openCreate,
  openEntry,
  openSingleton,
  parseUpdatePayload,
  updateExchanges,
  waitUntil,
} from './helpers';

export interface ScenarioStep {
  name: string;
  exchanges: HttpExchange[];
}

export interface ProtocolScenarioResult {
  steps: ScenarioStep[];
}

async function waitForSaveUiSettled(page: Page): Promise<void> {
  await waitUntil(
    async () => !(await page.locator('body').innerText()).includes('Unsaved'),
    { message: 'Unsaved badge did not clear after save' }
  );
  await page.waitForTimeout(150);
}

async function clickUpdateAndWait(
  page: Page,
  server: TestServer,
  buttonName: string
): Promise<HttpExchange> {
  const before = updateExchanges(server).length;
  await page.getByRole('button', { name: buttonName, exact: true }).click();
  await waitUntil(() => updateExchanges(server).length > before, {
    message: `${buttonName} did not send POST /api/keystatic/update`,
  });
  return latestUpdateExchange(server);
}

/**
 * Drives the unmodified @keystatic/core@0.6.10 UI through the full Stage 1
 * protocol surface. Used both for fixture capture and for the live e2e test,
 * so the fixture can only come from real browser behaviour.
 */
export async function runProtocolScenario(
  page: Page,
  server: TestServer
): Promise<ProtocolScenarioResult> {
  const steps: ScenarioStep[] = [];
  let cursor = 0;
  const mark = (name: string) => {
    steps.push({ name, exchanges: server.httpLog.slice(cursor) });
    cursor = server.httpLog.length;
  };

  // 1. Load entry + media from one tree snapshot.
  await openEntry(page, server, 'hello-world');
  await expect(page.getByLabel('Summary')).toHaveValue('Original summary');
  await expect(page.getByRole('button', { name: 'Remove' })).toBeVisible();
  mark('load-entry-and-media');
  expect(server.httpLog.some((exchange) => exchange.path === '/api/keystatic/tree')).toBe(true);
  expect(
    server.httpLog.some((exchange) =>
      exchange.path.includes('/public/images/posts/hello-world/space%20name.png')
    )
  ).toBe(true);

  // 2. Edit an existing entry.
  await page.getByLabel('Summary').fill('Edited summary from UI');
  await page.waitForTimeout(250);
  const editExchange = await clickUpdateAndWait(page, server, 'Save');
  await waitForSaveUiSettled(page);
  mark('edit-entry');
  expect(editExchange.status).toBe(200);
  const editPayload = parseUpdatePayload(editExchange);
  expect(editPayload.additions.map((addition) => addition.path)).toEqual([
    'content/posts/hello-world.json',
  ]);
  expect(editPayload.deletions).toEqual([]);
  expect(JSON.parse(editPayload.additions[0].text).summary).toBe('Edited summary from UI');

  // 3. Rename via the slug field: represented as additions + deletions.
  const slugInput = page.locator('input[type="text"]').nth(1);
  await expect(slugInput).toHaveValue('hello-world');
  await slugInput.fill('renamed-post');
  await page.waitForTimeout(250);
  const renameExchange = await clickUpdateAndWait(page, server, 'Save');
  await page.waitForURL(/\/keystatic\/collection\/posts\/item\/renamed-post$/);
  await waitForSaveUiSettled(page);
  mark('rename-entry');
  expect(renameExchange.status).toBe(200);
  const renamePayload = parseUpdatePayload(renameExchange);
  expect(renamePayload.additions.map((addition) => addition.path).sort()).toEqual([
    'content/posts/renamed-post.json',
    'public/images/posts/renamed-post/cover.png',
  ]);
  expect(renamePayload.deletions.map((deletion) => deletion.path).sort()).toEqual([
    'content/posts/hello-world.json',
    'public/images/posts/hello-world/cover.png',
  ]);

  // 4. Upload an image through the image field; binary is base64 in additions.
  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Choose file' }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({
    name: 'upload.png',
    mimeType: 'image/png',
    buffer: Buffer.from(UPLOAD_PNG_BASE64, 'base64'),
  });
  await page.waitForTimeout(350);
  const uploadExchange = await clickUpdateAndWait(page, server, 'Save');
  await waitForSaveUiSettled(page);
  mark('upload-image');
  expect(uploadExchange.status).toBe(200);
  const uploadPayload = parseUpdatePayload(uploadExchange);
  expect(uploadPayload.additions.map((addition) => addition.path)).toEqual([
    'public/images/posts/renamed-post/cover.png',
  ]);
  expect(uploadPayload.deletions).toEqual([]);
  expect(uploadPayload.additions[0].decodedBase64).toBe(UPLOAD_PNG_BASE64);

  // 5. Load and update a singleton.
  await openSingleton(page, server, 'settings');
  await expect(page.getByLabel('Site title')).toHaveValue('Bridge Demo');
  mark('load-singleton');
  await page.getByLabel('Site title').fill('Bridge Demo Updated');
  await page.waitForTimeout(250);
  const singletonExchange = await clickUpdateAndWait(page, server, 'Save');
  await waitForSaveUiSettled(page);
  mark('update-singleton');
  expect(singletonExchange.status).toBe(200);
  const singletonPayload = parseUpdatePayload(singletonExchange);
  expect(singletonPayload.additions.map((addition) => addition.path)).toEqual([
    'content/settings.json',
  ]);
  expect(singletonPayload.deletions).toEqual([]);
  expect(JSON.parse(singletonPayload.additions[0].text).siteTitle).toBe('Bridge Demo Updated');

  // 6. Create a new entry.
  await openCreate(page, server);
  mark('load-create-form');
  await page.getByLabel('Title').fill('Brand New Post');
  await page.getByLabel('Summary').fill('Created from UI');
  await page.waitForTimeout(250);
  const createExchange = await clickUpdateAndWait(page, server, 'Create');
  await page.waitForURL(/\/keystatic\/collection\/posts\/item\/brand-new-post$/);
  await waitForSaveUiSettled(page);
  mark('create-entry');
  expect(createExchange.status).toBe(200);
  const createPayload = parseUpdatePayload(createExchange);
  expect(createPayload.additions.map((addition) => addition.path)).toEqual([
    'content/posts/brand-new-post.json',
  ]);
  expect(createPayload.deletions).toEqual([]);
  expect(JSON.parse(createPayload.additions[0].text)).toMatchObject({
    title: 'Brand New Post',
    summary: 'Created from UI',
  });

  // 7. Reload the renamed entry to prove the saved content/media can be read back.
  await openEntry(page, server, 'renamed-post');
  await expect(page.getByLabel('Summary')).toHaveValue('Edited summary from UI');
  await expect(page.getByRole('button', { name: 'Remove' })).toBeVisible();
  mark('load-renamed-entry-and-media');

  // 8. Delete the entry (and its media file, which Keystatic tracks as an initial file).
  await page.getByRole('button', { name: 'Delete entry…' }).click();
  await page.getByRole('button', { name: 'Yes, delete' }).waitFor({ state: 'visible' });
  const deleteExchange = await clickUpdateAndWait(page, server, 'Yes, delete');
  await page.waitForURL(/\/keystatic\/collection\/posts$/);
  await page.waitForTimeout(200);
  mark('delete-entry');
  expect(deleteExchange.status).toBe(200);
  const deletePayload = parseUpdatePayload(deleteExchange);
  expect(deletePayload.additions).toEqual([]);
  expect(deletePayload.deletions.map((deletion) => deletion.path).sort()).toEqual([
    'content/posts/renamed-post.json',
    'public/images/posts/renamed-post/cover.png',
  ]);

  return { steps };
}
