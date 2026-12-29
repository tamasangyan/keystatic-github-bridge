import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { startTestServer } from '../server/http-server';
import type { HttpExchange, TestServer } from '../server/http-server';

export const ALLOWED_PATHS = ['content/posts/', 'public/images/posts/', 'content/settings.json'];

export async function startProtocolServer(): Promise<TestServer> {
  return startTestServer({
    mode: 'protocol',
    adapterEnabled: false,
    allowedPathPrefixes: ALLOWED_PATHS,
  });
}

export async function startGuardedServer(): Promise<TestServer> {
  return startTestServer({
    mode: 'guarded',
    adapterEnabled: true,
    allowedPathPrefixes: ALLOWED_PATHS,
  });
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  options: { timeout?: number; interval?: number; message?: string } = {}
): Promise<void> {
  const timeout = options.timeout ?? 10_000;
  const interval = options.interval ?? 50;
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeout) {
    try {
      if (await predicate()) return;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(
    `${options.message ?? 'waitUntil timed out'} after ${timeout}ms` +
      (lastError ? `: ${lastError instanceof Error ? lastError.message : String(lastError)}` : '')
  );
}

export function updateExchanges(server: TestServer): HttpExchange[] {
  return server.httpLog.filter((exchange) => exchange.path === '/api/keystatic/update');
}

export function latestUpdateExchange(server: TestServer): HttpExchange {
  const list = updateExchanges(server);
  const last = list[list.length - 1];
  if (!last) throw new Error('No POST /api/keystatic/update exchange recorded');
  return last;
}

export function decodeBase64Utf8(base64: string): string {
  return Buffer.from(base64, 'base64').toString('utf8');
}

export function parseRequestBody(exchange: HttpExchange): Record<string, unknown> | null {
  if (!exchange.requestBodyBase64) return null;
  return JSON.parse(decodeBase64Utf8(exchange.requestBodyBase64)) as Record<string, unknown>;
}

export function parseResponseBody(exchange: HttpExchange): Record<string, unknown> | unknown[] | string | null {
  const text = decodeBase64Utf8(exchange.responseBodyBase64);
  const contentType = exchange.responseHeaders['content-type'] ?? '';
  if (contentType.startsWith('application/json')) return JSON.parse(text);
  if (contentType.startsWith('text/plain')) return text;
  return text;
}

export interface ParsedUpdatePayload {
  additions: Array<{ path: string; contents: string; decodedBase64: string; text: string }>;
  deletions: Array<{ path: string }>;
}

export function parseUpdatePayload(exchange: HttpExchange): ParsedUpdatePayload {
  const raw = parseRequestBody(exchange) as {
    additions?: Array<{ path: string; contents: string }>;
    deletions?: Array<{ path: string }>;
  } | null;
  if (!raw || !Array.isArray(raw.additions) || !Array.isArray(raw.deletions)) {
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

export async function openEntry(page: Page, server: TestServer, slug = 'hello-world'): Promise<void> {
  await page.goto(`${server.url}/keystatic/collection/posts/item/${encodeURIComponent(slug)}`, {
    waitUntil: 'networkidle',
  });
  await page.getByLabel('Summary').waitFor({ state: 'visible' });
  if (server.adapterEnabled) {
    await page.waitForFunction(() => Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter));
  }
  await page.waitForTimeout(150);
}

export async function openSingleton(page: Page, server: TestServer, singleton = 'settings'): Promise<void> {
  await page.goto(`${server.url}/keystatic/singleton/${encodeURIComponent(singleton)}`, {
    waitUntil: 'networkidle',
  });
  await page.getByLabel('Site title').waitFor({ state: 'visible' });
  await page.waitForTimeout(150);
}

export async function openCreate(page: Page, server: TestServer): Promise<void> {
  await page.goto(`${server.url}/keystatic/collection/posts/create`, {
    waitUntil: 'networkidle',
  });
  await page.getByLabel('Title').waitFor({ state: 'visible' });
  await page.waitForTimeout(150);
}

export interface AdapterSnapshot {
  revision: string | null;
  events: Array<Record<string, unknown>>;
  draftBases: Record<string, Record<string, unknown>>;
}

export async function getAdapterSnapshot(page: Page): Promise<AdapterSnapshot> {
  return page.evaluate(() => {
    const adapter = (window as unknown as {
      __ksbAdapter?: {
        getRevision: () => string | null;
        getEvents: () => Array<Record<string, unknown>>;
        listDraftBases: () => Record<string, Record<string, unknown>>;
      };
    }).__ksbAdapter;
    if (!adapter) return { revision: null, events: [], draftBases: {} };
    return {
      revision: adapter.getRevision(),
      events: adapter.getEvents(),
      draftBases: adapter.listDraftBases(),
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

export async function readDraftRecord(page: Page, key: string[]): Promise<DraftRecordSnapshot | null> {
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
        for (const [path, contents] of record.files) {
          const byteLength = contents?.byteLength ?? -1;
          let text: string | undefined;
          if (contents && byteLength <= 10000) {
            try {
              text = new TextDecoder('utf-8', { fatal: true }).decode(contents);
            } catch {
              text = undefined;
            }
          }
          files[path] = { byteLength, ...(text !== undefined ? { text } : {}) };
        }
      }
      return {
        savedAt: record.savedAt instanceof Date ? record.savedAt.toISOString() : null,
        slug: typeof record.slug === 'string' ? record.slug : undefined,
        beforeTreeKey: typeof record.beforeTreeKey === 'string' ? record.beforeTreeKey : null,
        files,
      };
    } finally {
      db.close();
    }
  }, key);
}

export async function waitForDraftSidecar(page: Page, key: string[], expectKnown = true): Promise<Record<string, unknown>> {
  let found: Record<string, unknown> | null = null;
  await waitUntil(
    async () => {
      const snapshot = await getAdapterSnapshot(page);
      const sidecar = snapshot.draftBases[JSON.stringify(key)];
      if (!sidecar) return false;
      if (expectKnown && typeof sidecar.revision !== 'string') return false;
      found = sidecar;
      return true;
    },
    { message: `draft sidecar for ${JSON.stringify(key)} did not appear` }
  );
  return found!;
}

export async function waitForDraftRecord(page: Page, key: string[]): Promise<DraftRecordSnapshot> {
  let record: DraftRecordSnapshot | null = null;
  await waitUntil(
    async () => {
      record = await readDraftRecord(page, key);
      return record !== null;
    },
    { message: `IndexedDB draft record for ${JSON.stringify(key)} did not appear` }
  );
  return record!;
}

export function pushExternalFiles(
  server: TestServer,
  files: Record<string, string | Uint8Array>,
  message = 'External push'
): string {
  const map = new Map<string, Uint8Array>();
  for (const [path, contents] of Object.entries(files)) {
    map.set(
      path,
      typeof contents === 'string' ? new TextEncoder().encode(contents) : contents
    );
  }
  return server.repo.externalPush(map, message).oid;
}

export function pushUnrelatedChange(server: TestServer, content = 'Unrelated change pushed externally.\n'): string {
  return pushExternalFiles(server, { 'docs/unrelated.txt': content }, 'External unrelated push');
}

export async function expectConflictNotice(page: Page, text?: RegExp | string): Promise<void> {
  const notice = page.getByText(text ?? /Conflict:/).first();
  await expect(notice).toBeVisible();
}

export async function waitForAdapterEvent(
  page: Page,
  kind: string,
  options: { timeout?: number } = {}
): Promise<Record<string, unknown>> {
  let found: Record<string, unknown> | null = null;
  await waitUntil(
    async () => {
      const snapshot = await getAdapterSnapshot(page);
      const event = snapshot.events.find((entry) => entry.kind === kind);
      if (!event) return false;
      found = event;
      return true;
    },
    { timeout: options.timeout, message: `adapter event ${kind} did not appear` }
  );
  return found!;
}

export async function waitForUnsavedBadgeGone(page: Page): Promise<void> {
  await waitUntil(
    async () => !(await page.locator('body').innerText()).includes('Unsaved'),
    { message: 'Unsaved badge did not clear' }
  );
  await page.waitForTimeout(120);
}

export async function waitForConflictedSave(page: Page, beforeCount: number, server: TestServer): Promise<void> {
  await waitUntil(() => updateExchanges(server).length > beforeCount, {
    message: 'conflicting save did not reach the server',
  });
  await waitForAdapterEvent(page, 'update-rejected');
  await expectConflictNotice(page);
}

export async function clickUpdate(page: Page, buttonName = 'Save'): Promise<void> {
  await page.getByRole('button', { name: buttonName, exact: true }).click();
}
