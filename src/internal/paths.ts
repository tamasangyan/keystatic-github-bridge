import { BridgeError } from './errors.js';
import { utf8DecodeStrict, utf8Encode } from './crypto.js';

export type PathFailureReason =
  | 'path_type'
  | 'path_leading_slash'
  | 'path_trailing_slash'
  | 'path_empty_segment'
  | 'path_traversal'
  | 'path_percent'
  | 'path_query'
  | 'path_fragment'
  | 'path_backslash'
  | 'path_control'
  | 'path_unicode'
  | 'path_git_metadata'
  | 'path_too_long';

export type PathValidation =
  | { readonly ok: true; readonly segments: readonly string[] }
  | { readonly ok: false; readonly reason: PathFailureReason };

// eslint-disable-next-line no-control-regex -- intentionally rejects control and bidi-format characters.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;
const RESERVED_SEGMENTS = new Set(['.git', '.gitmodules']);

export function pathUtf8ByteLength(path: string): number {
  return utf8Encode(path).byteLength;
}

export function isWellFormedUnicode(value: string): boolean {
  try {
    return utf8DecodeStrict(utf8Encode(value)) === value;
  } catch {
    return false;
  }
}

export function validateSafeRepoPath(path: unknown, maxBytes: number): PathValidation {
  if (typeof path !== 'string' || path.length === 0) return { ok: false, reason: 'path_type' };
  if (pathUtf8ByteLength(path) > maxBytes) return { ok: false, reason: 'path_too_long' };
  if (path.startsWith('/')) return { ok: false, reason: 'path_leading_slash' };
  if (path.endsWith('/')) return { ok: false, reason: 'path_trailing_slash' };
  if (path.includes('\\')) return { ok: false, reason: 'path_backslash' };
  if (path.includes('%')) return { ok: false, reason: 'path_percent' };
  // The unmodified Keystatic 0.6.10 UI embeds blob paths unencoded in a URL,
  // so '?' and '#' can never be fetched reliably and must not be writable.
  if (path.includes('?')) return { ok: false, reason: 'path_query' };
  if (path.includes('#')) return { ok: false, reason: 'path_fragment' };
  if (UNSAFE_CHARS.test(path)) return { ok: false, reason: 'path_control' };
  if (!isWellFormedUnicode(path) || path.normalize('NFC') !== path) {
    return { ok: false, reason: 'path_unicode' };
  }

  const segments = path.split('/');
  for (const segment of segments) {
    if (segment.length === 0) return { ok: false, reason: 'path_empty_segment' };
    if (segment === '.' || segment === '..') return { ok: false, reason: 'path_traversal' };
    const lowered = segment.toLowerCase();
    if (RESERVED_SEGMENTS.has(lowered)) return { ok: false, reason: 'path_git_metadata' };
  }
  return { ok: true, segments };
}

const FAILURE_MESSAGES: Record<PathFailureReason, string> = {
  path_type: 'The path must be a non-empty repository-relative path.',
  path_leading_slash: 'The path must not start with a slash.',
  path_trailing_slash: 'The path must not end with a slash.',
  path_empty_segment: 'The path must not contain empty segments.',
  path_traversal: 'The path must not contain "." or ".." segments.',
  path_percent: 'The path must not contain percent-encoded characters.',
  path_query:
    'The path must not contain "?" because the editor cannot fetch or save URL query characters.',
  path_fragment:
    'The path must not contain "#" because the editor cannot fetch or save URL fragment characters.',
  path_backslash: 'The path must not contain backslashes.',
  path_control: 'The path must not contain control or bidi-format characters.',
  path_unicode: 'The path must use unambiguous normalized Unicode.',
  path_git_metadata: 'The path must not reference Git metadata.',
  path_too_long: 'The path exceeds the configured length limit.',
};

export function assertSafeRepoPath(path: unknown, maxBytes: number): readonly string[] {
  const result = validateSafeRepoPath(path, maxBytes);
  if (result.ok) return result.segments;
  throw new BridgeError(400, 'invalid_path', FAILURE_MESSAGES[result.reason]);
}

const AMBIGUOUS_ENCODING_PATTERN = /%(?:2e|2f|5c|25|00)/i;

/**
 * Decodes the path portion of GET /blob/{sha}/{path} exactly once and rejects
 * ambiguous encodings, encoded separators, dot segments and stray escapes.
 */
export function decodeBlobPath(rawPath: string, maxBytes: number): string {
  if (rawPath.length === 0) throw new BridgeError(400, 'invalid_path', 'The blob path is missing.');
  const rawSegments = rawPath.split('/');
  const decodedSegments: string[] = [];

  for (const rawSegment of rawSegments) {
    if (rawSegment.length === 0) {
      throw new BridgeError(400, 'invalid_path', 'The path must not contain empty segments.');
    }
    if (rawSegment === '.' || rawSegment === '..') {
      throw new BridgeError(400, 'invalid_path', 'The path must not contain "." or ".." segments.');
    }
    if (AMBIGUOUS_ENCODING_PATTERN.test(rawSegment)) {
      throw new BridgeError(400, 'invalid_path', 'The path uses an ambiguous percent-encoding.');
    }
    // Reject stray or malformed percent escapes before decoding.
    if (/%(?![0-9a-f]{2})/i.test(rawSegment)) {
      throw new BridgeError(400, 'invalid_path', 'The path contains an invalid percent-encoding.');
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      throw new BridgeError(400, 'invalid_path', 'The path contains an invalid percent-encoding.');
    }
    if (
      decoded.length === 0 ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('%')
    ) {
      throw new BridgeError(400, 'invalid_path', 'The path uses an ambiguous encoding.');
    }
    decodedSegments.push(decoded);
  }

  const decodedPath = decodedSegments.join('/');
  assertSafeRepoPath(decodedPath, maxBytes);
  return decodedPath;
}

/** Encodes a safe repository path into individual URL path segments. */
export function encodePathSegments(segments: readonly string[]): string {
  return segments.map((segment) => encodeURIComponent(segment)).join('/');
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

export function assertPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}
