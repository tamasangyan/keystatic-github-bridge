import { UNKNOWN_DRAFT_BASE_MESSAGE } from './internal/messages.js';

/**
 * Editor-only browser concurrency adapter for unmodified @keystatic/core@0.6.10.
 *
 * It does not patch Keystatic. It wraps browser primitives the 0.6.10 local
 * editor already uses:
 *  - `window.fetch` binds this tab to signed revisions returned by GET /tree,
 *    attaches revisions to blob/update requests, and never retries or rebases.
 *  - `IDBObjectStore` interception records which signed revision each draft was
 *    created against in a per-tab sessionStorage sidecar. Restored drafts keep
 *    their original base revision (or become "unknown") even though Keystatic
 *    0.6.10 spuriously deletes the draft on mount and rewrites it with the
 *    current tree's beforeTreeKey.
 *
 * The current revision and draft-base sidecars live in per-tab memory /
 * sessionStorage, never in a cookie or cross-tab storage. No GitHub credentials
 * or signing secrets exist in this module.
 */

const DRAFT_DB = 'keystatic';
const DRAFT_STORE = 'items';
const SIDECAR_PREFIX = 'keystatic-github-bridge:draft-base:';
const DEFAULT_BASE_PATH = '/api/keystatic';
const DEFAULT_REVISION_HEADER = 'x-keystatic-revision';
const MAX_EVENTS = 200;

export interface DraftBase {
  readonly revision: string | null;
  readonly unknown: boolean;
  readonly beforeTreeKey: string | null;
  readonly source: 'draft-write' | 'startup-scan' | 'observed-read';
}

export interface KeystaticBridgeClientEvent {
  readonly kind: string;
  readonly at: number;
  readonly [key: string]: unknown;
}

export interface KeystaticBridgeClientOptions {
  /**
   * URL prefix for the bridge endpoints. Defaults to `/api/keystatic`, which is
   * the fixed path used by unmodified @keystatic/core@0.6.10 local mode.
   */
  readonly basePath?: string;
  /** Header carrying the opaque signed revision. Defaults to `x-keystatic-revision`. */
  readonly revisionHeader?: string;
  /** Optional observer for diagnostics. Events never contain draft contents or secrets. */
  readonly onEvent?: (event: KeystaticBridgeClientEvent) => void;
}

export interface KeystaticBridgeClient {
  /** Resolves once existing IndexedDB drafts have been scanned and marked. */
  readonly ready: Promise<void>;
  /** The signed revision currently bound to this tab, or null (fail closed). */
  getRevision(): string | null;
  /** Read-only diagnostic view of a draft-base sidecar. */
  getDraftBase(draftKey: readonly unknown[] | string): DraftBase | null;
  /** Read-only diagnostic view of all per-tab draft-base sidecars. */
  listDraftBases(): Readonly<Record<string, DraftBase>>;
  /** Bounded diagnostic event log for this tab. */
  getEvents(): readonly KeystaticBridgeClientEvent[];
  /** Restores the patched browser primitives and detaches this client. */
  dispose(): void;
}

interface NormalizedOptions {
  readonly basePath: string;
  readonly revisionHeader: string;
  readonly onEvent: ((event: KeystaticBridgeClientEvent) => void) | undefined;
}

interface InternalState {
  revision: string | null;
  readonly events: KeystaticBridgeClientEvent[];
  /** Draft keys that existed in IndexedDB when this page loaded/read them. */
  readonly restoredKeys: Set<string>;
}

interface ActiveClient {
  readonly handle: KeystaticBridgeClient;
  readonly state: InternalState;
}

let activeClient: ActiveClient | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeBasePath(raw: unknown): string {
  if (raw === undefined) return DEFAULT_BASE_PATH;
  if (typeof raw !== 'string') {
    throw new TypeError('`basePath` must be a string when provided.');
  }
  if (raw === '' || raw === '/') return '';
  if (
    !raw.startsWith('/') ||
    raw.endsWith('/') ||
    raw.includes('//') ||
    raw.includes('\\') ||
    raw.includes('%') ||
    raw.includes('?') ||
    raw.includes('#') ||
    raw.length > 1024
  ) {
    throw new TypeError(
      '`basePath` must be an absolute URL path prefix without encoding or query.',
    );
  }
  const segments = raw.slice(1).split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new TypeError('`basePath` must not contain empty, "." or ".." segments.');
  }
  return raw;
}

function normalizeRevisionHeader(raw: unknown): string {
  if (raw === undefined) return DEFAULT_REVISION_HEADER;
  if (typeof raw !== 'string' || !/^[A-Za-z0-9-]+$/.test(raw)) {
    throw new TypeError('`revisionHeader` must be a valid HTTP header name.');
  }
  return raw.toLowerCase();
}

function normalizeOptions(options: KeystaticBridgeClientOptions | undefined): NormalizedOptions {
  if (options === undefined) {
    return {
      basePath: DEFAULT_BASE_PATH,
      revisionHeader: DEFAULT_REVISION_HEADER,
      onEvent: undefined,
    };
  }
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Client options must be an object when provided.');
  }
  for (const key of Object.keys(options)) {
    if (key !== 'basePath' && key !== 'revisionHeader' && key !== 'onEvent') {
      throw new TypeError('Client options contain an unsupported option.');
    }
  }
  const onEvent = options.onEvent;
  if (onEvent !== undefined && typeof onEvent !== 'function') {
    throw new TypeError('`onEvent` must be a function when provided.');
  }
  return {
    basePath: normalizeBasePath(options.basePath),
    revisionHeader: normalizeRevisionHeader(options.revisionHeader),
    onEvent,
  };
}

function serializeKey(key: unknown): string {
  const serialized = JSON.stringify(key);
  return serialized === undefined ? 'undefined' : serialized;
}

function sidecarStorageKey(serializedKey: string): string {
  return SIDECAR_PREFIX + encodeURIComponent(serializedKey);
}

function readSidecar(serializedKey: string): DraftBase | null {
  try {
    const raw = window.sessionStorage.getItem(sidecarStorageKey(serializedKey));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    const revision = typeof parsed.revision === 'string' ? parsed.revision : null;
    return {
      revision,
      unknown: parsed.unknown === true || revision === null,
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
    // If sessionStorage is unavailable, saves fail closed because no sidecar can
    // be read for restored drafts.
  }
}

function removeSidecar(serializedKey: string): void {
  try {
    window.sessionStorage.removeItem(sidecarStorageKey(serializedKey));
  } catch {
    // Ignore unavailable storage.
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
    // Ignore unavailable storage.
  }
  return out;
}

function log(
  state: InternalState,
  options: NormalizedOptions,
  kind: string,
  details: Record<string, unknown> = {},
): void {
  const event: KeystaticBridgeClientEvent = {
    kind,
    at: Math.round(performance.now()),
    ...details,
  };
  state.events.push(event);
  if (state.events.length > MAX_EVENTS) {
    state.events.splice(0, state.events.length - MAX_EVENTS);
  }
  if (options.onEvent !== undefined) {
    try {
      options.onEvent({ ...event });
    } catch {
      // Telemetry callbacks must never break editor interception.
    }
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

async function scanExistingDrafts(state: InternalState, options: NormalizedOptions): Promise<void> {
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
      log(state, options, 'draft-scan-marked-unknown', { draftKey: serialized });
    }
  } catch (error) {
    log(state, options, 'draft-scan-error', {
      message: error instanceof Error ? error.name : 'unknown',
    });
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

function patchIndexedDb(state: InternalState, options: NormalizedOptions): () => void {
  if (typeof IDBObjectStore === 'undefined') {
    return () => {};
  }
  const proto = IDBObjectStore.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const originalGet = proto.get;
  const originalPut = proto.put;
  const originalDelete = proto.delete;

  if (
    typeof originalGet !== 'function' ||
    typeof originalPut !== 'function' ||
    typeof originalDelete !== 'function'
  ) {
    return () => {};
  }

  const patchedGet = function patchedGet(this: IDBObjectStore, ...args: unknown[]): unknown {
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
            const beforeTreeKey =
              typeof value.beforeTreeKey === 'string' ? value.beforeTreeKey : null;
            writeSidecar(serialized, {
              revision: null,
              unknown: true,
              beforeTreeKey,
              source: 'observed-read',
            });
            log(state, options, 'draft-read-marked-unknown', { draftKey: serialized });
          } else {
            log(state, options, 'draft-read-restored-with-base', {
              draftKey: serialized,
              revisionPresent: existing.revision !== null,
              unknown: existing.unknown,
            });
          }
        } else {
          log(state, options, 'draft-read-empty', { draftKey: serialized });
        }
      });
    }
    return request;
  };

  const patchedPut = function patchedPut(this: IDBObjectStore, ...args: unknown[]): unknown {
    const result = originalPut.apply(this, args);
    const info = idbStoreInfo(this);
    if (info && info.dbName === DRAFT_DB && info.storeName === DRAFT_STORE) {
      const value = args[0] as { beforeTreeKey?: unknown } | undefined;
      const serialized = serializeKey(args[1]);
      const beforeTreeKey = typeof value?.beforeTreeKey === 'string' ? value.beforeTreeKey : null;
      const existing = readSidecar(serialized);
      if (existing && state.restoredKeys.has(serialized)) {
        // Keystatic spuriously deletes a restored draft on mount and re-saves it
        // with the current tree's beforeTreeKey. Keep the original base revision
        // (or unknown marker) across both operations.
        log(state, options, 'draft-put-kept-original-base', {
          draftKey: serialized,
          keptRevisionPresent: existing.revision !== null,
          keptUnknown: existing.unknown,
          tabRevisionPresent: state.revision !== null,
        });
      } else if (state.restoredKeys.has(serialized)) {
        // Restored draft without a sidecar: fail closed; never adopt the tab's
        // current revision.
        writeSidecar(serialized, {
          revision: null,
          unknown: true,
          beforeTreeKey,
          source: 'observed-read',
        });
        log(state, options, 'draft-put-kept-unknown-base', { draftKey: serialized });
      } else {
        // Fresh edit in this tab (including after discarding a draft and
        // reloading): bind to this tab's current revision. Orphaned sidecars
        // from earlier drafts are deliberately overwritten.
        const revision = state.revision;
        writeSidecar(serialized, {
          revision,
          unknown: revision === null,
          beforeTreeKey,
          source: 'draft-write',
        });
        log(state, options, 'draft-put-recorded-base', {
          draftKey: serialized,
          revisionPresent: revision !== null,
          unknown: revision === null,
        });
      }
    }
    return result;
  };

  const patchedDelete = function patchedDelete(this: IDBObjectStore, ...args: unknown[]): unknown {
    const result = originalDelete.apply(this, args);
    const info = idbStoreInfo(this);
    if (info && info.dbName === DRAFT_DB && info.storeName === DRAFT_STORE) {
      const serialized = serializeKey(args[0]);
      // Keystatic 0.6.10 calls delDraft on mount before its async hasChanged
      // check resolves, even when a restored draft is displayed. Preserve the
      // sidecar; fresh edits overwrite orphaned sidecars after reload, and
      // successful updates clear the sidecar explicitly.
      log(state, options, 'draft-delete-observed-preserved-base', {
        draftKey: serialized,
        hadSidecar: readSidecar(serialized) !== null,
      });
    }
    return result;
  };

  proto.get = patchedGet;
  proto.put = patchedPut;
  proto.delete = patchedDelete;

  return () => {
    if (proto.get === patchedGet) proto.get = originalGet;
    if (proto.put === patchedPut) proto.put = originalPut;
    if (proto.delete === patchedDelete) proto.delete = originalDelete;
  };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Derive the Keystatic 0.6.10 IndexedDB draft key from the current local-mode
 * URL. Pinned to the hard-coded /keystatic router paths of the supported
 * Keystatic version.
 */
export function draftKeyFromLocation(
  location?: Pick<Location, 'pathname' | 'search'>,
): string[] | null {
  const current = location ?? window.location;
  const parts = current.pathname.replace(/\/+$/, '').split('/').filter(Boolean).map(safeDecode);
  if (parts[0] !== 'keystatic') return null;
  if (parts[1] === 'collection' && parts[2]) {
    if (parts[3] === 'item' && parts[4] && parts.length === 5) {
      return ['collection', parts[2], parts[4]];
    }
    if (parts[3] === 'create' && parts.length === 4) {
      const duplicate = new URLSearchParams(current.search).get('duplicate');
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
  extraHeaders: Record<string, string>,
): Request {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  if (init?.headers !== undefined) {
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

function patchFetch(state: InternalState, options: NormalizedOptions): () => void {
  const originalFetch = window.fetch;
  const treePath = options.basePath === '' ? '/tree' : `${options.basePath}/tree`;
  const blobPrefix = options.basePath === '' ? '/blob/' : `${options.basePath}/blob/`;
  const updatePath = options.basePath === '' ? '/update' : `${options.basePath}/update`;

  const patchedFetch = async function patchedFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    let url: URL;
    try {
      url = resolveRequestUrl(input);
    } catch {
      return originalFetch.call(window, input, init);
    }
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();

    if (url.pathname === treePath && method === 'GET') {
      const request = buildRequest(input, init, {});
      const response = await originalFetch.call(window, request);
      if (response.ok) {
        const token = response.headers.get(options.revisionHeader);
        state.revision = token !== null && token.length > 0 ? token : null;
        log(state, options, 'tree-response-bound', {
          revisionPresent: state.revision !== null,
          status: response.status,
        });
      } else {
        state.revision = null;
        log(state, options, 'tree-response-failed', { status: response.status });
      }
      return response;
    }

    if (url.pathname.startsWith(blobPrefix) && method === 'GET') {
      const extra: Record<string, string> = {};
      if (state.revision !== null) extra[options.revisionHeader] = state.revision;
      const request = buildRequest(input, init, extra);
      const response = await originalFetch.call(window, request);
      log(state, options, 'blob-request', {
        path: url.pathname,
        revisionAttached: state.revision !== null,
        status: response.status,
      });
      return response;
    }

    if (url.pathname === updatePath && method === 'POST') {
      const locationDraftKey = draftKeyFromLocation(window.location);
      const serializedKey = locationDraftKey === null ? null : serializeKey(locationDraftKey);
      const sidecar = serializedKey === null ? null : readSidecar(serializedKey);

      if (sidecar !== null && (sidecar.unknown || sidecar.revision === null)) {
        log(state, options, 'update-blocked-unknown-draft-base', {
          ...(serializedKey !== null ? { draftKey: serializedKey } : {}),
          source: sidecar.source,
        });
        return new Response(UNKNOWN_DRAFT_BASE_MESSAGE, {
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
      if (sidecar !== null && sidecar.revision !== null) {
        token = sidecar.revision;
        log(state, options, 'update-uses-draft-base-revision', {
          ...(serializedKey !== null ? { draftKey: serializedKey } : {}),
          matchesTabRevision: token === state.revision,
          tabRevisionPresent: state.revision !== null,
        });
      } else {
        token = state.revision;
        log(state, options, 'update-uses-tab-revision', {
          ...(serializedKey !== null ? { draftKey: serializedKey } : {}),
          hasSidecar: sidecar !== null,
          revisionPresent: token !== null,
        });
      }

      const extra: Record<string, string> = {};
      if (token !== null) extra[options.revisionHeader] = token;
      const request = buildRequest(input, init, extra);
      const response = await originalFetch.call(window, request);
      if (response.ok) {
        const newToken = response.headers.get(options.revisionHeader);
        state.revision = newToken !== null && newToken.length > 0 ? newToken : null;
        if (serializedKey !== null) {
          // The saved context is reconciled with the new commit; future edits
          // in this tab bind to the new revision.
          state.restoredKeys.delete(serializedKey);
          removeSidecar(serializedKey);
        }
        log(state, options, 'update-committed', {
          status: response.status,
          newRevisionBound: state.revision !== null,
        });
      } else {
        // Fail closed: preserve the existing revision, never retry or rebase.
        log(state, options, 'update-rejected', {
          status: response.status,
          conflict: response.headers.get('x-keystatic-conflict'),
        });
      }
      return response;
    }

    return originalFetch.call(window, input, init);
  };

  window.fetch = patchedFetch as typeof window.fetch;
  return () => {
    if (window.fetch === patchedFetch) window.fetch = originalFetch;
  };
}

/**
 * Installs the editor-only client for this page before the Keystatic UI mounts.
 * Must be called in a browser; app code should await the resolved handle (whose
 * `ready` has completed) before rendering the editor.
 */
export async function installKeystaticBridgeClient(
  options?: KeystaticBridgeClientOptions,
): Promise<KeystaticBridgeClient> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('keystatic-github-bridge/client is an editor-only browser module.');
  }
  if (activeClient !== null) {
    await activeClient.handle.ready;
    return activeClient.handle;
  }

  const normalized = normalizeOptions(options);
  const state: InternalState = {
    revision: null,
    events: [],
    restoredKeys: new Set<string>(),
  };
  const restoreIdb = patchIndexedDb(state, normalized);
  const restoreFetch = patchFetch(state, normalized);
  const ready = scanExistingDrafts(state, normalized);

  let disposed = false;
  const handle: KeystaticBridgeClient = {
    ready,
    getRevision: () => state.revision,
    getDraftBase: (draftKey) => {
      const serialized = typeof draftKey === 'string' ? draftKey : serializeKey(draftKey);
      const sidecar = readSidecar(serialized);
      return sidecar === null ? null : { ...sidecar };
    },
    listDraftBases: () => {
      const entries = listSidecars();
      const out: Record<string, DraftBase> = {};
      for (const [key, value] of Object.entries(entries)) out[key] = { ...value };
      return out;
    },
    getEvents: () => state.events.map((event) => ({ ...event })),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      restoreFetch();
      restoreIdb();
      if (activeClient?.handle === handle) activeClient = null;
    },
  };

  activeClient = { handle, state };
  await ready;
  return handle;
}
