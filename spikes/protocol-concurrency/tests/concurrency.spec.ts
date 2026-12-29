import { chromium, expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import type { TestServer } from '../server/http-server';
import type { Commit } from '../server/repo';
import {
  clickUpdate,
  collectionDraftKey,
  decodeBase64Utf8,
  expectConflictNotice,
  getAdapterSnapshot,
  latestUpdateExchange,
  openEntry,
  openSingleton,
  parseUpdatePayload,
  pushExternalFiles,
  pushUnrelatedChange,
  readDraftRecord,
  singletonDraftKey,
  startGuardedServer,
  updateExchanges,
  waitForAdapterEvent,
  waitForConflictedSave,
  waitForDraftRecord,
  waitForDraftSidecar,
  waitForUnsavedBadgeGone,
  waitUntil,
} from './helpers';

async function withGuardedBrowser<T>(
  fn: (args: { server: TestServer; browser: Browser }) => Promise<T>
): Promise<T> {
  const server = await startGuardedServer();
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ headless: true });
    return await fn({ server, browser });
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      await server.close();
    }
  }
}

function entrySummary(commit: Commit, path = 'content/posts/hello-world.json'): string {
  return JSON.parse(Buffer.from(commit.files.get(path)!).toString('utf8')).summary as string;
}

test.describe('Stage 2 concurrency safety gate with unmodified @keystatic/core@0.6.10 UI', () => {
  test('two separate editors changing the same entry: the stale editor is blocked and keeps its work', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const initialHead = server.repo.headOid();
      const contextA = await browser.newContext();
      const contextB = await browser.newContext();
      const pageA = await contextA.newPage();
      const pageB = await contextB.newPage();
      await openEntry(pageA, server);
      await openEntry(pageB, server);

      const treeTokens = server.httpLog
        .filter((exchange) => exchange.path === '/api/keystatic/tree')
        .map((exchange) => exchange.responseHeaders['x-keystatic-revision']);
      expect(treeTokens).toHaveLength(2);
      const r0Token = treeTokens[0];
      expect(r0Token).toBeTruthy();
      expect(treeTokens[1]).toBe(r0Token);
      expect((await getAdapterSnapshot(pageA)).revision).toBe(r0Token);
      expect((await getAdapterSnapshot(pageB)).revision).toBe(r0Token);

      const key = collectionDraftKey('hello-world');

      // Editor A saves successfully.
      await pageA.getByLabel('Summary').fill('Editor A content');
      await waitForDraftSidecar(pageA, key);
      await clickUpdate(pageA);
      await waitUntil(() => updateExchanges(server).length === 1);
      await waitForAdapterEvent(pageA, 'update-committed');
      await waitForUnsavedBadgeGone(pageA);
      const headAfterA = server.repo.headOid();
      expect(headAfterA).not.toBe(initialHead);
      expect(entrySummary(server.repo.head())).toBe('Editor A content');
      const revisionA = (await getAdapterSnapshot(pageA)).revision;
      expect(revisionA).not.toBe(r0Token);
      expect(revisionA).toBeTruthy();

      // Editor B still has its independent R0 revision and a dirty draft.
      expect((await getAdapterSnapshot(pageB)).revision).toBe(r0Token);
      await pageB.getByLabel('Summary').fill('Editor B stale content');
      await waitForDraftSidecar(pageB, key);
      const beforeB = updateExchanges(server).length;
      await clickUpdate(pageB);
      await waitForConflictedSave(pageB, beforeB, server);

      const conflict = latestUpdateExchange(server);
      expect(conflict.status).toBe(409);
      expect(conflict.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      const conflictText = decodeBase64Utf8(conflict.responseBodyBase64);
      expect(conflictText).toContain('changed since this page loaded its revision');
      expect(conflictText).toContain('NOT saved');
      expect(conflictText).toContain('still in the editor');
      expect(conflictText).toContain('reload the page');
      await expect(pageB.getByLabel('Summary')).toHaveValue('Editor B stale content');
      await expect(pageB.getByText(/Conflict:/)).toBeVisible();
      expect(pageB.url()).toContain('/keystatic/collection/posts/item/hello-world');

      // Repository keeps A's commit; B did not overwrite it or create a commit.
      expect(server.repo.headOid()).toBe(headAfterA);
      expect(entrySummary(server.repo.head())).toBe('Editor A content');

      // B's base revision and IndexedDB draft remain intact.
      const snapshotB = await getAdapterSnapshot(pageB);
      expect(snapshotB.revision).toBe(r0Token);
      expect(snapshotB.draftBases[JSON.stringify(key)].revision).toBe(r0Token);
      await expect(pageB.getByText('Unsaved', { exact: true })).toBeVisible();
      const draftB = await readDraftRecord(pageB, key);
      expect(draftB).not.toBeNull();
      expect(JSON.stringify(draftB!.files)).toContain('Editor B stale content');

      // No silent retry: exactly two update requests total.
      await pageB.waitForTimeout(500);
      expect(updateExchanges(server)).toHaveLength(2);
    });
  });

  test('two tabs in one session keep revisions independent and the stale tab is blocked', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const tabA = await context.newPage();
      const tabB = await context.newPage();
      await openEntry(tabA, server);
      await openEntry(tabB, server);

      const treeTokens = server.httpLog
        .filter((exchange) => exchange.path === '/api/keystatic/tree')
        .map((exchange) => exchange.responseHeaders['x-keystatic-revision']);
      expect(treeTokens).toHaveLength(2);
      const r0Token = treeTokens[0];
      expect(treeTokens[1]).toBe(r0Token);
      expect((await getAdapterSnapshot(tabA)).revision).toBe(r0Token);
      expect((await getAdapterSnapshot(tabB)).revision).toBe(r0Token);

      const key = collectionDraftKey('hello-world');
      await tabA.getByLabel('Summary').fill('Tab A content');
      await waitForDraftSidecar(tabA, key);
      await tabB.getByLabel('Summary').fill('Tab B content');
      await waitForDraftSidecar(tabB, key);
      expect((await getAdapterSnapshot(tabA)).draftBases[JSON.stringify(key)].revision).toBe(r0Token);
      expect((await getAdapterSnapshot(tabB)).draftBases[JSON.stringify(key)].revision).toBe(r0Token);

      await clickUpdate(tabA);
      await waitUntil(() => updateExchanges(server).length === 1);
      await waitForAdapterEvent(tabA, 'update-committed');
      await waitForUnsavedBadgeGone(tabA);
      const headAfterA = server.repo.headOid();
      expect((await getAdapterSnapshot(tabA)).revision).not.toBe(r0Token);
      // Tab B's in-memory revision is not shared through cookies/storage.
      expect((await getAdapterSnapshot(tabB)).revision).toBe(r0Token);

      const beforeB = updateExchanges(server).length;
      await clickUpdate(tabB);
      await waitForConflictedSave(tabB, beforeB, server);
      const conflict = latestUpdateExchange(server);
      expect(conflict.status).toBe(409);
      expect(conflict.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      await expect(tabB.getByLabel('Summary')).toHaveValue('Tab B content');
      await expect(tabB.getByText(/Conflict:/)).toBeVisible();
      expect(server.repo.headOid()).toBe(headAfterA);
      expect(entrySummary(server.repo.head())).toBe('Tab A content');
      const snapshotB = await getAdapterSnapshot(tabB);
      expect(snapshotB.revision).toBe(r0Token);
      expect(snapshotB.draftBases[JSON.stringify(key)].revision).toBe(r0Token);
      await tabB.waitForTimeout(400);
      expect(updateExchanges(server)).toHaveLength(2);
      await context.close();
    });
  });

  test('cross-tab shared draft replacement: reloading the tab with a newer sidecar blocks the stale draft instead of overwriting R1', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const tabA = await context.newPage();
      const tabB = await context.newPage();
      await openEntry(tabA, server);
      await openEntry(tabB, server);
      const key = collectionDraftKey('hello-world');
      const treeTokens = server.httpLog
        .filter((exchange) => exchange.path === '/api/keystatic/tree')
        .map((exchange) => exchange.responseHeaders['x-keystatic-revision']);
      expect(treeTokens).toHaveLength(2);
      const r0Token = treeTokens[0];
      expect(r0Token).toBeTruthy();
      expect(treeTokens[1]).toBe(r0Token);

      // A saves successfully, moving the branch to R1.
      await tabA.getByLabel('Summary').fill('A saved at R1');
      await waitForDraftSidecar(tabA, key);
      await clickUpdate(tabA);
      await waitUntil(() => updateExchanges(server).length === 1);
      await waitForAdapterEvent(tabA, 'update-committed');
      await waitForUnsavedBadgeGone(tabA);
      await waitUntil(async () => (await readDraftRecord(tabA, key)) === null, {
        message: 'A success did not clear the shared IndexedDB draft',
      });
      const headR1 = server.repo.headOid();
      expect(entrySummary(server.repo.head())).toBe('A saved at R1');
      const revisionA = (await getAdapterSnapshot(tabA)).revision;
      expect(revisionA).toBeTruthy();
      expect(revisionA).not.toBe(r0Token);

      // A types a fresh unsaved draft at R1 (shared record + A's R1 sidecar).
      await tabA.getByLabel('Summary').fill('A fresh unsaved draft at R1');
      await waitUntil(
        async () => {
          const snapshot = await getAdapterSnapshot(tabA);
          const sidecar = snapshot.draftBases[JSON.stringify(key)];
          return Boolean(sidecar && sidecar.revision === revisionA && sidecar.revision !== r0Token);
        },
        { message: 'A fresh draft sidecar did not bind to R1' }
      );
      const freshDraftA = await waitForDraftRecord(tabA, key);
      expect(JSON.stringify(freshDraftA.files)).toContain('A fresh unsaved draft at R1');

      // B types an R0-based draft last, replacing the shared IndexedDB record.
      await tabB.getByLabel('Summary').fill('B stale R0 draft');
      const sidecarB = await waitForDraftSidecar(tabB, key);
      expect(sidecarB.revision).toBe(r0Token);
      const staleDraftB = await waitForDraftRecord(tabB, key);
      expect(JSON.stringify(staleDraftB.files)).toContain('B stale R0 draft');

      // Reload A: its sessionStorage still has the R1 sidecar from the fresh
      // draft, but the shared record now belongs to B's R0 draft instance. The
      // instance identity mismatch must block the save.
      await tabA.reload({ waitUntil: 'networkidle' });
      await tabA.getByLabel('Summary').waitFor({ state: 'visible' });
      await tabA.waitForFunction(() =>
        Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter)
      );
      await expect(tabA.getByLabel('Summary')).toHaveValue('B stale R0 draft');
      await waitForAdapterEvent(tabA, 'draft-scan-identity-mismatch');
      const snapshotAfterReload = await getAdapterSnapshot(tabA);
      expect(snapshotAfterReload.revision).toBe(revisionA);
      expect(snapshotAfterReload.draftBases[JSON.stringify(key)]).toMatchObject({
        revision: null,
        unknown: true,
      });

      const beforeSave = updateExchanges(server).length;
      await clickUpdate(tabA);
      await waitForAdapterEvent(tabA, 'update-blocked-unknown-draft-base');
      await expectConflictNotice(tabA, /no recorded base revision/);
      await expect(tabA.getByLabel('Summary')).toHaveValue('B stale R0 draft');
      await tabA.waitForTimeout(400);
      expect(updateExchanges(server)).toHaveLength(beforeSave);
      expect(server.repo.headOid()).toBe(headR1);
      expect(entrySummary(server.repo.head())).toBe('A saved at R1');
      const draftAfterConflict = await readDraftRecord(tabA, key);
      expect(draftAfterConflict).not.toBeNull();
      expect(JSON.stringify(draftAfterConflict!.files)).toContain('B stale R0 draft');
      await context.close();
    });
  });

  test('cross-tab sidecar provenance: an R1 sidecar does not authorize an R0 draft record written by another tab', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const tabA = await context.newPage();
      const tabB = await context.newPage();
      await openEntry(tabA, server);
      const key = collectionDraftKey('hello-world');
      const r0Token = (await getAdapterSnapshot(tabA)).revision;
      expect(r0Token).toBeTruthy();
      const headR1 = pushUnrelatedChange(server, 'Unrelated push before second tab loads.\n');

      // Tab B loads R1 and writes an R1-bound draft.
      await openEntry(tabB, server);
      const r1Token = (await getAdapterSnapshot(tabB)).revision;
      expect(r1Token).toBeTruthy();
      expect(r1Token).not.toBe(r0Token);
      await tabB.getByLabel('Summary').fill('B R1 draft');
      await waitForDraftSidecar(tabB, key);
      await waitUntil(
        async () => {
          const snapshot = await getAdapterSnapshot(tabB);
          return snapshot.draftBases[JSON.stringify(key)].revision === r1Token;
        },
        { message: 'B sidecar did not bind to R1' }
      );
      const draftB = await waitForDraftRecord(tabB, key);
      expect(JSON.stringify(draftB.files)).toContain('B R1 draft');

      // Tab A (still at R0) writes its draft last, replacing the shared record
      // while B's per-tab sidecar still claims R1.
      await tabA.getByLabel('Summary').fill('A R0 draft replaces shared record');
      await waitForDraftSidecar(tabA, key);
      const draftA = await waitForDraftRecord(tabA, key);
      expect(JSON.stringify(draftA.files)).toContain('A R0 draft replaces shared record');

      await tabB.reload({ waitUntil: 'networkidle' });
      await tabB.getByLabel('Summary').waitFor({ state: 'visible' });
      await tabB.waitForFunction(() =>
        Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter)
      );
      await expect(tabB.getByLabel('Summary')).toHaveValue('A R0 draft replaces shared record');
      await waitForAdapterEvent(tabB, 'draft-scan-identity-mismatch');
      const snapshot = await getAdapterSnapshot(tabB);
      expect(snapshot.revision).toBe(r1Token);
      expect(snapshot.draftBases[JSON.stringify(key)]).toMatchObject({
        revision: null,
        unknown: true,
      });

      const beforeSave = updateExchanges(server).length;
      await clickUpdate(tabB);
      await waitForAdapterEvent(tabB, 'update-blocked-unknown-draft-base');
      await expectConflictNotice(tabB, /no recorded base revision/);
      await tabB.waitForTimeout(400);
      expect(updateExchanges(server)).toHaveLength(beforeSave);
      expect(server.repo.headOid()).toBe(headR1);
      expect(entrySummary(server.repo.head())).toBe('Original summary');
      await context.close();
    });
  });

  test('a 409 conflict restores the losing tab draft so a reload keeps its content', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const tabA = await context.newPage();
      const tabB = await context.newPage();
      await openEntry(tabA, server);
      await openEntry(tabB, server);
      const key = collectionDraftKey('hello-world');
      const r0Token = (await getAdapterSnapshot(tabA)).revision;
      expect(r0Token).toBeTruthy();

      await tabA.getByLabel('Summary').fill('Tab A wins');
      await waitForDraftSidecar(tabA, key);
      await tabB.getByLabel('Summary').fill('Tab B must survive 409');
      await waitForDraftSidecar(tabB, key);

      await clickUpdate(tabA);
      await waitUntil(() => updateExchanges(server).length === 1);
      await waitForAdapterEvent(tabA, 'update-committed');
      await waitForUnsavedBadgeGone(tabA);
      const headAfterA = server.repo.headOid();
      expect(entrySummary(server.repo.head())).toBe('Tab A wins');
      // A's success normally clears the shared draft record.
      await waitUntil(async () => (await readDraftRecord(tabA, key)) === null, {
        message: 'winner save did not clear the shared draft',
      });

      const beforeB = updateExchanges(server).length;
      await clickUpdate(tabB);
      await waitForConflictedSave(tabB, beforeB, server);
      const conflict = latestUpdateExchange(server);
      expect(conflict.status).toBe(409);
      expect(conflict.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      await expect(tabB.getByLabel('Summary')).toHaveValue('Tab B must survive 409');
      await expect(tabB.getByText('Unsaved', { exact: true })).toBeVisible();
      const draftAfterConflict = await readDraftRecord(tabB, key);
      expect(draftAfterConflict).not.toBeNull();
      expect(JSON.stringify(draftAfterConflict!.files)).toContain('Tab B must survive 409');
      expect(server.repo.headOid()).toBe(headAfterA);

      // Reloading the losing tab must show its recovered draft contents, not
      // lose them because the winner deleted the shared IndexedDB record.
      await tabB.reload({ waitUntil: 'networkidle' });
      await tabB.getByLabel('Summary').waitFor({ state: 'visible' });
      await tabB.waitForFunction(() =>
        Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter)
      );
      await expect(tabB.getByLabel('Summary')).toHaveValue('Tab B must survive 409');
      const draftAfterReload = await readDraftRecord(tabB, key);
      expect(draftAfterReload).not.toBeNull();
      expect(JSON.stringify(draftAfterReload!.files)).toContain('Tab B must survive 409');
      const snapshotAfterReload = await getAdapterSnapshot(tabB);
      expect(snapshotAfterReload.draftBases[JSON.stringify(key)].revision).toBe(r0Token);

      const beforeRetry = updateExchanges(server).length;
      await clickUpdate(tabB);
      await waitForConflictedSave(tabB, beforeRetry, server);
      expect(latestUpdateExchange(server).status).toBe(409);
      expect(server.repo.headOid()).toBe(headAfterA);
      expect(entrySummary(server.repo.head())).toBe('Tab A wins');
      await context.close();
    });
  });

  test('restored draft with a mismatched base is blocked and sends its original revision, never the newer tab revision', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await openEntry(page, server);
      const key = collectionDraftKey('hello-world');
      const r0Token = (await getAdapterSnapshot(page)).revision;
      expect(r0Token).toBeTruthy();
      const initialHead = server.repo.headOid();

      await page.getByLabel('Summary').fill('Draft from R0');
      await waitForDraftSidecar(page, key);
      const draftAtR0 = await waitForDraftRecord(page, key);
      expect(JSON.stringify(draftAtR0.files)).toContain('Draft from R0');

      const r1Head = pushUnrelatedChange(server, 'Unrelated push while draft exists.\n');
      expect(r1Head).not.toBe(initialHead);

      // Same tab reload keeps sessionStorage, so the draft's base R0 is known
      // from the original editing context; the tab itself loads tree R1.
      await page.reload({ waitUntil: 'networkidle' });
      await page.getByLabel('Summary').waitFor({ state: 'visible' });
      await page.waitForFunction(() => Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter));
      await expect(page.getByLabel('Summary')).toHaveValue('Draft from R0');
      await waitForAdapterEvent(page, 'draft-delete-observed-preserved-base');
      await waitForAdapterEvent(page, 'draft-put-kept-original-base');

      const snapshotAfterRestore = await getAdapterSnapshot(page);
      const r1Token = snapshotAfterRestore.revision;
      expect(r1Token).toBeTruthy();
      expect(r1Token).not.toBe(r0Token);
      // Sidecar still carries the draft's original base, not the tab's new R1 revision.
      expect(snapshotAfterRestore.draftBases[JSON.stringify(key)]).toMatchObject({
        revision: r0Token,
        unknown: false,
      });

      // Further edits to the restored draft must still use R0, not silently rebase to R1.
      await page.getByLabel('Summary').fill('Draft from R0 edited');
      await waitUntil(
        async () => {
          const record = await readDraftRecord(page, key);
          return record !== null && JSON.stringify(record.files).includes('Draft from R0 edited');
        },
        { message: 'restored draft edit was not written to IndexedDB' }
      );
      expect((await getAdapterSnapshot(page)).draftBases[JSON.stringify(key)].revision).toBe(r0Token);
      const beforeSave = updateExchanges(server).length;
      await clickUpdate(page);
      await waitForConflictedSave(page, beforeSave, server);

      const conflict = latestUpdateExchange(server);
      expect(conflict.status).toBe(409);
      expect(conflict.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      expect(conflict.requestHeaders['x-keystatic-revision']).not.toBe(r1Token);
      expect(decodeBase64Utf8(conflict.responseBodyBase64)).toContain('changed since this page loaded its revision');
      await expect(page.getByLabel('Summary')).toHaveValue('Draft from R0 edited');
      await expect(page.getByText(/Conflict:/)).toBeVisible();
      expect(server.repo.headOid()).toBe(r1Head);
      expect(entrySummary(server.repo.head())).toBe('Original summary');
      const snapshotAfterConflict = await getAdapterSnapshot(page);
      expect(snapshotAfterConflict.draftBases[JSON.stringify(key)].revision).toBe(r0Token);
      const draftAfterConflict = await readDraftRecord(page, key);
      expect(draftAfterConflict).not.toBeNull();
      expect(JSON.stringify(draftAfterConflict!.files)).toContain('Draft from R0 edited');
      await page.waitForTimeout(400);
      expect(updateExchanges(server)).toHaveLength(1);
      await context.close();
    });
  });

  test('restored draft with an unknown base (new tab/session without sidecar) is blocked without sending an update', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const firstTab = await context.newPage();
      await openEntry(firstTab, server);
      const key = collectionDraftKey('hello-world');
      await firstTab.getByLabel('Summary').fill('Unknown base draft');
      await waitForDraftSidecar(firstTab, key);
      await waitForDraftRecord(firstTab, key);
      const headBefore = server.repo.headOid();
      await firstTab.close();

      // New tab in the same browser context shares IndexedDB drafts but has an
      // empty sessionStorage, so the draft's base revision is unknown.
      const secondTab = await context.newPage();
      await openEntry(secondTab, server);
      await secondTab.waitForFunction(() => Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter));
      await expect(secondTab.getByLabel('Summary')).toHaveValue('Unknown base draft');
      await secondTab.waitForTimeout(250);

      const snapshot = await getAdapterSnapshot(secondTab);
      expect(snapshot.revision).toBeTruthy();
      expect(snapshot.draftBases[JSON.stringify(key)]).toMatchObject({
        revision: null,
        unknown: true,
      });

      const beforeSaves = updateExchanges(server).length;
      await clickUpdate(secondTab);
      await waitForAdapterEvent(secondTab, 'update-blocked-unknown-draft-base');
      await expectConflictNotice(secondTab, /no recorded base revision/);
      await expect(secondTab.getByLabel('Summary')).toHaveValue('Unknown base draft');
      await expect(secondTab.getByText(/no recorded base revision/)).toBeVisible();
      await secondTab.waitForTimeout(400);

      // Adapter rejected locally: no update request reached the server and no commit occurred.
      expect(updateExchanges(server)).toHaveLength(beforeSaves);
      expect(server.repo.headOid()).toBe(headBefore);
      expect(entrySummary(server.repo.head())).toBe('Original summary');
      expect((await readDraftRecord(secondTab, key)) !== null).toBe(true);
      expect((await getAdapterSnapshot(secondTab)).draftBases[JSON.stringify(key)].unknown).toBe(true);
      await context.close();
    });
  });

  test('restored R0 draft with sessionStorage unavailable fails closed after an unrelated R1 push', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      await context.addInitScript(() => {
        Object.defineProperty(window, 'sessionStorage', {
          configurable: true,
          get() {
            throw new DOMException('sessionStorage disabled for this test', 'SecurityError');
          },
        });
      });
      const page = await context.newPage();
      await openEntry(page, server);
      const key = collectionDraftKey('hello-world');
      const r0Token = (await getAdapterSnapshot(page)).revision;
      expect(r0Token).toBeTruthy();
      await page.getByLabel('Summary').fill('Draft R0 without sessionStorage');
      await waitForDraftSidecar(page, key);
      const draftR0 = await waitForDraftRecord(page, key);
      expect(JSON.stringify(draftR0.files)).toContain('Draft R0 without sessionStorage');
      expect((await getAdapterSnapshot(page)).draftBases[JSON.stringify(key)]).toMatchObject({
        revision: r0Token,
        unknown: false,
      });

      const r1Head = pushUnrelatedChange(server, 'Unrelated push while storage is unavailable.\n');
      await page.reload({ waitUntil: 'networkidle' });
      await page.getByLabel('Summary').waitFor({ state: 'visible' });
      await page.waitForFunction(() =>
        Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter)
      );
      await expect(page.getByLabel('Summary')).toHaveValue('Draft R0 without sessionStorage');
      const snapshotAfterReload = await getAdapterSnapshot(page);
      expect(snapshotAfterReload.revision).toBeTruthy();
      expect(snapshotAfterReload.revision).not.toBe(r0Token);
      expect(snapshotAfterReload.draftBases[JSON.stringify(key)]).toMatchObject({
        revision: null,
        unknown: true,
      });
      expect(
        snapshotAfterReload.events.some((event) => event.kind === 'sidecar-storage-error')
      ).toBe(true);

      const beforeSave = updateExchanges(server).length;
      await clickUpdate(page);
      await waitForAdapterEvent(page, 'update-blocked-unknown-draft-base');
      await expectConflictNotice(page, /no recorded base revision/);
      await expect(page.getByLabel('Summary')).toHaveValue('Draft R0 without sessionStorage');
      await page.waitForTimeout(400);
      expect(updateExchanges(server)).toHaveLength(beforeSave);
      expect(server.repo.headOid()).toBe(r1Head);
      expect(entrySummary(server.repo.head())).toBe('Original summary');
      const draftAfter = await readDraftRecord(page, key);
      expect(draftAfter).not.toBeNull();
      expect(JSON.stringify(draftAfter!.files)).toContain('Draft R0 without sessionStorage');
      await context.close();
    });
  });

  test('concurrent saves racing each other produce exactly one commit; the loser is blocked and keeps its work', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const seed = server.repo.headOid();
      const contextA = await browser.newContext();
      const contextB = await browser.newContext();
      const pageA = await contextA.newPage();
      const pageB = await contextB.newPage();
      await openEntry(pageA, server);
      await openEntry(pageB, server);
      const treeTokens = server.httpLog
        .filter((exchange) => exchange.path === '/api/keystatic/tree')
        .map((exchange) => exchange.responseHeaders['x-keystatic-revision']);
      const r0Token = treeTokens[0];
      expect(treeTokens[1]).toBe(r0Token);
      const key = collectionDraftKey('hello-world');

      await pageA.getByLabel('Summary').fill('Race A content');
      await pageB.getByLabel('Summary').fill('Race B content');
      await waitForDraftSidecar(pageA, key);
      await waitForDraftSidecar(pageB, key);

      await Promise.all([clickUpdate(pageA), clickUpdate(pageB)]);
      await waitUntil(() => updateExchanges(server).length >= 2, {
        message: 'both racing update requests did not arrive',
      });
      await pageA.waitForTimeout(600);

      const exchanges = updateExchanges(server);
      expect(exchanges).toHaveLength(2);
      expect(exchanges.map((exchange) => exchange.status).sort()).toEqual([200, 409]);
      for (const exchange of exchanges) {
        expect(exchange.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      }
      const winnerSummaryByPayload = exchanges.map((exchange) => {
        const payload = parseUpdatePayload(exchange);
        const entryText = payload.additions.find((a) => a.path === 'content/posts/hello-world.json')!.text;
        return { exchange, summary: JSON.parse(entryText).summary as string };
      });
      const winner = winnerSummaryByPayload.find((item) => item.exchange.status === 200)!;
      const loser = winnerSummaryByPayload.find((item) => item.exchange.status === 409)!;
      const winnerPage = winner.summary === 'Race A content' ? pageA : pageB;
      const loserPage = winnerPage === pageA ? pageB : pageA;
      const loserText = winnerPage === pageA ? 'Race B content' : 'Race A content';

      await waitForAdapterEvent(winnerPage, 'update-committed');
      await waitForUnsavedBadgeGone(winnerPage);
      await waitForAdapterEvent(loserPage, 'update-rejected');
      await expectConflictNotice(loserPage);
      await expect(loserPage.getByLabel('Summary')).toHaveValue(loserText);

      // Exactly one commit was created (head's parent is the seed).
      const head = server.repo.head();
      expect(head.parent).toBe(seed);
      expect(entrySummary(head)).toBe(winner.summary);
      const loserSnapshot = await getAdapterSnapshot(loserPage);
      expect(loserSnapshot.revision).toBe(r0Token);
      expect(loserSnapshot.draftBases[JSON.stringify(key)].revision).toBe(r0Token);
      const winnerSnapshot = await getAdapterSnapshot(winnerPage);
      expect(winnerSnapshot.revision).not.toBe(r0Token);
      // No automatic retry after the race.
      await loserPage.waitForTimeout(500);
      expect(updateExchanges(server)).toHaveLength(2);
      await contextA.close();
      await contextB.close();
    });
  });

  test('an unrelated push to the branch between load and save blocks the save', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await openEntry(page, server);
      const key = collectionDraftKey('hello-world');
      const r0Token = (await getAdapterSnapshot(page)).revision;
      expect(r0Token).toBeTruthy();
      const headBefore = server.repo.headOid();

      const r1Head = pushUnrelatedChange(server, 'Unrelated file changed externally.\n');
      expect(r1Head).not.toBe(headBefore);
      await page.getByLabel('Summary').fill('Blocked by unrelated push');
      await waitForDraftSidecar(page, key);
      const beforeSave = updateExchanges(server).length;
      await clickUpdate(page);
      await waitForConflictedSave(page, beforeSave, server);

      const conflict = latestUpdateExchange(server);
      expect(conflict.status).toBe(409);
      expect(conflict.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      const message = decodeBase64Utf8(conflict.responseBodyBase64);
      expect(message).toContain('changed since this page loaded its revision');
      await expect(page.getByLabel('Summary')).toHaveValue('Blocked by unrelated push');
      await expect(page.getByText(/Conflict:/)).toBeVisible();
      expect(server.repo.headOid()).toBe(r1Head);
      expect(entrySummary(server.repo.head())).toBe('Original summary');
      expect((await getAdapterSnapshot(page)).revision).toBe(r0Token);
      expect((await readDraftRecord(page, key)) !== null).toBe(true);
      await page.waitForTimeout(400);
      expect(updateExchanges(server)).toHaveLength(1);
      await context.close();
    });
  });

  test('an unrelated push between load and delete blocks the delete and keeps the entry', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await openEntry(page, server);
      const r0Token = (await getAdapterSnapshot(page)).revision;
      const headBefore = server.repo.headOid();
      const r1Head = pushUnrelatedChange(server, 'Unrelated change before delete.\n');

      await page.getByRole('button', { name: 'Delete entry…' }).click();
      await page.getByRole('button', { name: 'Yes, delete' }).waitFor({ state: 'visible' });
      const beforeDelete = updateExchanges(server).length;
      await page.getByRole('button', { name: 'Yes, delete' }).click();
      await waitUntil(() => updateExchanges(server).length > beforeDelete);
      await waitForAdapterEvent(page, 'update-rejected');

      const conflict = latestUpdateExchange(server);
      expect(conflict.status).toBe(409);
      expect(conflict.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      expect(parseUpdatePayload(conflict).deletions.map((d) => d.path).sort()).toEqual([
        'content/posts/hello-world.json',
        'public/images/posts/hello-world/cover.png',
      ]);
      expect(decodeBase64Utf8(conflict.responseBodyBase64)).toContain('changed since this page loaded its revision');
      expect(server.repo.headOid()).toBe(r1Head);
      expect(server.repo.head().files.has('content/posts/hello-world.json')).toBe(true);
      expect(server.repo.head().files.has('public/images/posts/hello-world/cover.png')).toBe(true);
      expect(page.url()).toContain('/keystatic/collection/posts/item/hello-world');
      await expect(page.getByText(/Conflict:/)).toBeVisible();
      await page.waitForTimeout(400);
      expect(updateExchanges(server)).toHaveLength(beforeDelete + 1);
      await context.close();
    });
  });

  test('a conflict response preserves unsaved editor work and a draft with an actionable message and no silent retry', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await openEntry(page, server);
      const key = collectionDraftKey('hello-world');
      const r0Token = (await getAdapterSnapshot(page)).revision;
      await page.getByLabel('Summary').fill('Precious unsaved work');
      await waitForDraftSidecar(page, key);
      const draftBefore = await waitForDraftRecord(page, key);
      expect(JSON.stringify(draftBefore.files)).toContain('Precious unsaved work');
      pushUnrelatedChange(server, 'Conflict trigger.\n');

      const beforeSave = updateExchanges(server).length;
      await clickUpdate(page);
      await waitForConflictedSave(page, beforeSave, server);
      const conflictText = decodeBase64Utf8(latestUpdateExchange(server).responseBodyBase64);
      for (const phrase of [
        'Conflict:',
        'changed since this page loaded its revision',
        'NOT saved',
        'still in the editor',
        'Copy your changes',
        'discard the draft',
        'reload the page',
        'reapply',
      ]) {
        expect(conflictText).toContain(phrase);
      }
      await expect(page.getByLabel('Summary')).toHaveValue('Precious unsaved work');
      await expect(page.getByText('Unsaved', { exact: true })).toBeVisible();
      const snapshot = await getAdapterSnapshot(page);
      expect(snapshot.revision).toBe(r0Token);
      expect(snapshot.draftBases[JSON.stringify(key)].revision).toBe(r0Token);
      const draftAfter = await readDraftRecord(page, key);
      expect(draftAfter).not.toBeNull();
      expect(JSON.stringify(draftAfter!.files)).toContain('Precious unsaved work');
      expect(snapshot.events.some((event) => event.kind === 'update-rejected')).toBe(true);
      expect(snapshot.events.some((event) => event.kind === 'update-committed')).toBe(false);
      // No automatic retry/rebase.
      await page.waitForTimeout(700);
      expect(updateExchanges(server)).toHaveLength(beforeSave + 1);
      expect(page.url()).toContain('/keystatic/collection/posts/item/hello-world');
      await context.close();
    });
  });

  test('navigation/cache race: a delayed stale /tree response binds the old revision and cannot save over a newer push', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      const initialHead = server.repo.headOid();
      server.queueFault({ target: 'tree', delayMs: 900 });
      const navigation = page.goto(
        `${server.url}/keystatic/collection/posts/item/hello-world`,
        { waitUntil: 'networkidle' }
      );
      // The bridge handler has already captured the R0 snapshot and logged it,
      // but the response is delayed on the wire.
      await waitUntil(() => server.httpLog.some((exchange) => exchange.path === '/api/keystatic/tree'));
      const treeExchange = server.httpLog.find((exchange) => exchange.path === '/api/keystatic/tree')!;
      const r0Token = treeExchange.responseHeaders['x-keystatic-revision'];
      expect(r0Token).toBeTruthy();
      expect(server.repo.headOid()).toBe(initialHead);

      // An intervening push happens while the old tree response is in flight.
      const r1Head = pushUnrelatedChange(server, 'Push during delayed tree response.\n');
      await navigation;
      await page.getByLabel('Summary').waitFor({ state: 'visible' });
      await page.waitForFunction(() => Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter));
      await expect(page.getByLabel('Summary')).toHaveValue('Original summary');

      const snapshot = await getAdapterSnapshot(page);
      expect(snapshot.revision).toBe(r0Token);
      const key = collectionDraftKey('hello-world');
      await page.getByLabel('Summary').fill('Stale tree edit');
      await waitForDraftSidecar(page, key);
      const beforeSave = updateExchanges(server).length;
      await clickUpdate(page);
      await waitForConflictedSave(page, beforeSave, server);
      const conflict = latestUpdateExchange(server);
      expect(conflict.status).toBe(409);
      expect(conflict.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      await expect(page.getByLabel('Summary')).toHaveValue('Stale tree edit');
      expect(server.repo.headOid()).toBe(r1Head);
      expect(entrySummary(server.repo.head())).toBe('Original summary');
      await context.close();
    });
  });

  test('navigation/cache race: a delayed stale /blob response is snapshot-pinned and cannot overwrite a newer push', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      server.queueFault({ target: 'blob', delayMs: 900 });
      const navigation = page.goto(
        `${server.url}/keystatic/collection/posts/item/hello-world`,
        { waitUntil: 'networkidle' }
      );
      await waitUntil(() =>
        server.httpLog.some((exchange) => exchange.path.startsWith('/api/keystatic/blob/'))
      );
      const treeExchange = server.httpLog.find((exchange) => exchange.path === '/api/keystatic/tree')!;
      const blobExchange = server.httpLog.find((exchange) => exchange.path.startsWith('/api/keystatic/blob/'))!;
      const r0Token = treeExchange.responseHeaders['x-keystatic-revision'];
      expect(r0Token).toBeTruthy();
      expect(blobExchange.requestHeaders['x-keystatic-revision']).toBe(r0Token);

      // Newer entry content is pushed while the old blob response is delayed.
      const r1Head = pushExternalFiles(
        server,
        {
          'content/posts/hello-world.json':
            JSON.stringify(
              { title: 'Hello World', summary: 'Remote newer summary', cover: '/images/posts/hello-world/cover.png' },
              null,
              2
            ) + '\n',
        },
        'Remote entry change during delayed blob response'
      );
      await navigation;
      await page.getByLabel('Summary').waitFor({ state: 'visible' });
      await page.waitForFunction(() => Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter));
      // The UI received the R0 snapshot's blob, not the newer R1 content.
      await expect(page.getByLabel('Summary')).toHaveValue('Original summary');
      const snapshot = await getAdapterSnapshot(page);
      expect(snapshot.revision).toBe(r0Token);

      const key = collectionDraftKey('hello-world');
      await page.getByLabel('Summary').fill('Stale blob edit');
      await waitForDraftSidecar(page, key);
      const beforeSave = updateExchanges(server).length;
      await clickUpdate(page);
      await waitForConflictedSave(page, beforeSave, server);
      const conflict = latestUpdateExchange(server);
      expect(conflict.status).toBe(409);
      expect(conflict.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      await expect(page.getByLabel('Summary')).toHaveValue('Stale blob edit');
      expect(server.repo.headOid()).toBe(r1Head);
      expect(entrySummary(server.repo.head())).toBe('Remote newer summary');
      await context.close();
    });
  });

  test('navigation/cache race: reload after an external change fetches fresh tree/blob (no stale HTTP cache) and saves on the new revision', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await openEntry(page, server);
      const r0Token = (await getAdapterSnapshot(page)).revision;
      const r0Head = server.repo.headOid();
      const r1Head = pushExternalFiles(
        server,
        {
          'content/posts/hello-world.json':
            JSON.stringify(
              { title: 'Hello World', summary: 'Remote updated at R1', cover: '/images/posts/hello-world/cover.png' },
              null,
              2
            ) + '\n',
        },
        'Remote update before reload'
      );
      expect(r1Head).not.toBe(r0Head);

      await page.reload({ waitUntil: 'networkidle' });
      await page.getByLabel('Summary').waitFor({ state: 'visible' });
      await page.waitForFunction(() => Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter));
      await expect(page.getByLabel('Summary')).toHaveValue('Remote updated at R1');
      const snapshotAfterReload = await getAdapterSnapshot(page);
      expect(snapshotAfterReload.revision).toBeTruthy();
      expect(snapshotAfterReload.revision).not.toBe(r0Token);
      const newBlob = server.httpLog
        .filter((exchange) => exchange.path.startsWith('/api/keystatic/blob/'))
        .at(-1)!;
      expect(newBlob.requestHeaders['x-keystatic-revision']).toBe(snapshotAfterReload.revision);

      const key = collectionDraftKey('hello-world');
      await page.getByLabel('Summary').fill('Local edit on R1');
      await waitForDraftSidecar(page, key);
      const beforeSave = updateExchanges(server).length;
      await clickUpdate(page);
      await waitUntil(() => updateExchanges(server).length > beforeSave);
      await waitForAdapterEvent(page, 'update-committed');
      await waitForUnsavedBadgeGone(page);
      const update = latestUpdateExchange(server);
      expect(update.status).toBe(200);
      expect(update.requestHeaders['x-keystatic-revision']).toBe(snapshotAfterReload.revision);
      expect(server.repo.head().parent).toBe(r1Head);
      expect(entrySummary(server.repo.head())).toBe('Local edit on R1');
      await context.close();
    });
  });

  test('navigation/cache race: back/forward navigation restores the draft with its old revision and cannot save after an intervening push', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await openEntry(page, server);
      const key = collectionDraftKey('hello-world');
      const r0Token = (await getAdapterSnapshot(page)).revision;
      expect(r0Token).toBeTruthy();
      await page.getByLabel('Summary').fill('Draft before back');
      await waitForDraftSidecar(page, key);
      await waitForDraftRecord(page, key);
      const treeRequestsBeforeNav = server.httpLog.filter((e) => e.path === '/api/keystatic/tree').length;

      // Client-side navigation away from the item page (SPA router pushState).
      await page.getByRole('link', { name: 'Posts', exact: true }).first().click();
      await page.waitForURL(/\/keystatic\/collection\/posts$/);
      expect(server.httpLog.filter((e) => e.path === '/api/keystatic/tree').length).toBe(treeRequestsBeforeNav);

      const r1Head = pushUnrelatedChange(server, 'Push while on collection list.\n');
      await page.goBack();
      await page.waitForURL(/\/keystatic\/collection\/posts\/item\/hello-world$/);
      await page.getByLabel('Summary').waitFor({ state: 'visible' });
      await expect(page.getByLabel('Summary')).toHaveValue('Draft before back');
      expect(server.httpLog.filter((e) => e.path === '/api/keystatic/tree').length).toBe(treeRequestsBeforeNav);

      const snapshot = await getAdapterSnapshot(page);
      expect(snapshot.revision).toBe(r0Token);
      expect(snapshot.draftBases[JSON.stringify(key)].revision).toBe(r0Token);
      const beforeSave = updateExchanges(server).length;
      await clickUpdate(page);
      await waitForConflictedSave(page, beforeSave, server);
      const conflict = latestUpdateExchange(server);
      expect(conflict.status).toBe(409);
      expect(conflict.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      await expect(page.getByLabel('Summary')).toHaveValue('Draft before back');
      expect(server.repo.headOid()).toBe(r1Head);
      expect(entrySummary(server.repo.head())).toBe('Original summary');
      await context.close();
    });
  });

  test('a second same-origin GET /tree at a newer revision cannot replace the loaded R0 edit base before typing', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await openEntry(page, server);
      const key = collectionDraftKey('hello-world');
      const r0Token = (await getAdapterSnapshot(page)).revision;
      expect(r0Token).toBeTruthy();
      const r1Head = pushUnrelatedChange(server, 'Push before unused tree read.\n');

      const treeRead = await page.evaluate(async () => {
        const response = await fetch('/api/keystatic/tree', { headers: { 'no-cors': '1' } });
        return {
          status: response.status,
          revision: response.headers.get('x-keystatic-revision'),
        };
      });
      expect(treeRead.status).toBe(200);
      expect(treeRead.revision).toBeTruthy();
      expect(treeRead.revision).not.toBe(r0Token);

      const snapshotBeforeTyping = await getAdapterSnapshot(page);
      expect(snapshotBeforeTyping.revision).toBe(r0Token);
      expect(
        snapshotBeforeTyping.events.some((event) => event.kind === 'tree-response-ignored')
      ).toBe(true);

      await page.getByLabel('Summary').fill('Fresh edit after unused tree read');
      await waitForDraftSidecar(page, key);
      const snapshotAfterTyping = await getAdapterSnapshot(page);
      expect(snapshotAfterTyping.revision).toBe(r0Token);
      expect(snapshotAfterTyping.draftBases[JSON.stringify(key)].revision).toBe(r0Token);

      const beforeSave = updateExchanges(server).length;
      await clickUpdate(page);
      await waitForConflictedSave(page, beforeSave, server);
      const conflict = latestUpdateExchange(server);
      expect(conflict.status).toBe(409);
      expect(conflict.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      await expect(page.getByLabel('Summary')).toHaveValue('Fresh edit after unused tree read');
      expect(server.repo.headOid()).toBe(r1Head);
      expect(entrySummary(server.repo.head())).toBe('Original summary');
      await context.close();
    });
  });

  test('overlapping tree reads: a newer GET /tree that resolves first is ignored while the R0 form loads', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      server.queueFault({ target: 'tree', delayMs: 900 });
      const navigation = page.goto(
        `${server.url}/keystatic/collection/posts/item/hello-world`,
        { waitUntil: 'domcontentloaded' }
      );
      await waitUntil(() => server.httpLog.some((exchange) => exchange.path === '/api/keystatic/tree'), {
        message: 'initial tree request did not arrive',
      });
      const firstTree = server.httpLog.find((exchange) => exchange.path === '/api/keystatic/tree')!;
      const r0Token = firstTree.responseHeaders['x-keystatic-revision'];
      expect(r0Token).toBeTruthy();

      const r1Head = pushUnrelatedChange(server, 'Push during overlapping tree reads.\n');
      const overlappingRead = await page.evaluate(async () => {
        const response = await fetch('/api/keystatic/tree', { headers: { 'no-cors': '1' } });
        return {
          status: response.status,
          revision: response.headers.get('x-keystatic-revision'),
        };
      });
      expect(overlappingRead.status).toBe(200);
      expect(overlappingRead.revision).toBeTruthy();
      expect(overlappingRead.revision).not.toBe(r0Token);
      const midSnapshot = await getAdapterSnapshot(page);
      expect(midSnapshot.revision).not.toBe(overlappingRead.revision);

      await navigation;
      await page.getByLabel('Summary').waitFor({ state: 'visible' });
      await page.waitForFunction(() =>
        Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter)
      );
      await expect(page.getByLabel('Summary')).toHaveValue('Original summary');
      const snapshot = await getAdapterSnapshot(page);
      expect(snapshot.revision).toBe(r0Token);
      expect(snapshot.events.some((event) => event.kind === 'tree-response-ignored')).toBe(true);

      const key = collectionDraftKey('hello-world');
      await page.getByLabel('Summary').fill('Overlapping tree stale edit');
      await waitForDraftSidecar(page, key);
      const beforeSave = updateExchanges(server).length;
      await clickUpdate(page);
      await waitForConflictedSave(page, beforeSave, server);
      const conflict = latestUpdateExchange(server);
      expect(conflict.status).toBe(409);
      expect(conflict.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      await expect(page.getByLabel('Summary')).toHaveValue('Overlapping tree stale edit');
      expect(server.repo.headOid()).toBe(r1Head);
      expect(entrySummary(server.repo.head())).toBe('Original summary');
      await context.close();
    });
  });

  test('fetch interception is scoped to the editor origin: foreign /api/keystatic requests do not change the revision', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const foreignRequests: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
      await context.route('https://foreign.example/**', async (route) => {
        const request = route.request();
        foreignRequests.push({
          method: request.method(),
          url: request.url(),
          headers: request.headers(),
        });
        if (request.method() === 'OPTIONS') {
          await route.fulfill({
            status: 204,
            headers: {
              'access-control-allow-origin': '*',
              'access-control-allow-methods': 'GET, POST, OPTIONS',
              'access-control-allow-headers': '*',
            },
          });
          return;
        }
        await route.fulfill({
          status: 200,
          headers: {
            'content-type': request.method() === 'GET' ? 'application/json' : 'text/plain',
            'access-control-allow-origin': '*',
            'access-control-expose-headers': 'x-keystatic-revision',
            'x-keystatic-revision': 'forged-cross-origin-token',
          },
          body: '[]',
        });
      });
      const page = await context.newPage();
      await openEntry(page, server);
      const r0Token = (await getAdapterSnapshot(page)).revision;
      expect(r0Token).toBeTruthy();

      const foreignResult = await page.evaluate(async () => {
        const tree = await fetch('https://foreign.example/api/keystatic/tree');
        const update = await fetch('https://foreign.example/api/keystatic/update', {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: JSON.stringify({ additions: [], deletions: [] }),
        });
        return {
          treeStatus: tree.status,
          treeRevision: tree.headers.get('x-keystatic-revision'),
          updateStatus: update.status,
          updateRevision: update.headers.get('x-keystatic-revision'),
        };
      });
      expect(foreignResult).toEqual({
        treeStatus: 200,
        treeRevision: 'forged-cross-origin-token',
        updateStatus: 200,
        updateRevision: 'forged-cross-origin-token',
      });
      const snapshot = await getAdapterSnapshot(page);
      expect(snapshot.revision).toBe(r0Token);
      const foreignTreeRequest = foreignRequests.find((request) => request.method === 'GET');
      const foreignUpdateRequest = foreignRequests.find((request) => request.method === 'POST');
      expect(foreignTreeRequest).toBeDefined();
      expect(foreignUpdateRequest).toBeDefined();
      expect(foreignTreeRequest!.headers['x-keystatic-revision']).toBeUndefined();
      expect(foreignUpdateRequest!.headers['x-keystatic-revision']).toBeUndefined();
      expect(server.httpLog.some((exchange) => exchange.path === '/api/keystatic/update')).toBe(false);
      await context.close();
    });
  });

  test('guarded delete succeeds when the revision is current (adapter attaches the revision header)', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await openEntry(page, server, 'second-post');
      const r0Token = (await getAdapterSnapshot(page)).revision;
      const seed = server.repo.headOid();
      await page.getByRole('button', { name: 'Delete entry…' }).click();
      await page.getByRole('button', { name: 'Yes, delete' }).waitFor({ state: 'visible' });
      const beforeDelete = updateExchanges(server).length;
      await page.getByRole('button', { name: 'Yes, delete' }).click();
      await waitUntil(() => updateExchanges(server).length > beforeDelete);
      await waitForAdapterEvent(page, 'update-committed');
      await page.waitForURL(/\/keystatic\/collection\/posts$/);
      const exchange = latestUpdateExchange(server);
      expect(exchange.status).toBe(200);
      expect(exchange.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      expect(parseUpdatePayload(exchange).deletions.map((d) => d.path).sort()).toEqual([
        'content/posts/second-post.json',
        'public/images/posts/second-post/cover.png',
      ]);
      expect(server.repo.head().parent).toBe(seed);
      expect(server.repo.head().files.has('content/posts/second-post.json')).toBe(false);
      await context.close();
    });
  });

  test('restored draft whose known base still matches the current head saves normally', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await openEntry(page, server);
      const key = collectionDraftKey('hello-world');
      const r0Token = (await getAdapterSnapshot(page)).revision;
      expect(r0Token).toBeTruthy();
      await page.getByLabel('Summary').fill('Known draft across reload');
      await waitForDraftSidecar(page, key);
      await waitForDraftRecord(page, key);

      await page.reload({ waitUntil: 'networkidle' });
      await page.getByLabel('Summary').waitFor({ state: 'visible' });
      await page.waitForFunction(() => Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter));
      await expect(page.getByLabel('Summary')).toHaveValue('Known draft across reload');
      await page.waitForTimeout(200);
      const snapshot = await getAdapterSnapshot(page);
      expect(snapshot.revision).toBe(r0Token);
      expect(snapshot.draftBases[JSON.stringify(key)]).toMatchObject({
        revision: r0Token,
        unknown: false,
      });

      const beforeSave = updateExchanges(server).length;
      await clickUpdate(page);
      await waitUntil(() => updateExchanges(server).length > beforeSave);
      await waitForAdapterEvent(page, 'update-committed');
      await waitForUnsavedBadgeGone(page);
      const update = latestUpdateExchange(server);
      expect(update.status).toBe(200);
      expect(update.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      expect(entrySummary(server.repo.head())).toBe('Known draft across reload');
      await context.close();
    });
  });

  test('discarding a blocked restored draft and reloading allows a fresh edit at the current revision', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const firstTab = await context.newPage();
      await openEntry(firstTab, server);
      const key = collectionDraftKey('hello-world');
      await firstTab.getByLabel('Summary').fill('Draft to discard');
      await waitForDraftSidecar(firstTab, key);
      await waitForDraftRecord(firstTab, key);
      await firstTab.close();

      // Restored in a new tab => unknown base, blocked.
      const page = await context.newPage();
      await openEntry(page, server);
      await page.waitForFunction(() => Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter));
      await expect(page.getByLabel('Summary')).toHaveValue('Draft to discard');
      expect((await getAdapterSnapshot(page)).draftBases[JSON.stringify(key)].unknown).toBe(true);

      // Follow the conflict guidance: discard the draft, reload, then edit afresh.
      await page.getByRole('button', { name: 'Reset changes' }).click();
      await expect(page.getByLabel('Summary')).toHaveValue('Original summary');
      await waitUntil(async () => (await readDraftRecord(page, key)) === null, {
        message: 'draft record was not deleted after Reset changes',
      });
      await page.reload({ waitUntil: 'networkidle' });
      await page.getByLabel('Summary').waitFor({ state: 'visible' });
      await page.waitForFunction(() => Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter));
      await expect(page.getByLabel('Summary')).toHaveValue('Original summary');

      await page.getByLabel('Summary').fill('Fresh after discard');
      await waitForDraftSidecar(page, key);
      const snapshot = await getAdapterSnapshot(page);
      expect(snapshot.draftBases[JSON.stringify(key)]).toMatchObject({ unknown: false });
      expect(snapshot.draftBases[JSON.stringify(key)].revision).toBe(snapshot.revision);
      const beforeSave = updateExchanges(server).length;
      await clickUpdate(page);
      await waitUntil(() => updateExchanges(server).length > beforeSave);
      await waitForAdapterEvent(page, 'update-committed');
      await waitForUnsavedBadgeGone(page);
      expect(latestUpdateExchange(server).status).toBe(200);
      expect(entrySummary(server.repo.head())).toBe('Fresh after discard');
      await context.close();
    });
  });

  test('discarding a restored draft, reloading, and deleting the entry succeeds without an orphaned sidecar 409', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const firstTab = await context.newPage();
      await openEntry(firstTab, server);
      const key = collectionDraftKey('hello-world');
      await firstTab.getByLabel('Summary').fill('Draft to discard before delete');
      await waitForDraftSidecar(firstTab, key);
      await waitForDraftRecord(firstTab, key);
      await firstTab.close();

      const page = await context.newPage();
      await openEntry(page, server);
      await page.waitForFunction(() =>
        Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter)
      );
      await expect(page.getByLabel('Summary')).toHaveValue('Draft to discard before delete');
      expect((await getAdapterSnapshot(page)).draftBases[JSON.stringify(key)].unknown).toBe(true);

      await page.getByRole('button', { name: 'Reset changes' }).click();
      await expect(page.getByLabel('Summary')).toHaveValue('Original summary');
      await waitUntil(async () => (await readDraftRecord(page, key)) === null, {
        message: 'draft record was not deleted after Reset changes',
      });
      await page.reload({ waitUntil: 'networkidle' });
      await page.getByLabel('Summary').waitFor({ state: 'visible' });
      await page.waitForFunction(() =>
        Boolean((window as unknown as { __ksbAdapter?: unknown }).__ksbAdapter)
      );
      await expect(page.getByLabel('Summary')).toHaveValue('Original summary');
      await waitForAdapterEvent(page, 'draft-scan-removed-orphaned-sidecar');
      expect((await getAdapterSnapshot(page)).draftBases[JSON.stringify(key)]).toBeUndefined();

      await page.getByRole('button', { name: 'Delete entry…' }).click();
      await page.getByRole('button', { name: 'Yes, delete' }).waitFor({ state: 'visible' });
      const beforeDelete = updateExchanges(server).length;
      await page.getByRole('button', { name: 'Yes, delete' }).click();
      await waitUntil(() => updateExchanges(server).length > beforeDelete);
      await waitForAdapterEvent(page, 'update-committed');
      await page.waitForURL(/\/keystatic\/collection\/posts$/);
      expect(latestUpdateExchange(server).status).toBe(200);
      expect(server.repo.head().files.has('content/posts/hello-world.json')).toBe(false);
      await context.close();
    });
  });

  test('singleton update is also blocked by an unrelated push and preserves its draft/work', async () => {
    await withGuardedBrowser(async ({ server, browser }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await openSingleton(page, server, 'settings');
      const r0Token = (await getAdapterSnapshot(page)).revision;
      expect(r0Token).toBeTruthy();
      const headBefore = server.repo.headOid();
      const r1Head = pushUnrelatedChange(server, 'Unrelated push before singleton save.\n');
      expect(r1Head).not.toBe(headBefore);

      const key = singletonDraftKey('settings');
      await page.getByLabel('Site title').fill('Blocked singleton title');
      await waitForDraftSidecar(page, key);
      const beforeSave = updateExchanges(server).length;
      await clickUpdate(page);
      await waitForConflictedSave(page, beforeSave, server);
      const conflict = latestUpdateExchange(server);
      expect(conflict.status).toBe(409);
      expect(conflict.requestHeaders['x-keystatic-revision']).toBe(r0Token);
      await expect(page.getByLabel('Site title')).toHaveValue('Blocked singleton title');
      await expect(page.getByText(/Conflict:/)).toBeVisible();
      expect(server.repo.headOid()).toBe(r1Head);
      expect(Buffer.from(server.repo.head().files.get('content/settings.json')!).toString('utf8')).toContain(
        'Bridge Demo'
      );
      const snapshot = await getAdapterSnapshot(page);
      expect(snapshot.draftBases[JSON.stringify(key)].revision).toBe(r0Token);
      expect((await readDraftRecord(page, key)) !== null).toBe(true);
      await page.waitForTimeout(400);
      expect(updateExchanges(server)).toHaveLength(1);
      await context.close();
    });
  });
});
