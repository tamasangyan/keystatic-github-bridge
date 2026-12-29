import { UNKNOWN_DRAFT_BASE_MESSAGE } from './internal/messages.js';

/**
 * Editor-only browser concurrency adapter for unmodified @keystatic/core@0.6.10.
 *
 * It does not patch Keystatic. It wraps browser primitives the 0.6.10 local
 * editor already uses:
 *  - `window.fetch` binds this tab to the signed revision returned by the
 *    first same-origin GET /tree request for the loaded editor context,
 *    attaches it to blob/update requests, and never retries or rebases.
 *  - `IDBObjectStore` interception records which signed revision each
 *    persisted draft instance was created against, in per-tab memory plus a
 *    best-effort sessionStorage sidecar. Each draft record carries an adapter
 *    instance id so a sidecar only applies to the exact record instance it was
 *    written for; a replaced/missing/unprovable record is treated as unknown
 *    and blocked. Restored drafts keep their original base revision (or become
 *    "unknown") even though Keystatic 0.6.10 spuriously deletes the draft on
 *    mount and rewrites it with the current tree's beforeTreeKey.
 *
 * The current revision and the draft-base sidecar live in per-tab memory /
 * sessionStorage, never in a cookie or cross-tab storage. No GitHub credentials
 * or signing secrets exist in this module.
 */

const DRAFT_DB = 'keystatic';
const DRAFT_STORE = 'items';
const SIDECAR_PREFIX = 'keystatic-github-bridge:draft-base:';
const DEFAULT_BASE_PATH = '/api/keystatic';
const DEFAULT_REVISION_HEADER = 'x-keystatic-revision';
const DRAFT_INSTANCE_FIELD = '__ksbDraftInstanceId';
const MAX_EVENTS = 200;

export interface DraftBase {
  readonly revision: string | null;
  readonly unknown: boolean;
  readonly beforeTreeKey: string | null;
  readonly source: 'draft-write' | 'startup-scan' | 'observed-read';
  /** Identity of the exact persisted draft record this base belongs to. */
  readonly instanceId: string | null;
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

interface DraftSnapshot {
  readonly key: unknown;
  readonly record: unknown;
  readonly base: DraftBase;
}

interface InternalState {
  revision: string | null;
  readonly events: KeystaticBridgeClientEvent[];
  /** True once the first GET /tree request for this page context was issued. */
  treeRequestStarted: boolean;
  /** Draft keys restored in this page context. */
  readonly restoredKeys: Set<string>;
  /**
   * Authoritative per-page draft-base map. sessionStorage is only best-effort
   * persistence across reloads; when it is unavailable the in-memory entries
   * still fail closed instead of falling back to the latest tree revision.
   */
  readonly draftBases: Map<string, DraftBase>;
  /** Latest draft record written by this tab per key, for conflict recovery. */
  readonly tabDrafts: Map<string, DraftSnapshot>;
  readonly storageWarningsLogged: Set<string>;
}

interface ActiveClient {
  readonly handle: KeystaticBridgeClient;
  readonly state: InternalState;
}

let activeClient: ActiveClient | null = null;
let rawIdbGet: typeof IDBObjectStore.prototype.get | null = null;
let rawIdbPut: typeof IDBObjectStore.prototype.put | null = null;
let rawIdbDelete: typeof IDBObjectStore.prototype.delete | null = null;
let instanceCounter = 0;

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

function logStorageFailure(
  state: InternalState,
  options: NormalizedOptions,
  serializedKey: string,
): void {
  if (state.storageWarningsLogged.has(serializedKey)) return;
  state.storageWarningsLogged.add(serializedKey);
  log(state, options, 'sidecar-storage-error', { draftKey: serializedKey });
}

function normalizeSidecar(parsed: Partial<DraftBase>): DraftBase {
  const revision =
    typeof parsed.revision === 'string' && parsed.revision.length > 0 ? parsed.revision : null;
  const instanceId =
    typeof parsed.instanceId === 'string' && parsed.instanceId.length > 0
      ? parsed.instanceId
      : null;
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
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    return normalizeSidecar(parsed as Partial<DraftBase>);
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

function writePersistedSidecar(
  state: InternalState,
  options: NormalizedOptions,
  serializedKey: string,
  value: DraftBase,
): void {
  try {
    window.sessionStorage.setItem(sidecarStorageKey(serializedKey), JSON.stringify(value));
  } catch {
    logStorageFailure(state, options, serializedKey);
  }
}

function removePersistedSidecar(
  state: InternalState,
  options: NormalizedOptions,
  serializedKey: string,
): void {
  try {
    window.sessionStorage.removeItem(sidecarStorageKey(serializedKey));
  } catch {
    logStorageFailure(state, options, serializedKey);
  }
}

function setDraftBase(
  state: InternalState,
  options: NormalizedOptions,
  serializedKey: string,
  value: DraftBase,
): void {
  state.draftBases.set(serializedKey, value);
  writePersistedSidecar(state, options, serializedKey, value);
}

function clearDraftBase(
  state: InternalState,
  options: NormalizedOptions,
  serializedKey: string,
): void {
  state.draftBases.delete(serializedKey);
  removePersistedSidecar(state, options, serializedKey);
}

function getRecordInstanceId(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const id = value[DRAFT_INSTANCE_FIELD];
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function getBeforeTreeKey(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const before = value.beforeTreeKey;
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
  if (isRecord(value)) {
    return { ...value, [DRAFT_INSTANCE_FIELD]: instanceId };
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
      // Ignore close errors.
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
      // Ignore close errors.
    }
  }
}

async function restoreTabDraftOnConflict(
  state: InternalState,
  options: NormalizedOptions,
  serializedKey: string,
): Promise<void> {
  const snapshot = state.tabDrafts.get(serializedKey);
  if (!snapshot) return;
  try {
    const current = await readRawDraftRecord(snapshot.key);
    const currentId = getRecordInstanceId(current);
    if (currentId !== snapshot.base.instanceId) {
      await writeRawDraftRecord(snapshot.key, snapshot.record);
      log(state, options, 'update-conflict-restored-draft', {
        draftKey: serializedKey,
        previousInstancePresent: currentId !== null,
        revisionPresent: snapshot.base.revision !== null,
        unknown: snapshot.base.unknown,
      });
    } else {
      log(state, options, 'update-conflict-draft-already-present', {
        draftKey: serializedKey,
        revisionPresent: snapshot.base.revision !== null,
        unknown: snapshot.base.unknown,
      });
    }
    // The restored record is this exact snapshot instance again.
    setDraftBase(state, options, serializedKey, { ...snapshot.base });
  } catch (error) {
    log(state, options, 'update-conflict-restore-error', {
      draftKey: serializedKey,
      message: error instanceof Error ? error.message : String(error),
    });
  }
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
        setDraftBase(state, options, serialized, base);
        log(state, options, 'draft-scan-preserved-base', {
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
        setDraftBase(state, options, serialized, base);
        log(
          state,
          options,
          persisted ? 'draft-scan-identity-mismatch' : 'draft-scan-marked-unknown',
          {
            draftKey: serialized,
            instanceIdPresent: recordId !== null,
            sidecarInstancePresent: Boolean(persisted?.instanceId),
            sidecarRevisionPresent: Boolean(persisted?.revision),
          },
        );
      }
    }
    // Reconcile persisted sidecars with actual draft records: discard
    // orphaned sidecars left behind after a draft was discarded/deleted.
    for (const serialized of listPersistedSidecarKeys()) {
      if (existingKeys.has(serialized)) continue;
      removePersistedSidecar(state, options, serialized);
      log(state, options, 'draft-scan-removed-orphaned-sidecar', { draftKey: serialized });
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
  rawIdbGet = originalGet as unknown as typeof IDBObjectStore.prototype.get;
  rawIdbPut = originalPut as unknown as typeof IDBObjectStore.prototype.put;
  rawIdbDelete = originalDelete as unknown as typeof IDBObjectStore.prototype.delete;

  const patchedGet = function patchedGet(this: IDBObjectStore, ...args: unknown[]): unknown {
    const request = originalGet.apply(this, args) as IDBRequest;
    if (isDraftStore(this)) {
      const serialized = serializeKey(args[0]);
      request.addEventListener('success', () => {
        const value = request.result as unknown;
        const hasValue = value !== undefined && value !== null;
        if (!hasValue) {
          log(state, options, 'draft-read-empty', { draftKey: serialized });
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
            setDraftBase(state, options, serialized, base);
          }
          log(state, options, 'draft-read-restored-with-base', {
            draftKey: serialized,
            revisionPresent: base.revision !== null,
            unknown: base.unknown,
            instanceIdPresent: recordId !== null,
          });
        } else {
          const hadDifferentBase = base !== null || readPersistedSidecar(serialized) !== null;
          const unknownBase: DraftBase = {
            revision: null,
            unknown: true,
            beforeTreeKey,
            source: 'observed-read',
            instanceId: recordId,
          };
          setDraftBase(state, options, serialized, unknownBase);
          log(
            state,
            options,
            hadDifferentBase ? 'draft-read-identity-mismatch' : 'draft-read-marked-unknown',
            {
              draftKey: serialized,
              instanceIdPresent: recordId !== null,
            },
          );
        }
      });
    }
    return request;
  };

  const patchedPut = function patchedPut(this: IDBObjectStore, ...args: unknown[]): unknown {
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
    setDraftBase(state, options, serialized, base);
    state.tabDrafts.set(serialized, {
      key: Array.isArray(key) ? key.slice() : key,
      record: storedValue,
      base: { ...base },
    });
    if (restored) {
      if (base.unknown) {
        log(state, options, 'draft-put-kept-unknown-base', { draftKey: serialized });
      } else {
        log(state, options, 'draft-put-kept-original-base', {
          draftKey: serialized,
          keptRevisionPresent: true,
          keptUnknown: false,
          tabRevisionPresent: state.revision !== null,
        });
      }
    } else {
      log(state, options, 'draft-put-recorded-base', {
        draftKey: serialized,
        revisionPresent: base.revision !== null,
        unknown: base.unknown,
      });
    }
    return result;
  };

  const patchedDelete = function patchedDelete(this: IDBObjectStore, ...args: unknown[]): unknown {
    const result = originalDelete.apply(this, args);
    if (isDraftStore(this)) {
      const serialized = serializeKey(args[0]);
      state.tabDrafts.delete(serialized);
      if (state.restoredKeys.has(serialized)) {
        // Keystatic 0.6.10 calls delDraft on mount before its async hasChanged
        // check resolves, even when a restored draft is displayed. Preserve the
        // base here; a successful update clears it explicitly and a reload
        // reconciles orphaned sidecars for absent draft records.
        log(state, options, 'draft-delete-observed-preserved-base', {
          draftKey: serialized,
          hadSidecar: state.draftBases.has(serialized),
        });
      } else {
        const hadSidecar = state.draftBases.has(serialized);
        clearDraftBase(state, options, serialized);
        log(state, options, 'draft-delete-cleared-base', {
          draftKey: serialized,
          hadSidecar,
        });
      }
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
    if (rawIdbGet === (originalGet as unknown as typeof IDBObjectStore.prototype.get)) {
      rawIdbGet = null;
    }
    if (rawIdbPut === (originalPut as unknown as typeof IDBObjectStore.prototype.put)) {
      rawIdbPut = null;
    }
    if (rawIdbDelete === (originalDelete as unknown as typeof IDBObjectStore.prototype.delete)) {
      rawIdbDelete = null;
    }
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
  const boundFetch = originalFetch.bind(window);
  const treePath = options.basePath === '' ? '/tree' : `${options.basePath}/tree`;
  const blobPrefix = options.basePath === '' ? '/blob/' : `${options.basePath}/blob/`;
  const updatePath = options.basePath === '' ? '/update' : `${options.basePath}/update`;
  const isEditorPath = (pathname: string): boolean =>
    pathname === treePath || pathname.startsWith(blobPrefix) || pathname === updatePath;

  const patchedFetch = async function patchedFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    let url: URL;
    try {
      url = resolveRequestUrl(input);
    } catch {
      return boundFetch(input as RequestInfo, init);
    }
    // Scope interception to this editor's origin. Foreign-origin requests are
    // never modified and never affect this tab's revision/base state.
    if (url.origin !== window.location.origin) {
      if (isEditorPath(url.pathname)) {
        log(state, options, 'foreign-origin-request-passthrough', {
          origin: url.origin,
          path: url.pathname,
        });
      }
      return boundFetch(input as RequestInfo, init);
    }
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();

    if (url.pathname === treePath && method === 'GET') {
      // The editor loads its tree (and therefore its edit base) once per page
      // context. Bind only the first-initiated tree request; subsequent or
      // overlapping tree reads are unused by the mounted editor and must never
      // replace its immutable edit base.
      const firstTreeRequest = !state.treeRequestStarted;
      if (firstTreeRequest) state.treeRequestStarted = true;
      const request = buildRequest(input, init, {});
      let response: Response;
      try {
        response = await boundFetch(request);
      } catch (error) {
        if (firstTreeRequest) {
          state.revision = null;
          log(state, options, 'tree-request-failed', {
            message: error instanceof Error ? error.name : 'unknown',
          });
        }
        throw error;
      }
      if (firstTreeRequest) {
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
      } else {
        log(state, options, 'tree-response-ignored', {
          status: response.status,
          revisionPresent: state.revision !== null,
          ignoredTokenPresent: Boolean(response.headers.get(options.revisionHeader)),
        });
      }
      return response;
    }

    if (url.pathname.startsWith(blobPrefix) && method === 'GET') {
      const extra: Record<string, string> = {};
      if (state.revision !== null) extra[options.revisionHeader] = state.revision;
      const request = buildRequest(input, init, extra);
      const response = await boundFetch(request);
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
      const base = serializedKey === null ? null : (state.draftBases.get(serializedKey) ?? null);
      const restored = serializedKey === null ? false : state.restoredKeys.has(serializedKey);

      if (
        serializedKey !== null &&
        ((base !== null && (base.unknown || !base.revision)) || (base === null && restored))
      ) {
        log(state, options, 'update-blocked-unknown-draft-base', {
          draftKey: serializedKey,
          source: base?.source ?? 'restored-without-base',
        });
        await restoreTabDraftOnConflict(state, options, serializedKey);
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
      if (base !== null && base.revision !== null) {
        token = base.revision;
        log(state, options, 'update-uses-draft-base-revision', {
          ...(serializedKey !== null ? { draftKey: serializedKey } : {}),
          matchesTabRevision: token === state.revision,
          tabRevisionPresent: state.revision !== null,
        });
      } else {
        token = state.revision;
        log(state, options, 'update-uses-tab-revision', {
          ...(serializedKey !== null ? { draftKey: serializedKey } : {}),
          hasSidecar: base !== null,
          revisionPresent: token !== null,
        });
      }

      const extra: Record<string, string> = {};
      if (token !== null) extra[options.revisionHeader] = token;
      const request = buildRequest(input, init, extra);
      const response = await boundFetch(request);
      if (response.ok) {
        const newToken = response.headers.get(options.revisionHeader);
        state.revision = newToken !== null && newToken.length > 0 ? newToken : null;
        if (serializedKey !== null) {
          // The saved context is now reconciled with the new commit; the draft
          // (if any) is being cleared/replaced by Keystatic. Future edits in
          // this tab bind to the new revision.
          state.restoredKeys.delete(serializedKey);
          state.tabDrafts.delete(serializedKey);
          clearDraftBase(state, options, serializedKey);
        }
        log(state, options, 'update-committed', {
          status: response.status,
          newRevisionBound: state.revision !== null,
        });
      } else {
        // Fail closed: preserve the existing revision/base, never retry/rebase,
        // and restore this tab's latest draft snapshot if the shared IndexedDB
        // record was deleted or replaced while this tab was editing.
        log(state, options, 'update-rejected', {
          status: response.status,
          conflict: response.headers.get('x-keystatic-conflict'),
        });
        if (serializedKey !== null) {
          await restoreTabDraftOnConflict(state, options, serializedKey);
        }
      }
      return response;
    }

    return boundFetch(input as RequestInfo, init);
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
    treeRequestStarted: false,
    restoredKeys: new Set<string>(),
    draftBases: new Map<string, DraftBase>(),
    tabDrafts: new Map<string, DraftSnapshot>(),
    storageWarningsLogged: new Set<string>(),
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
      const sidecar = state.draftBases.get(serialized);
      return sidecar === null || sidecar === undefined ? null : { ...sidecar };
    },
    listDraftBases: () => {
      const out: Record<string, DraftBase> = {};
      for (const [key, value] of state.draftBases) out[key] = { ...value };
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
