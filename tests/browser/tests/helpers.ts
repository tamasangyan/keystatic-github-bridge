import { expect } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { basicAuthHeader, type BrowserTestServer, type HttpExchange } from '../server/harness';

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  options: { timeout?: number; interval?: number; message?: string } = {},
): Promise<void> {
  const timeout = options.timeout ?? 10_000;
  const interval = options.interval ?? 50;
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeout) {
    try {
      if (await predicate()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(
    `${options.message ?? 'waitUntil timed out'} after ${timeout}ms` +
      (lastError instanceof Error ? `: ${lastError.message}` : ''),
  );
}

/**
 * Creates a browser context authenticated with the test Basic Auth credentials
 * and with all non-test-origin traffic (e.g. Google Fonts) stubbed locally so
 * tests never depend on external network access.
 */
export async function newTestContext(
  browser: Browser,
  server: BrowserTestServer,
  options: { initScript?: () => void } = {},
): Promise<BrowserContext> {
  const context = await browser.newContext({
    // Send the test-only Basic credentials preemptively so API requests do not
    // incur a 401 challenge/retry (and fault injection targets the real call).
    extraHTTPHeaders: { Authorization: basicAuthHeader() },
  });
  if (options.initScript !== undefined) {
    await context.addInitScript(options.initScript);
  }
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === server.url) {
      await route.continue();
      return;
    }
    if (url.hostname === 'fonts.googleapis.com') {
      await route.fulfill({ status: 200, contentType: 'text/css', body: '' });
      return;
    }
    if (url.hostname === 'fonts.gstatic.com') {
      await route.fulfill({ status: 204, body: '' });
      return;
    }
    await route.abort();
  });
  return context;
}

export function updateExchanges(server: BrowserTestServer): HttpExchange[] {
  return server.httpLog.filter((exchange) => exchange.path === '/api/keystatic/update');
}

export function latestUpdateExchange(server: BrowserTestServer): HttpExchange {
  const list = updateExchanges(server);
  const last = list[list.length - 1];
  if (!last) throw new Error('No POST /api/keystatic/update exchange recorded');
  return last;
}

export function decodeBase64Utf8(base64: string): string {
  return Buffer.from(base64, 'base64').toString('utf8');
}

export interface ParsedUpdatePayload {
  additions: Array<{ path: string; contents: string; decodedBase64: string; text: string }>;
  deletions: Array<{ path: string }>;
}

export function parseUpdatePayload(exchange: HttpExchange): ParsedUpdatePayload {
  if (exchange.requestBodyBase64 === null) throw new Error('Missing update payload');
  const raw = JSON.parse(decodeBase64Utf8(exchange.requestBodyBase64)) as {
    additions?: Array<{ path: string; contents: string }>;
    deletions?: Array<{ path: string }>;
  };
  if (!Array.isArray(raw.additions) || !Array.isArray(raw.deletions)) {
    throw new Error('Malformed captured update payload');
  }
  return {
    additions: raw.additions.map((addition) => {
      const bytes = Buffer.from(addition.contents, 'base64');
      return {
        path: addition.path,
        contents: addition.contents,
        decodedBase64: bytes.toString('base64'),
        text: bytes.toString('utf8'),
      };
    }),
    deletions: raw.deletions,
  };
}

export interface ClientSnapshot {
  revision: string | null;
  events: Array<Record<string, unknown>>;
  draftBases: Record<string, Record<string, unknown>>;
}

export async function getClientSnapshot(page: Page): Promise<ClientSnapshot> {
  return page.evaluate(() => {
    const client = (
      window as unknown as {
        __ksbClient?: {
          getRevision: () => string | null;
          getEvents: () => Array<Record<string, unknown>>;
          listDraftBases: () => Record<string, Record<string, unknown>>;
        };
      }
    ).__ksbClient;
    if (!client) return { revision: null, events: [], draftBases: {} };
    return {
      revision: client.getRevision(),
      events: client.getEvents(),
      draftBases: client.listDraftBases(),
    };
  });
}

export function collectionDraftKey(slug: string): string[] {
  return ['collection', 'posts', slug];
}

export function singletonDraftKey(singleton = 'settings'): string[] {
  return ['singleton', singleton];
}

export interface DraftRecordSnapshot {
  savedAt: string | null;
  slug?: string;
  beforeTreeKey?: string | null;
  files: Record<string, { byteLength: number; text?: string }>;
}

export async function readDraftRecord(
  page: Page,
  key: string[],
): Promise<DraftRecordSnapshot | null> {
  return page.evaluate(async (draftKey) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('keystatic');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      if (!db.objectStoreNames.contains('items')) return null;
      const tx = db.transaction('items', 'readonly');
      // Use getAll (not the adapter-patched get) so test inspection never
      // mutates the adapter's restoredKeys/base state.
      const request = tx.objectStore('items').getAll(draftKey);
      const values = await new Promise<unknown[]>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result as unknown[]);
        request.onerror = () => reject(request.error);
      });
      const value = values[0];
      if (!value || typeof value !== 'object') return null;
      const record = value as {
        savedAt?: unknown;
        slug?: unknown;
        beforeTreeKey?: unknown;
        files?: Map<string, Uint8Array>;
      };
      const files: Record<string, { byteLength: number; text?: string }> = {};
      if (record.files instanceof Map) {
        for (const [filePath, contents] of record.files) {
          const byteLength = contents?.byteLength ?? -1;
          let text: string | undefined;
          if (contents && byteLength <= 10000) {
            try {
              text = new TextDecoder('utf-8', { fatal: true }).decode(contents);
            } catch {
              text = undefined;
            }
          }
          files[filePath] = {
            byteLength,
            ...(text !== undefined ? { text } : {}),
          };
        }
      }
      return {
        savedAt: record.savedAt instanceof Date ? record.savedAt.toISOString() : null,
        ...(typeof record.slug === 'string' ? { slug: record.slug } : {}),
        beforeTreeKey: typeof record.beforeTreeKey === 'string' ? record.beforeTreeKey : null,
        files,
      };
    } finally {
      db.close();
    }
  }, key);
}

export async function openEntry(
  page: Page,
  server: BrowserTestServer,
  slug = 'hello-world',
): Promise<void> {
  await page.goto(`${server.url}/keystatic/collection/posts/item/${encodeURIComponent(slug)}`, {
    waitUntil: 'networkidle',
  });
  await page.getByLabel('Summary').waitFor({ state: 'visible' });
  await page.waitForFunction(() =>
    Boolean((window as unknown as { __ksbClient?: unknown }).__ksbClient),
  );
  await page.waitForTimeout(150);
}

export async function openSingleton(
  page: Page,
  server: BrowserTestServer,
  singleton = 'settings',
): Promise<void> {
  await page.goto(`${server.url}/keystatic/singleton/${encodeURIComponent(singleton)}`, {
    waitUntil: 'networkidle',
  });
  await page.getByLabel('Site title').waitFor({ state: 'visible' });
  await page.waitForFunction(() =>
    Boolean((window as unknown as { __ksbClient?: unknown }).__ksbClient),
  );
  await page.waitForTimeout(150);
}

export async function waitForDraftSidecar(
  page: Page,
  key: string[],
  expectKnown = true,
): Promise<Record<string, unknown>> {
  let found: Record<string, unknown> | null = null;
  await waitUntil(
    async () => {
      const snapshot = await getClientSnapshot(page);
      const sidecar = snapshot.draftBases[JSON.stringify(key)];
      if (!sidecar) return false;
      if (expectKnown && typeof sidecar.revision !== 'string') return false;
      found = sidecar;
      return true;
    },
    { message: `draft sidecar for ${JSON.stringify(key)} did not appear` },
  );
  return found ?? {};
}

export async function waitForDraftRecord(page: Page, key: string[]): Promise<DraftRecordSnapshot> {
  let record: DraftRecordSnapshot | null = null;
  await waitUntil(
    async () => {
      record = await readDraftRecord(page, key);
      return record !== null;
    },
    { message: `IndexedDB draft record for ${JSON.stringify(key)} did not appear` },
  );
  if (record === null) throw new Error('Draft record missing');
  return record;
}

export function pushExternalFiles(
  server: BrowserTestServer,
  files: Record<string, string | Uint8Array>,
  message = 'External push',
): string {
  return server.pushExternalFiles(files, message);
}

export function pushUnrelatedChange(server: BrowserTestServer, content?: string): string {
  return server.pushUnrelated(content);
}

export async function waitForClientEvent(
  page: Page,
  kind: string,
  options: { timeout?: number } = {},
): Promise<Record<string, unknown>> {
  let found: Record<string, unknown> | null = null;
  await waitUntil(
    async () => {
      const snapshot = await getClientSnapshot(page);
      const event = snapshot.events.find((entry) => entry.kind === kind);
      if (!event) return false;
      found = event;
      return true;
    },
    {
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
      message: `client event ${kind} did not appear`,
    },
  );
  return found ?? {};
}

export async function expectConflictNotice(page: Page, text = /Conflict:/): Promise<void> {
  const notice = page.getByText(text).first();
  await expect(notice).toBeVisible();
}

export async function waitForUnsavedBadgeGone(page: Page): Promise<void> {
  await waitUntil(async () => !(await page.locator('body').innerText()).includes('Unsaved'), {
    message: 'Unsaved badge did not clear',
  });
  await page.waitForTimeout(120);
}

export async function waitForConflictedSave(
  page: Page,
  beforeCount: number,
  server: BrowserTestServer,
): Promise<void> {
  await waitUntil(() => updateExchanges(server).length > beforeCount, {
    message: 'conflicting save did not reach the server',
  });
  await waitForClientEvent(page, 'update-rejected');
  await expectConflictNotice(page);
}

export async function clickUpdate(page: Page, buttonName = 'Save'): Promise<void> {
  await page.getByRole('button', { name: buttonName, exact: true }).click();
}

export function entrySummary(
  server: BrowserTestServer,
  filePath = 'content/posts/hello-world.json',
): string {
  return server.entrySummary(filePath);
}
