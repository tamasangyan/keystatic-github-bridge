import { gitBlobSha, bytesToBase64 } from './repo';
import type { TestRepository, TreeEntry } from './repo';
import { createRevisionCodec } from './revision';
import { MESSAGES } from '../shared/messages';

export { MESSAGES };

export type BridgeMode = 'protocol' | 'guarded';

export interface BridgeStubOptions {
  repo: TestRepository;
  secret: string;
  branch?: string;
  mode?: BridgeMode;
  /** Optional schema-derived path allowlist, e.g. ["content/posts/", "public/images/posts/"]. */
  allowedPathPrefixes?: string[];
  maxAdditions?: number;
  maxDeletions?: number;
  maxFileBytes?: number;
  maxBodyBytes?: number;
}

export interface BridgeLogEntry {
  seq: number;
  method: string;
  path: string;
  requestHeaders: Record<string, string>;
  requestBody?: unknown;
  status: number;
  responseHeaders: Record<string, string>;
  responseBody?: unknown;
  revisionPayload?: unknown;
}

export interface BridgeStub {
  handler: (request: Request) => Promise<Response>;
  log: BridgeLogEntry[];
  mode: BridgeMode;
  verifyRevision: (token: string | null | undefined) => RevisionResult;
}

export type RevisionResult =
  | { ok: true; payload: { v: 1; branch: string; headOid: string; treeOid: string; generation: number } }
  | { ok: false; status: 400 | 403 | 428; code: 'missing' | 'malformed' | 'invalid-signature' | 'wrong-branch'; message: string };

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

function textResponse(
  status: number,
  body: string,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

function recordHeaders(headers: Headers, names?: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of headers.entries()) {
    if (!names || names.includes(key)) {
      out[key] = value;
    }
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isSafeRepoPath(path: string): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.length > 1024) return false;
  if (path.startsWith('/') || path.endsWith('/')) return false;
  if (path.includes('\\') || path.includes('\0')) return false;
  // Reject control characters.
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const segments = path.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return false;
  return true;
}

function decodeBase64Strict(value: string): Uint8Array | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0) return new Uint8Array();
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(value)) return null;
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  if (normalized.length % 4 === 1) return null;
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  try {
    const buf = Buffer.from(padded, 'base64');
    const canonicalInput = normalized.replace(/=+$/g, '');
    const canonicalOutput = buf.toString('base64').replace(/=+$/g, '');
    if (canonicalInput !== canonicalOutput) return null;
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

interface ParsedUpdate {
  additions: Array<{ path: string; contents: Uint8Array }>;
  deletions: Array<{ path: string }>;
}

function parseUpdatePayload(
  raw: unknown,
  options: { allowedPathPrefixes?: string[]; maxAdditions: number; maxDeletions: number; maxFileBytes: number }
): ParsedUpdate | null {
  if (!isPlainObject(raw)) return null;
  const keys = Object.keys(raw).sort();
  if (keys.length !== 2 || keys[0] !== 'additions' || keys[1] !== 'deletions') return null;
  if (!Array.isArray(raw.additions) || !Array.isArray(raw.deletions)) return null;
  if (raw.additions.length > options.maxAdditions || raw.deletions.length > options.maxDeletions) return null;

  const allowed = (path: string) =>
    isSafeRepoPath(path) &&
    (!options.allowedPathPrefixes ||
      options.allowedPathPrefixes.some((prefix) =>
        prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix
      ));

  const seenAdditions = new Set<string>();
  const additions: Array<{ path: string; contents: Uint8Array }> = [];
  for (const item of raw.additions) {
    if (!isPlainObject(item)) return null;
    const itemKeys = Object.keys(item).sort();
    if (itemKeys.length !== 2 || itemKeys[0] !== 'contents' || itemKeys[1] !== 'path') return null;
    if (typeof item.path !== 'string' || typeof item.contents !== 'string') return null;
    if (!allowed(item.path) || seenAdditions.has(item.path)) return null;
    seenAdditions.add(item.path);
    const contents = decodeBase64Strict(item.contents);
    if (!contents) return null;
    if (contents.byteLength > options.maxFileBytes) return null;
    additions.push({ path: item.path, contents });
  }

  const seenDeletions = new Set<string>();
  const deletions: Array<{ path: string }> = [];
  for (const item of raw.deletions) {
    if (!isPlainObject(item)) return null;
    const itemKeys = Object.keys(item);
    if (itemKeys.length !== 1 || itemKeys[0] !== 'path') return null;
    if (typeof item.path !== 'string') return null;
    if (!allowed(item.path) || seenDeletions.has(item.path) || seenAdditions.has(item.path)) return null;
    seenDeletions.add(item.path);
    deletions.push({ path: item.path });
  }
  return { additions, deletions };
}

/**
 * Minimal Fetch-based bridge stub backed by an in-memory Git-like repository.
 * `protocol` mode mirrors Keystatic 0.6.10's local API; `guarded` mode adds the
 * signed revision precondition used by the concurrency gate.
 */
export function createBridgeStub(options: BridgeStubOptions): BridgeStub {
  const repo = options.repo;
  const branch = options.branch ?? repo.branch;
  const mode: BridgeMode = options.mode ?? 'protocol';
  const secret = options.secret;
  const codec = createRevisionCodec(secret);
  const maxAdditions = options.maxAdditions ?? 200;
  const maxDeletions = options.maxDeletions ?? 200;
  const maxFileBytes = options.maxFileBytes ?? 5 * 1024 * 1024;
  const maxBodyBytes = options.maxBodyBytes ?? 16 * 1024 * 1024;
  const log: BridgeLogEntry[] = [];
  let seq = 0;

  const mintRevision = (): string => {
    const head = repo.head(branch);
    return codec.sign({
      branch,
      headOid: head.oid,
      treeOid: head.treeOid,
      generation: repo.headGeneration(branch),
    });
  };

  function verifyRevision(token: string | null | undefined): RevisionResult {
    if (mode !== 'guarded') {
      throw new Error('verifyRevision is only meaningful in guarded mode');
    }
    if (token === null || token === undefined || token === '') {
      return { ok: false, status: 428, code: 'missing', message: MESSAGES.missingRevisionUpdate };
    }
    const verified = codec.verify(token);
    if (!verified.ok) {
      if (verified.reason === 'invalid-signature') {
        return { ok: false, status: 403, code: 'invalid-signature', message: MESSAGES.invalidRevisionUpdate };
      }
      return { ok: false, status: 400, code: 'malformed', message: MESSAGES.malformedRevisionUpdate };
    }
    if (verified.payload.branch !== branch) {
      return { ok: false, status: 403, code: 'wrong-branch', message: MESSAGES.invalidRevisionUpdate };
    }
    return { ok: true, payload: verified.payload };
  }

  const record = (
    method: string,
    path: string,
    request: Request,
    status: number,
    responseHeaders: Record<string, string>,
    extras: { requestBody?: unknown; responseBody?: unknown; revisionPayload?: unknown } = {}
  ) => {
    const entry: BridgeLogEntry = {
      seq: ++seq,
      method,
      path,
      requestHeaders: recordHeaders(request.headers),
      status,
      responseHeaders,
      ...extras,
    };
    log.push(entry);
  };

  const handler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    let params: string[];
    try {
      params = url.pathname
        .replace(/^\/api\/keystatic\/?/, '')
        .split('/')
        .map((part) => decodeURIComponent(part))
        .filter(Boolean);
    } catch {
      record(method, url.pathname, request, 400, {}, { responseBody: MESSAGES.badRequest });
      return textResponse(400, MESSAGES.badRequest);
    }
    const joined = params.join('/');
    const safePathForLog = `/${params.join('/')}`;

    // GET /api/keystatic/tree
    if (method === 'GET' && joined === 'tree') {
      if (request.headers.get('no-cors') !== '1') {
        record(method, safePathForLog, request, 400, {}, { responseBody: MESSAGES.badRequest });
        return textResponse(400, MESSAGES.badRequest);
      }
      const head = repo.head(branch);
      const headers: Record<string, string> = { 'cache-control': 'no-store' };
      if (mode === 'guarded') {
        headers['x-keystatic-revision'] = mintRevision();
      }
      const response = jsonResponse(200, head.entries, headers);
      record(method, safePathForLog, request, 200, responseHeadersOf(response), {
        responseBody: head.entries,
        revisionPayload: headers['x-keystatic-revision'] ? { treeOid: head.treeOid, headOid: head.oid } : undefined,
      });
      return response;
    }

    // GET /api/keystatic/blob/{sha}/{path...}
    if (method === 'GET' && params[0] === 'blob') {
      if (request.headers.get('no-cors') !== '1') {
        record(method, safePathForLog, request, 400, {}, { responseBody: MESSAGES.badRequest });
        return textResponse(400, MESSAGES.badRequest);
      }
      const expectedSha = params[1];
      const filepath = params.slice(2).join('/');
      const validPath =
        isSafeRepoPath(filepath) &&
        (!options.allowedPathPrefixes ||
          options.allowedPathPrefixes.some((prefix) =>
            prefix.endsWith('/') ? filepath.startsWith(prefix) : filepath === prefix
          ));
      if (!expectedSha || !validPath) {
        record(method, safePathForLog, request, 400, {}, { responseBody: MESSAGES.badRequest });
        return textResponse(400, MESSAGES.badRequest);
      }

      let snapshotOid: string;
      if (mode === 'guarded') {
        const token = request.headers.get('x-keystatic-revision');
        const verified = verifyRevision(token);
        if (!verified.ok) {
          const status = verified.status === 428 ? 428 : verified.status;
          const message =
            verified.code === 'missing'
              ? MESSAGES.missingRevisionBlob
              : verified.code === 'invalid-signature'
                ? MESSAGES.invalidRevisionBlob
                : MESSAGES.malformedRevisionBlob;
          record(method, safePathForLog, request, status, {}, {
            responseBody: message,
            revisionPayload: verified.code === 'missing' ? undefined : { code: verified.code },
          });
          return textResponse(status as 400 | 403 | 428, message);
        }
        snapshotOid = verified.payload.headOid;
      } else {
        snapshotOid = repo.headOid(branch);
      }

      const commit = repo.getCommit(snapshotOid);
      const contents = commit?.files.get(filepath);
      if (!commit || !contents) {
        record(method, safePathForLog, request, 404, {}, { responseBody: MESSAGES.notFound });
        return textResponse(404, MESSAGES.notFound);
      }
      const actualSha = gitBlobSha(contents);
      if (expectedSha !== actualSha) {
        record(method, safePathForLog, request, 404, {}, { responseBody: MESSAGES.notFound });
        return textResponse(404, MESSAGES.notFound);
      }
      const response = new Response(Buffer.from(contents) as unknown as BodyInit, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-store',
        },
      });
      record(method, safePathForLog, request, 200, responseHeadersOf(response), {
        responseBody: {
          kind: 'bytes',
          byteLength: contents.byteLength,
          base64: bytesToBase64(contents),
        },
        revisionPayload: mode === 'guarded' ? { snapshotOid } : { snapshotOid },
      });
      return response;
    }

    // POST /api/keystatic/update
    if (method === 'POST' && joined === 'update') {
      if (
        request.headers.get('no-cors') !== '1' ||
        request.headers.get('content-type') !== 'application/json'
      ) {
        record(method, safePathForLog, request, 400, {}, { responseBody: MESSAGES.badRequest });
        return textResponse(400, MESSAGES.badRequest);
      }
      const declaredLength = request.headers.get('content-length');
      if (declaredLength && Number(declaredLength) > maxBodyBytes) {
        record(method, safePathForLog, request, 413, {}, { responseBody: MESSAGES.payloadTooLarge });
        return textResponse(413, MESSAGES.payloadTooLarge);
      }
      let rawText: string;
      try {
        rawText = await request.text();
      } catch {
        record(method, safePathForLog, request, 400, {}, { responseBody: MESSAGES.badData });
        return textResponse(400, MESSAGES.badData);
      }
      if (Buffer.byteLength(rawText, 'utf8') > maxBodyBytes) {
        record(method, safePathForLog, request, 413, {}, { responseBody: MESSAGES.payloadTooLarge });
        return textResponse(413, MESSAGES.payloadTooLarge);
      }

      // In guarded mode check revision presence/signature before payload work so
      // unauthenticated revisions cannot force payload processing.
      let revision: RevisionResult | null = null;
      if (mode === 'guarded') {
        revision = verifyRevision(request.headers.get('x-keystatic-revision'));
        if (!revision.ok) {
          const status = revision.status;
          const message = revision.message;
          record(method, safePathForLog, request, status, {}, {
            responseBody: message,
            requestBody: '(not parsed: revision rejected)',
          });
          return textResponse(status, message);
        }
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        record(method, safePathForLog, request, 400, {}, {
          requestBody: '(invalid JSON)',
          responseBody: MESSAGES.badData,
        });
        return textResponse(400, MESSAGES.badData);
      }
      const parsed = parseUpdatePayload(parsedJson, {
        allowedPathPrefixes: options.allowedPathPrefixes,
        maxAdditions,
        maxDeletions,
        maxFileBytes,
      });
      if (!parsed) {
        record(method, safePathForLog, request, 400, {}, {
          requestBody: normalizeBodyForLog(parsedJson),
          responseBody: MESSAGES.badData,
        });
        return textResponse(400, MESSAGES.badData);
      }

      if (parsed.additions.length === 0 && parsed.deletions.length === 0) {
        record(method, safePathForLog, request, 400, {}, {
          requestBody: normalizeBodyForLog(parsedJson),
          responseBody: MESSAGES.badData,
        });
        return textResponse(400, MESSAGES.badData);
      }

      let expectedHeadOid: string;
      if (mode === 'guarded') {
        const payload = (revision as Extract<RevisionResult, { ok: true }>).payload;
        const currentHead = repo.headOid(branch);
        const currentGeneration = repo.headGeneration(branch);
        if (payload.headOid !== currentHead || payload.generation !== currentGeneration) {
          const message = MESSAGES.staleRevision(branch, payload.headOid, currentHead);
          record(method, safePathForLog, request, 409, {}, {
            requestBody: normalizeBodyForLog(parsedJson),
            responseBody: message,
            revisionPayload: {
              expectedHeadOid: payload.headOid,
              expectedGeneration: payload.generation,
              currentHeadOid: currentHead,
              currentGeneration,
            },
          });
          return textResponse(409, message);
        }
        expectedHeadOid = payload.headOid;
      } else {
        expectedHeadOid = repo.headOid(branch);
      }

      const result = repo.commitChanges({
        branch,
        expectedHeadOid,
        additions: parsed.additions,
        deletions: parsed.deletions,
      });
      if (result.status === 409) {
        const message = MESSAGES.staleRevision(branch, expectedHeadOid, repo.headOid(branch));
        record(method, safePathForLog, request, 409, {}, {
          requestBody: normalizeBodyForLog(parsedJson),
          responseBody: message,
        });
        return textResponse(409, message);
      }
      if (result.status !== 200 || !result.entries || !result.commit) {
        const message = result.message ?? MESSAGES.badData;
        record(method, safePathForLog, request, 400, {}, {
          requestBody: normalizeBodyForLog(parsedJson),
          responseBody: message,
        });
        return textResponse(400, message);
      }

      const headers: Record<string, string> = { 'cache-control': 'no-store' };
      if (mode === 'guarded') {
        headers['x-keystatic-revision'] = mintRevision();
      }
      const response = jsonResponse(200, result.entries, headers);
      record(method, safePathForLog, request, 200, responseHeadersOf(response), {
        requestBody: normalizeBodyForLog(parsedJson),
        responseBody: result.entries,
        revisionPayload: {
          parentOid: result.commit.parent,
          newHeadOid: result.commit.oid,
          treeOid: result.commit.treeOid,
        },
      });
      return response;
    }

    record(method, safePathForLog, request, 404, {}, { responseBody: MESSAGES.notFound });
    return textResponse(404, MESSAGES.notFound);
  };

  return { handler, log, mode, verifyRevision };
}

function normalizeBodyForLog(value: unknown): unknown {
  if (isPlainObject(value) && Array.isArray(value.additions) && Array.isArray(value.deletions)) {
    return {
      additions: value.additions.map((addition) =>
        isPlainObject(addition)
          ? {
              path: addition.path,
              contents:
                typeof addition.contents === 'string'
                  ? summarizeBase64(addition.contents)
                  : addition.contents,
            }
          : addition
      ),
      deletions: value.deletions,
    };
  }
  return value;
}

function summarizeBase64(value: string): { encoding: 'base64'; byteLength: number; base64: string } {
  const bytes = Buffer.from(value, 'base64');
  return {
    encoding: 'base64',
    byteLength: bytes.byteLength,
    base64: bytes.toString('base64'),
  };
}

function responseHeadersOf(response: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of response.headers.entries()) {
    out[key] = value;
  }
  return out;
}

/** Convenience for tests: typed wrapper around a tree entry list. */
export function findTreeEntry(entries: TreeEntry[], path: string): TreeEntry | undefined {
  return entries.find((entry) => entry.path === path);
}
