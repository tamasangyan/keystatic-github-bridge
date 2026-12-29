import { MESSAGES } from '../shared/messages';

/**
 * Editor-only browser adapter prototype for the concurrency gate.
 *
 * It does not patch Keystatic. It wraps browser primitives that the unmodified
 * @keystatic/core@0.6.10 editor already uses:
 *  - fetch(): binds this tab to the signed revision returned by the first
 *    GET /tree for the loaded editor context, attaches it to blob/update
 *    requests, and never retries/rebases. Only same-origin editor requests are
 *    intercepted.
 *  - IndexedDB draft writes/reads/deletes: records which signed revision each
 *    persisted draft instance was created against, in per-tab memory plus a
 *    best-effort sessionStorage sidecar. Each draft record carries an adapter
 *    instance id so a sidecar only applies to the exact record instance it was
 *    written for; a replaced/missing/unprovable record is treated as unknown
 *    and blocked. Restored drafts keep their original base revision (or become
 *    "unknown") even though Keystatic spuriously deletes the draft on mount and
 *    immediately rewrites a restored draft with the current tree's
 *    beforeTreeKey.
 *
 * The current revision and the draft-base sidecar live in per-tab memory /
 * sessionStorage, never in a cookie or cross-tab storage, so tabs and sessions
 * are independent. A draft restored in another tab/session has no matching
 * sidecar and is therefore treated as an unknown base and blocked. No GitHub
 * credentials or signing secrets exist in browser code.
 */

const DRAFT_DB = 'keystatic';
const DRAFT_STORE = 'items';
const SIDECAR_PREFIX = 'ksb-adapter:draft-base:';
const REVISION_HEADER = 'x-keystatic-revision';
const DRAFT_INSTANCE_FIELD = '__ksbDraftInstanceId';

export interface DraftBase {
  revision: string | null;
  unknown: boolean;
  beforeTreeKey: string | null;
  source: 'draft-write' | 'startup-scan' | 'observed-read';
  /** Identity of the exact persisted draft record this base belongs to. */
  instanceId: string | null;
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

interface DraftSnapshot {
  key: unknown;
  record: unknown;
  base: DraftBase;
}

interface InternalState {
  revision: string | null;
  events: AdapterEvent[];
  patchedIdb: boolean;
  patchedFetch: boolean;
  /** True once the first GET /tree request for this page context was issued. */
  treeRequestStarted: boolean;
  /** Draft keys restored in this page context. */
  restoredKeys: Set<string>;
  /**
   * Authoritative per-page draft-base map. sessionStorage is only best-effort
   * persistence across reloads; when it is unavailable the in-memory entries
   * still fail closed instead of falling back to the latest tree revision.
   */
  draftBases: Map<string, DraftBase>;
  /** Latest draft record written by this tab per key, for conflict recovery. */
  tabDrafts: Map<string, DraftSnapshot>;
  storageWarningsLogged: Set<string>;
}

let activeHandle: AdapterHandle | null = null;
let activeState: InternalState | null = null;
let rawIdbGet: typeof IDBObjectStore.prototype.get | null = null;
let rawIdbPut: typeof IDBObjectStore.prototype.put | null = null;
let rawIdbDelete: typeof IDBObjectStore.prototype.delete | null = null;
let instanceCounter = 0;

function serializeKey(key: unknown): string {
  return JSON.stringify(key);
}

function sidecarStorageKey(serializedKey: string): string {
  return SIDECAR_PREFIX + encodeURIComponent(serializedKey);
}

function log(state: InternalState, kind: string, details: Record<string, unknown> = {}): void {
  state.events.push({ kind, at: Math.round(performance.now()), ...details });
  if (state.events.length > 200) {
    state.events.splice(0, state.events.length - 200);
  }
}

function logStorageFailure(state: InternalState, serializedKey: string): void {
  if (state.storageWarningsLogged.has(serializedKey)) return;
  state.storageWarningsLogged.add(serializedKey);
  log(state, 'sidecar-storage-error', { draftKey: serializedKey });
}

function normalizeSidecar(parsed: Partial<DraftBase>): DraftBase {
  const revision =
    typeof parsed.revision === 'string' && parsed.revision.length > 0 ? parsed.revision : null;
  const instanceId =
    typeof parsed.instanceId === 'string' && parsed.instanceId.length > 0 ? parsed.instanceId : null;
  const source =
    parsed.source === 'startup-scan' || parsed.source === 'observed-read'
      ? parsed.source
      : 'draft-write';
  const unknown = parsed.unknown === true || revision === null || instanceId === null;
  return {
    revision: unknown ? null : revision,
    unknown,
    beforeTreeKey: typeof parsed.beforeTreeKey === 'string' ? parsed.beforeTreeKey : null,
    source,
    instanceId,
  };
}

function readPersistedSidecar(serializedKey: string): DraftBase | null {
  try {
    const raw = window.sessionStorage.getItem(sidecarStorageKey(serializedKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DraftBase>;
    if (!parsed || typeof parsed !== 'object') return null;
    return normalizeSidecar(parsed);
  } catch {
    return null;
  }
}

function listPersistedSidecarKeys(): string[] {
  const out: string[] = [];
  try {
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const storageKey = window.sessionStorage.key(i);
      if (!storageKey || !storageKey.startsWith(SIDECAR_PREFIX)) continue;
      try {
        out.push(decodeURIComponent(storageKey.slice(SIDECAR_PREFIX.length)));
      } catch {
        // Ignore malformed keys.
      }
    }
  } catch {
    // sessionStorage is unavailable; in-memory state is authoritative.
  }
  return out;
}

function writePersistedSidecar(state: InternalState, serializedKey: string, value: DraftBase): void {
  try {
    window.sessionStorage.setItem(sidecarStorageKey(serializedKey), JSON.stringify(value));
  } catch {
    logStorageFailure(state, serializedKey);
  }
}

function removePersistedSidecar(state: InternalState, serializedKey: string): void {
  try {
    window.sessionStorage.removeItem(sidecarStorageKey(serializedKey));
  } catch {
    logStorageFailure(state, serializedKey);
  }
}

function setDraftBase(state: InternalState, serializedKey: string, value: DraftBase): void {
  state.draftBases.set(serializedKey, value);
  writePersistedSidecar(state, serializedKey, value);
}

function clearDraftBase(state: InternalState, serializedKey: string): void {
  state.draftBases.delete(serializedKey);
  removePersistedSidecar(state, serializedKey);
}

function getRecordInstanceId(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const id = (value as Record<string, unknown>)[DRAFT_INSTANCE_FIELD];
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function getBeforeTreeKey(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const before = (value as { beforeTreeKey?: unknown }).beforeTreeKey;
  return typeof before === 'string' ? before : null;
}

function baseMatchesRecord(base: DraftBase | null, recordId: string | null): boolean {
  return Boolean(base && recordId && base.instanceId === recordId);
}

function createInstanceId(state: InternalState): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // Fall through to a non-crypto unique id.
  }
  instanceCounter += 1;
  return `ksb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${instanceCounter}-${state.events.length}`;
}

function attachDraftInstance(value: unknown, instanceId: string): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>), [DRAFT_INSTANCE_FIELD]: instanceId };
  }
  return value;
}

function idbStoreInfo(store: IDBObjectStore): { dbName: string; storeName: string } | null {
  try {
    return { dbName: store.transaction.db.name, storeName: store.name };
  } catch {
    return null;
  }
}

function isDraftStore(store: IDBObjectStore): boolean {
  const info = idbStoreInfo(store);
  return Boolean(info && info.dbName === DRAFT_DB && info.storeName === DRAFT_STORE);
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

function rawDraftGet(store: IDBObjectStore, key: unknown): IDBRequest {
  if (!rawIdbGet) throw new Error('IndexedDB get hook was not initialized');
  return rawIdbGet.call(store, key as IDBValidKey) as IDBRequest;
}

function rawDraftPut(store: IDBObjectStore, value: unknown, key: unknown): IDBRequest {
  if (!rawIdbPut) throw new Error('IndexedDB put hook was not initialized');
  return rawIdbPut.call(store, value, key as IDBValidKey) as IDBRequest;
}

async function readRawDraftRecord(key: unknown): Promise<unknown> {
  const db = await openDraftDatabase();
  try {
    if (!db.objectStoreNames.contains(DRAFT_STORE)) return undefined;
    const tx = db.transaction(DRAFT_STORE, 'readonly');
    const done = transactionDone(tx);
    const request = rawDraftGet(tx.objectStore(DRAFT_STORE), key);
    const [value] = await Promise.all([requestToPromise(request), done]);
    return value;
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

async function writeRawDraftRecord(key: unknown, value: unknown): Promise<void> {
  const db = await openDraftDatabase();
  try {
    if (!db.objectStoreNames.contains(DRAFT_STORE)) {
      throw new Error('Draft object store is missing');
    }
    const tx = db.transaction(DRAFT_STORE, 'readwrite');
    const done = transactionDone(tx);
    rawDraftPut(tx.objectStore(DRAFT_STORE), value, key);
    await done;
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

async function restoreTabDraftOnConflict(state: InternalState, serializedKey: string): Promise<void> {
  const snapshot = state.tabDrafts.get(serializedKey);
  if (!snapshot) return;
  try {
    const current = await readRawDraftRecord(snapshot.key);
    const currentId = getRecordInstanceId(current);
    if (currentId !== snapshot.base.instanceId) {
      await writeRawDraftRecord(snapshot.key, snapshot.record);
      log(state, 'update-conflict-restored-draft', {
        draftKey: serializedKey,
        previousInstancePresent: currentId !== null,
        revisionPresent: snapshot.base.revision !== null,
        unknown: snapshot.base.unknown,
      });
    } else {
      log(state, 'update-conflict-draft-already-present', {
        draftKey: serializedKey,
        revisionPresent: snapshot.base.revision !== null,
        unknown: snapshot.base.unknown,
      });
    }
    // The restored record is this exact snapshot instance again.
    setDraftBase(state, serializedKey, { ...snapshot.base });
  } catch (err) {
    log(state, 'update-conflict-restore-error', {
      draftKey: serializedKey,
      message: err instanceof Error ? err.message : String(err),
    });
  }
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
    const existingKeys = new Set<string>();
    for (let i = 0; i < keys.length; i += 1) {
      const serialized = serializeKey(keys[i]);
      existingKeys.add(serialized);
      const record = values[i];
      const recordId = getRecordInstanceId(record);
      const beforeTreeKey = getBeforeTreeKey(record);
      const persisted = readPersistedSidecar(serialized);
      if (persisted && baseMatchesRecord(persisted, recordId)) {
        const base: DraftBase = {
          ...persisted,
          beforeTreeKey: persisted.beforeTreeKey ?? beforeTreeKey,
          instanceId: recordId,
        };
        setDraftBase(state, serialized, base);
        log(state, 'draft-scan-preserved-base', {
          draftKey: serialized,
          revisionPresent: base.revision !== null,
          unknown: base.unknown,
          instanceIdPresent: recordId !== null,
        });
      } else {
        const base: DraftBase = {
          revision: null,
          unknown: true,
          beforeTreeKey,
          source: 'startup-scan',
          instanceId: recordId,
        };
        setDraftBase(state, serialized, base);
        log(state, persisted ? 'draft-scan-identity-mismatch' : 'draft-scan-marked-unknown', {
          draftKey: serialized,
          instanceIdPresent: recordId !== null,
          sidecarInstancePresent: Boolean(persisted?.instanceId),
          sidecarRevisionPresent: Boolean(persisted?.revision),
        });
      }
    }
    // Reconcile persisted sidecars with actual draft records: discard
    // orphaned sidecars left behind after a draft was discarded/deleted.
    for (const serialized of listPersistedSidecarKeys()) {
      if (existingKeys.has(serialized)) continue;
      removePersistedSidecar(state, serialized);
      log(state, 'draft-scan-removed-orphaned-sidecar', { draftKey: serialized });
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
  rawIdbGet = originalGet as unknown as typeof IDBObjectStore.prototype.get;
  rawIdbPut = originalPut as unknown as typeof IDBObjectStore.prototype.put;
  rawIdbDelete = originalDelete as unknown as typeof IDBObjectStore.prototype.delete;

  proto.get = function patchedGet(this: IDBObjectStore, ...args: unknown[]) {
    const request = originalGet.apply(this, args) as IDBRequest;
    if (isDraftStore(this)) {
      const serialized = serializeKey(args[0]);
      request.addEventListener('success', () => {
        const value = request.result as unknown;
        const hasValue = value !== undefined && value !== null;
        if (!hasValue) {
          log(state, 'draft-read-empty', { draftKey: serialized });
          return;
        }
        const recordId = getRecordInstanceId(value);
        const beforeTreeKey = getBeforeTreeKey(value);
        state.restoredKeys.add(serialized);
        let base = state.draftBases.get(serialized) ?? null;
        if (!base) {
          const persisted = readPersistedSidecar(serialized);
          if (persisted && baseMatchesRecord(persisted, recordId)) {
            base = {
              ...persisted,
              beforeTreeKey: persisted.beforeTreeKey ?? beforeTreeKey,
              instanceId: recordId,
            };
          }
        }
        if (base && baseMatchesRecord(base, recordId)) {
          if (!state.draftBases.has(serialized)) {
            setDraftBase(state, serialized, base);
          }
          log(state, 'draft-read-restored-with-base', {
            draftKey: serialized,
            revisionPresent: base.revision !== null,
            unknown: base.unknown,
            instanceIdPresent: recordId !== null,
          });
        } else {
          const hadDifferentBase =
            base !== null || readPersistedSidecar(serialized) !== null;
          const unknownBase: DraftBase = {
            revision: null,
            unknown: true,
            beforeTreeKey,
            source: 'observed-read',
            instanceId: recordId,
          };
          setDraftBase(state, serialized, unknownBase);
          log(state, hadDifferentBase ? 'draft-read-identity-mismatch' : 'draft-read-marked-unknown', {
            draftKey: serialized,
            instanceIdPresent: recordId !== null,
          });
        }
      });
    }
    return request;
  };

  proto.put = function patchedPut(this: IDBObjectStore, ...args: unknown[]) {
    if (!isDraftStore(this)) {
      return originalPut.apply(this, args);
    }
    const value = args[0];
    const key = args[1];
    const serialized = serializeKey(key);
    const beforeTreeKey = getBeforeTreeKey(value);
    const existing = state.draftBases.get(serialized) ?? null;
    const restored = state.restoredKeys.has(serialized);
    let base: DraftBase;
    if (restored) {
      // This page restored a draft for this key. Keystatic spuriously deletes
      // it on mount and then re-saves it with the *current* tree's
      // beforeTreeKey. Keep the draft's original base revision (or unknown
      // marker) across both; never adopt the tab's current revision.
      const prior = existing ?? {
        revision: null,
        unknown: true,
        beforeTreeKey,
        source: 'observed-read' as const,
        instanceId: null,
      };
      const unknown = prior.unknown || !prior.revision;
      base = {
        revision: unknown ? null : prior.revision,
        unknown,
        beforeTreeKey,
        source: prior.source,
        instanceId: null,
      };
    } else {
      // Fresh edit in this tab (including the first edit after discarding a
      // draft and reloading): bind it to this tab's immutable context base.
      // Any orphaned sidecar from an earlier draft is deliberately overwritten.
      const unknown = state.revision === null;
      base = {
        revision: unknown ? null : state.revision,
        unknown,
        beforeTreeKey,
        source: 'draft-write',
        instanceId: null,
      };
    }
    const instanceId = createInstanceId(state);
    base = { ...base, instanceId };
    const storedValue = attachDraftInstance(value, instanceId);
    const result = originalPut.apply(this, [storedValue, key]);
    // Bind the sidecar and recovery copy to the exact persisted record instance
    // in the same synchronous turn as the IndexedDB put is enqueued.
    setDraftBase(state, serialized, base);
    state.tabDrafts.set(serialized, {
      key: Array.isArray(key) ? key.slice() : key,
      record: storedValue,
      base: { ...base },
    });
    if (restored) {
      if (base.unknown) {
        log(state, 'draft-put-kept-unknown-base', { draftKey: serialized });
      } else {
        log(state, 'draft-put-kept-original-base', {
          draftKey: serialized,
          keptRevisionPresent: true,
          keptUnknown: false,
          tabRevisionPresent: state.revision !== null,
        });
      }
    } else {
      log(state, 'draft-put-recorded-base', {
        draftKey: serialized,
        revisionPresent: base.revision !== null,
        unknown: base.unknown,
      });
    }
    return result;
  };

  proto.delete = function patchedDelete(this: IDBObjectStore, ...args: unknown[]) {
    const result = originalDelete.apply(this, args);
    if (isDraftStore(this)) {
      const serialized = serializeKey(args[0]);
      state.tabDrafts.delete(serialized);
      if (state.restoredKeys.has(serialized)) {
        // Keystatic 0.6.10 calls delDraft on mount before its async hasChanged
        // check resolves, even when a restored draft is displayed. Preserve the
        // sidecar/base here; a successful update clears it explicitly and a
        // reload reconciles orphaned sidecars for absent draft records.
        log(state, 'draft-delete-observed-preserved-base', {
          draftKey: serialized,
          hadSidecar: state.draftBases.has(serialized),
        });
      } else {
        const hadSidecar = state.draftBases.has(serialized);
        clearDraftBase(state, serialized);
        log(state, 'draft-delete-cleared-base', {
          draftKey: serialized,
          hadSidecar,
        });
      }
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

  window.fetch = async function patchedFetch(
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> {
    let url: URL;
    try {
      url = resolveRequestUrl(input);
    } catch {
      return originalFetch(input as RequestInfo, init);
    }
    // Scope interception to this editor's origin. Foreign-origin requests are
    // never modified and never affect this tab's revision/base state.
    if (url.origin !== window.location.origin) {
      if (url.pathname.startsWith('/api/keystatic/')) {
        log(state, 'foreign-origin-request-passthrough', {
          origin: url.origin,
          path: url.pathname,
        });
      }
      return originalFetch(input as RequestInfo, init);
    }
    const method = (
      init?.method ??
      (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();

    if (url.pathname === '/api/keystatic/tree' && method === 'GET') {
      // The editor loads its tree (and therefore its edit base) once per page
      // context. Bind only the first-initiated tree request; subsequent or
      // overlapping tree reads are unused by the mounted editor and must never
      // replace its immutable edit base.
      const firstTreeRequest = !state.treeRequestStarted;
      if (firstTreeRequest) state.treeRequestStarted = true;
      const request = buildRequest(input, init, {});
      let response: Response;
      try {
        response = await originalFetch(request);
      } catch (err) {
        if (firstTreeRequest) {
          state.revision = null;
          log(state, 'tree-request-failed', {
            message: err instanceof Error ? err.message : String(err),
          });
        }
        throw err;
      }
      if (firstTreeRequest) {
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
      } else {
        log(state, 'tree-response-ignored', {
          status: response.status,
          revisionPresent: state.revision !== null,
          ignoredTokenPresent: Boolean(response.headers.get(REVISION_HEADER)),
        });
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
      const base = serializedKey ? state.draftBases.get(serializedKey) ?? null : null;
      const restored = serializedKey ? state.restoredKeys.has(serializedKey) : false;

      if (
        serializedKey &&
        ((base && (base.unknown || !base.revision)) || (!base && restored))
      ) {
        log(state, 'update-blocked-unknown-draft-base', {
          draftKey: serializedKey,
          source: base?.source ?? 'restored-without-base',
        });
        await restoreTabDraftOnConflict(state, serializedKey);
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
      if (base && base.revision) {
        token = base.revision;
        log(state, 'update-uses-draft-base-revision', {
          draftKey: serializedKey,
          matchesTabRevision: token === state.revision,
          tabRevisionPresent: state.revision !== null,
        });
      } else {
        token = state.revision;
        log(state, 'update-uses-tab-revision', {
          draftKey: serializedKey,
          hasSidecar: base !== null,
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
          state.tabDrafts.delete(serializedKey);
          clearDraftBase(state, serializedKey);
        }
        log(state, 'update-committed', {
          status: response.status,
          newRevisionBound: state.revision !== null,
        });
      } else {
        // Fail closed: preserve the existing revision/base, never retry/rebase,
        // and restore this tab's latest draft snapshot if the shared IndexedDB
        // record was deleted or replaced while this tab was editing.
        log(state, 'update-rejected', {
          status: response.status,
          conflict: response.headers.get('x-keystatic-conflict'),
        });
        if (serializedKey) {
          await restoreTabDraftOnConflict(state, serializedKey);
        }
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
    treeRequestStarted: false,
    restoredKeys: new Set<string>(),
    draftBases: new Map<string, DraftBase>(),
    tabDrafts: new Map<string, DraftSnapshot>(),
    storageWarningsLogged: new Set<string>(),
  };
  patchIndexedDb(state);
  patchFetch(state);
  const ready = scanExistingDrafts(state);
  const handle: AdapterHandle = {
    ready,
    getRevision: () => state.revision,
    getEvents: () => state.events.slice(),
    getDraftBase: (draftKey) => {
      const base = state.draftBases.get(serializeKey(draftKey));
      return base ? { ...base } : null;
    },
    listDraftBases: () => {
      const out: Record<string, DraftBase> = {};
      for (const [serialized, base] of state.draftBases) {
        out[serialized] = { ...base };
      }
      return out;
    },
  };
  activeHandle = handle;
  activeState = state;
  await ready;
  return handle;
}
