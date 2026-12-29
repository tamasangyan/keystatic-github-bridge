import { MESSAGES } from '../shared/messages';

/**
 * Editor-only browser adapter prototype for the concurrency gate.
 *
 * It does not patch Keystatic. It wraps browser primitives that the unmodified
 * @keystatic/core@0.6.10 editor already uses:
 *  - fetch(): binds this tab to the signed revision returned by GET /tree,
 *    attaches it to blob/update requests, and never retries/rebases.
 *  - IndexedDB draft writes/reads/deletes: records which signed revision each
 *    draft was created against, in a per-tab sessionStorage sidecar. Restored
 *    drafts keep their original base revision (or become "unknown") even
 *    though Keystatic spuriously deletes the draft on mount and immediately
 *    rewrites a restored draft with the current tree's beforeTreeKey.
 *
 * The current revision and the draft-base sidecar live in per-tab memory /
 * sessionStorage, never in a cookie or cross-tab storage, so tabs and sessions
 * are independent. A draft restored in another tab/session has no sidecar and
 * is therefore treated as an unknown base and blocked. No GitHub credentials
 * or signing secrets exist in browser code.
 */

const DRAFT_DB = 'keystatic';
const DRAFT_STORE = 'items';
const SIDECAR_PREFIX = 'ksb-adapter:draft-base:';
const REVISION_HEADER = 'x-keystatic-revision';

export interface DraftBase {
  revision: string | null;
  unknown: boolean;
  beforeTreeKey: string | null;
  source: 'draft-write' | 'startup-scan' | 'observed-read';
}

export interface AdapterEvent {
  kind: string;
  [key: string]: unknown;
}

export interface AdapterHandle {
  ready: Promise<void>;
  getRevision: () => string | null;
  getEvents: () => AdapterEvent[];
  getDraftBase: (draftKey: unknown[] | string) => DraftBase | null;
  listDraftBases: () => Record<string, DraftBase>;
}

interface InternalState {
  revision: string | null;
  events: AdapterEvent[];
  patchedIdb: boolean;
  patchedFetch: boolean;
  /** Draft keys that existed in IndexedDB when this page loaded/read them. */
  restoredKeys: Set<string>;
}

let activeHandle: AdapterHandle | null = null;
let activeState: InternalState | null = null;

function serializeKey(key: unknown): string {
  return JSON.stringify(key);
}

function sidecarStorageKey(serializedKey: string): string {
  return SIDECAR_PREFIX + encodeURIComponent(serializedKey);
}

function readSidecar(serializedKey: string): DraftBase | null {
  try {
    const raw = window.sessionStorage.getItem(sidecarStorageKey(serializedKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DraftBase>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      revision: typeof parsed.revision === 'string' ? parsed.revision : null,
      unknown: parsed.unknown === true || typeof parsed.revision !== 'string',
      beforeTreeKey: typeof parsed.beforeTreeKey === 'string' ? parsed.beforeTreeKey : null,
      source:
        parsed.source === 'startup-scan' || parsed.source === 'observed-read'
          ? parsed.source
          : 'draft-write',
    };
  } catch {
    return null;
  }
}

function writeSidecar(serializedKey: string, value: DraftBase): void {
  try {
    window.sessionStorage.setItem(sidecarStorageKey(serializedKey), JSON.stringify(value));
  } catch {
    // If sessionStorage is unavailable, the adapter fails closed on save
    // because no sidecar can be read (unknown restored draft).
  }
}

function removeSidecar(serializedKey: string): void {
  try {
    window.sessionStorage.removeItem(sidecarStorageKey(serializedKey));
  } catch {
    // ignore
  }
}

function listSidecars(): Record<string, DraftBase> {
  const out: Record<string, DraftBase> = {};
  try {
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const storageKey = window.sessionStorage.key(i);
      if (!storageKey || !storageKey.startsWith(SIDECAR_PREFIX)) continue;
      const serialized = decodeURIComponent(storageKey.slice(SIDECAR_PREFIX.length));
      const value = readSidecar(serialized);
      if (value) out[serialized] = value;
    }
  } catch {
    // ignore
  }
  return out;
}

function log(state: InternalState, kind: string, details: Record<string, unknown> = {}): void {
  state.events.push({ kind, at: Math.round(performance.now()), ...details });
  if (state.events.length > 200) {
    state.events.splice(0, state.events.length - 200);
  }
}

function idbStoreInfo(store: IDBObjectStore): { dbName: string; storeName: string } | null {
  try {
    return { dbName: store.transaction.db.name, storeName: store.name };
  } catch {
    return null;
  }
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });
}

function openDraftDatabase(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open(DRAFT_DB);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(DRAFT_STORE)) {
        db.createObjectStore(DRAFT_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open draft database'));
  });
}

async function scanExistingDrafts(state: InternalState): Promise<void> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDraftDatabase();
    if (!db.objectStoreNames.contains(DRAFT_STORE)) return;
    const tx = db.transaction(DRAFT_STORE, 'readonly');
    const store = tx.objectStore(DRAFT_STORE);
    const keysPromise = requestToPromise(store.getAllKeys());
    const valuesPromise = requestToPromise(store.getAll());
    const [keys, values] = await Promise.all([keysPromise, valuesPromise, transactionDone(tx)]);
    for (let i = 0; i < keys.length; i += 1) {
      const serialized = serializeKey(keys[i]);
      if (readSidecar(serialized)) continue;
      const value = values[i] as { beforeTreeKey?: unknown } | undefined;
      const beforeTreeKey = typeof value?.beforeTreeKey === 'string' ? value.beforeTreeKey : null;
      writeSidecar(serialized, {
        revision: null,
        unknown: true,
        beforeTreeKey,
        source: 'startup-scan',
      });
      log(state, 'draft-scan-marked-unknown', { draftKey: serialized });
    }
  } catch (err) {
    log(state, 'draft-scan-error', { message: err instanceof Error ? err.message : String(err) });
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function patchIndexedDb(state: InternalState): void {
  if (state.patchedIdb) return;
  state.patchedIdb = true;
  const proto = IDBObjectStore.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const originalGet = proto.get;
  const originalPut = proto.put;
  const originalDelete = proto.delete;

  proto.get = function patchedGet(this: IDBObjectStore, ...args: unknown[]) {
    const request = originalGet.apply(this, args) as IDBRequest;
    const info = idbStoreInfo(this);
    if (info && info.dbName === DRAFT_DB && info.storeName === DRAFT_STORE) {
      const serialized = serializeKey(args[0]);
      request.addEventListener('success', () => {
        const value = request.result as { beforeTreeKey?: unknown } | undefined;
        const hasValue = value !== undefined && value !== null;
        if (hasValue) {
          state.restoredKeys.add(serialized);
          const existing = readSidecar(serialized);
          if (!existing) {
            const beforeTreeKey = typeof value.beforeTreeKey === 'string' ? value.beforeTreeKey : null;
            writeSidecar(serialized, {
              revision: null,
              unknown: true,
              beforeTreeKey,
              source: 'observed-read',
            });
            log(state, 'draft-read-marked-unknown', { draftKey: serialized });
          } else {
            log(state, 'draft-read-restored-with-base', {
              draftKey: serialized,
              revisionPresent: existing.revision !== null,
              unknown: existing.unknown,
            });
          }
        } else {
          log(state, 'draft-read-empty', { draftKey: serialized });
        }
      });
    }
    return request;
  };

  proto.put = function patchedPut(this: IDBObjectStore, ...args: unknown[]) {
    const result = originalPut.apply(this, args);
    const info = idbStoreInfo(this);
    if (info && info.dbName === DRAFT_DB && info.storeName === DRAFT_STORE) {
      const value = args[0] as { beforeTreeKey?: unknown } | undefined;
      const serialized = serializeKey(args[1]);
      const beforeTreeKey = typeof value?.beforeTreeKey === 'string' ? value.beforeTreeKey : null;
      const existing = readSidecar(serialized);
      if (existing && state.restoredKeys.has(serialized)) {
        // This page restored a draft for this key. Keystatic spuriously deletes
        // it on mount and then re-saves it with the *current* tree's
        // beforeTreeKey. Keep the draft's original base revision (or unknown
        // marker) across both.
        log(state, 'draft-put-kept-original-base', {
          draftKey: serialized,
          keptRevisionPresent: existing.revision !== null,
          keptUnknown: existing.unknown,
          tabRevisionPresent: state.revision !== null,
        });
      } else if (state.restoredKeys.has(serialized)) {
        // Restored draft without a sidecar: fail closed, never adopt the tab's
        // current revision.
        writeSidecar(serialized, {
          revision: null,
          unknown: true,
          beforeTreeKey,
          source: 'observed-read',
        });
        log(state, 'draft-put-kept-unknown-base', { draftKey: serialized });
      } else {
        // Fresh edit in this tab (including the first edit after discarding a
        // draft and reloading): bind it to this tab's current revision. Any
        // orphaned sidecar from an earlier draft is deliberately overwritten.
        const unknown = state.revision === null;
        writeSidecar(serialized, {
          revision: state.revision,
          unknown,
          beforeTreeKey,
          source: 'draft-write',
        });
        log(state, 'draft-put-recorded-base', {
          draftKey: serialized,
          revisionPresent: state.revision !== null,
          unknown,
        });
      }
    }
    return result;
  };

  proto.delete = function patchedDelete(this: IDBObjectStore, ...args: unknown[]) {
    const result = originalDelete.apply(this, args);
    const info = idbStoreInfo(this);
    if (info && info.dbName === DRAFT_DB && info.storeName === DRAFT_STORE) {
      const serialized = serializeKey(args[0]);
      // Keystatic 0.6.10 calls delDraft on mount before its async hasChanged
      // check resolves, even when a restored draft is displayed. Preserve the
      // sidecar here; fresh edits overwrite orphaned sidecars after reload,
      // and successful updates clear the sidecar explicitly.
      log(state, 'draft-delete-observed-preserved-base', {
        draftKey: serialized,
        hadSidecar: readSidecar(serialized) !== null,
      });
    }
    return result;
  };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Derive the draft store key from the current Keystatic local-mode URL. */
export function draftKeyFromLocation(location: Pick<Location, 'pathname' | 'search'>): string[] | null {
  const parts = location.pathname
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean)
    .map(safeDecode);
  if (parts[0] !== 'keystatic') return null;
  if (parts[1] === 'collection' && parts[2]) {
    if (parts[3] === 'item' && parts[4] && parts.length === 5) {
      return ['collection', parts[2], parts[4]];
    }
    if (parts[3] === 'create' && parts.length === 4) {
      const duplicate = new URLSearchParams(location.search).get('duplicate');
      return ['collection-create', parts[2], ...(duplicate ? [duplicate] : [])];
    }
    return null;
  }
  if (parts[1] === 'singleton' && parts[2] && parts.length === 3) {
    return ['singleton', parts[2]];
  }
  return null;
}

function resolveRequestUrl(input: RequestInfo | URL): URL {
  if (input instanceof Request) return new URL(input.url);
  return new URL(String(input), window.location.href);
}

function buildRequest(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  extraHeaders: Record<string, string>
): Request {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  }
  for (const [key, value] of Object.entries(extraHeaders)) {
    headers.set(key, value);
  }
  const mergedInit: RequestInit = {
    ...(init ?? {}),
    headers,
    cache: 'no-store',
  };
  if (input instanceof Request) {
    return new Request(input, mergedInit);
  }
  return new Request(new URL(String(input), window.location.href).toString(), mergedInit);
}

function patchFetch(state: InternalState): void {
  if (state.patchedFetch) return;
  state.patchedFetch = true;
  const originalFetch = window.fetch.bind(window);

  window.fetch = async function patchedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    let url: URL;
    try {
      url = resolveRequestUrl(input);
    } catch {
      return originalFetch(input as RequestInfo, init);
    }
    const method = (
      init?.method ??
      (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();

    if (url.pathname === '/api/keystatic/tree' && method === 'GET') {
      const request = buildRequest(input, init, {});
      const response = await originalFetch(request);
      if (response.ok) {
        const token = response.headers.get(REVISION_HEADER);
        state.revision = token && token.length > 0 ? token : null;
        log(state, 'tree-response-bound', {
          revisionPresent: state.revision !== null,
          status: response.status,
        });
      } else {
        state.revision = null;
        log(state, 'tree-response-failed', { status: response.status });
      }
      return response;
    }

    if (url.pathname.startsWith('/api/keystatic/blob/') && method === 'GET') {
      const extra: Record<string, string> = {};
      if (state.revision) extra[REVISION_HEADER] = state.revision;
      const request = buildRequest(input, init, extra);
      const response = await originalFetch(request);
      log(state, 'blob-request', {
        path: url.pathname,
        revisionAttached: Boolean(state.revision),
        status: response.status,
      });
      return response;
    }

    if (url.pathname === '/api/keystatic/update' && method === 'POST') {
      const locationDraftKey = draftKeyFromLocation(window.location);
      const serializedKey = locationDraftKey ? serializeKey(locationDraftKey) : null;
      const sidecar = serializedKey ? readSidecar(serializedKey) : null;

      if (sidecar && (sidecar.unknown || !sidecar.revision)) {
        log(state, 'update-blocked-unknown-draft-base', {
          draftKey: serializedKey,
          source: sidecar.source,
        });
        return new Response(MESSAGES.unknownDraftBase, {
          status: 409,
          statusText: 'Conflict',
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'cache-control': 'no-store',
            'x-keystatic-conflict': 'draft-base-unknown',
          },
        });
      }

      let token: string | null;
      if (sidecar && sidecar.revision) {
        token = sidecar.revision;
        log(state, 'update-uses-draft-base-revision', {
          draftKey: serializedKey,
          matchesTabRevision: token === state.revision,
          tabRevisionPresent: state.revision !== null,
        });
      } else {
        token = state.revision;
        log(state, 'update-uses-tab-revision', {
          draftKey: serializedKey,
          hasSidecar: sidecar !== null,
          revisionPresent: token !== null,
        });
      }

      const extra: Record<string, string> = {};
      if (token) extra[REVISION_HEADER] = token;
      const request = buildRequest(input, init, extra);
      const response = await originalFetch(request);
      if (response.ok) {
        const newToken = response.headers.get(REVISION_HEADER);
        state.revision = newToken && newToken.length > 0 ? newToken : null;
        if (serializedKey) {
          // The saved context is now reconciled with the new commit; the draft
          // (if any) is being cleared/replaced by Keystatic. Future edits in
          // this tab bind to the new revision.
          state.restoredKeys.delete(serializedKey);
          removeSidecar(serializedKey);
        }
        log(state, 'update-committed', {
          status: response.status,
          newRevisionBound: state.revision !== null,
        });
      } else {
        // Fail closed: preserve the existing revision, never retry/rebase.
        log(state, 'update-rejected', {
          status: response.status,
          conflict: response.headers.get('x-keystatic-conflict'),
        });
      }
      return response;
    }

    return originalFetch(input as RequestInfo, init);
  };
}

/**
 * Install the adapter for the current tab/page. Must run before the Keystatic
 * UI mounts so drafts can be inspected before Keystatic rewrites them.
 */
export async function installKeystaticBridgeAdapter(): Promise<AdapterHandle> {
  if (activeHandle && activeState) {
    await activeHandle.ready;
    return activeHandle;
  }
  const state: InternalState = {
    revision: null,
    events: [],
    patchedIdb: false,
    patchedFetch: false,
    restoredKeys: new Set<string>(),
  };
  patchIndexedDb(state);
  patchFetch(state);
  const ready = scanExistingDrafts(state);
  const handle: AdapterHandle = {
    ready,
    getRevision: () => state.revision,
    getEvents: () => state.events.slice(),
    getDraftBase: (draftKey) => readSidecar(serializeKey(draftKey)),
    listDraftBases: () => listSidecars(),
  };
  activeHandle = handle;
  activeState = state;
  await ready;
  return handle;
}
