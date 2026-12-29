import { decodeBase64 } from './base64.js';
import { BridgeError } from './errors.js';
import { assertSafeRepoPath } from './paths.js';
import type { TreeEntry } from './tree.js';
import type { BridgeLimits } from '../types.js';
import type { PathAuthorizer } from './schema-authorizer.js';

export interface UpdatePlan {
  readonly additions: readonly { readonly path: string; readonly bytes: Uint8Array }[];
  readonly deletions: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidPayload(message: string): BridgeError {
  return new BridgeError(400, 'invalid_payload', message);
}

function assertSafeAndAllowed(
  path: unknown,
  authorizer: PathAuthorizer,
  limits: BridgeLimits,
): string {
  const safePath = assertSafeRepoPath(path, limits.maxPathBytes).join('/');
  if (!authorizer.isAllowed(safePath)) {
    throw new BridgeError(
      403,
      'path_not_allowed',
      'The requested path is outside the configured Keystatic content locations.',
    );
  }
  return safePath;
}

/** Parses and validates POST /update JSON completely before any backend call. */
export function parseUpdatePayload(
  bodyText: string,
  authorizer: PathAuthorizer,
  limits: BridgeLimits,
): UpdatePlan {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new BridgeError(400, 'invalid_json', 'The request body is not valid JSON.');
  }

  if (!isPlainObject(parsed)) throw invalidPayload('The update payload must be a JSON object.');
  for (const key of Object.keys(parsed)) {
    if (key !== 'additions' && key !== 'deletions') {
      throw invalidPayload('The update payload contains an unsupported property.');
    }
  }
  if (!Array.isArray(parsed.additions) || !Array.isArray(parsed.deletions)) {
    throw invalidPayload('The update payload must include additions and deletions arrays.');
  }

  const totalOperations = parsed.additions.length + parsed.deletions.length;
  if (totalOperations === 0) {
    throw new BridgeError(
      400,
      'empty_update',
      'The update does not contain any additions or deletions.',
    );
  }
  if (totalOperations > limits.maxUpdateFiles) {
    throw new BridgeError(413, 'limit_exceeded', 'The update contains too many file operations.');
  }

  const additionPaths = new Set<string>();
  const deletionPaths = new Set<string>();
  const additions: { path: string; bytes: Uint8Array }[] = [];
  const deletions: string[] = [];
  let totalDecodedBytes = 0;
  const maxEncodedAdditionLength = Math.ceil(limits.maxBlobBytes / 3) * 4;

  for (const rawAddition of parsed.additions) {
    if (!isPlainObject(rawAddition)) throw invalidPayload('Each addition must be an object.');
    for (const key of Object.keys(rawAddition)) {
      if (key !== 'path' && key !== 'contents') {
        throw invalidPayload('An addition contains an unsupported property.');
      }
    }
    if (typeof rawAddition.path !== 'string' || typeof rawAddition.contents !== 'string') {
      throw invalidPayload('Each addition requires a string path and base64 contents.');
    }
    const path = assertSafeAndAllowed(rawAddition.path, authorizer, limits);
    if (additionPaths.has(path)) {
      throw new BridgeError(400, 'invalid_update', 'The update contains duplicate additions.');
    }
    additionPaths.add(path);

    if (rawAddition.contents.length > maxEncodedAdditionLength) {
      throw new BridgeError(
        413,
        'blob_too_large',
        'An added file exceeds the configured size limit.',
      );
    }
    let bytes: Uint8Array;
    try {
      bytes = decodeBase64(rawAddition.contents);
    } catch {
      throw invalidPayload('An added file does not contain valid canonical base64.');
    }
    if (bytes.byteLength > limits.maxBlobBytes) {
      throw new BridgeError(
        413,
        'blob_too_large',
        'An added file exceeds the configured size limit.',
      );
    }
    totalDecodedBytes += bytes.byteLength;
    if (totalDecodedBytes > limits.maxTotalDecodedBytes) {
      throw new BridgeError(
        413,
        'limit_exceeded',
        'The update exceeds the configured total upload limit.',
      );
    }
    additions.push({ path, bytes });
  }

  for (const rawDeletion of parsed.deletions) {
    if (!isPlainObject(rawDeletion)) throw invalidPayload('Each deletion must be an object.');
    for (const key of Object.keys(rawDeletion)) {
      if (key !== 'path') throw invalidPayload('A deletion contains an unsupported property.');
    }
    if (typeof rawDeletion.path !== 'string') {
      throw invalidPayload('Each deletion requires a string path.');
    }
    const path = assertSafeAndAllowed(rawDeletion.path, authorizer, limits);
    if (deletionPaths.has(path)) {
      throw new BridgeError(400, 'invalid_update', 'The update contains duplicate deletions.');
    }
    deletionPaths.add(path);
    deletions.push(path);
  }

  for (const path of additionPaths) {
    if (deletionPaths.has(path)) {
      throw new BridgeError(
        400,
        'invalid_update',
        'The update cannot both add and delete the same path.',
      );
    }
  }

  for (const path of additionPaths) {
    const segments = path.split('/');
    for (let i = 1; i < segments.length; i += 1) {
      if (additionPaths.has(segments.slice(0, i).join('/'))) {
        throw new BridgeError(
          400,
          'invalid_update',
          'The update cannot add a file beneath another added file.',
        );
      }
    }
  }

  return { additions, deletions };
}

/**
 * Validates update semantics against the base snapshot tree (deletions exist,
 * additions do not collide with existing files or directories) before commit.
 */
export function validatePlanAgainstSnapshot(plan: UpdatePlan, entries: readonly TreeEntry[]): void {
  const blobs = new Map<string, TreeEntry>();
  const directories = new Set<string>();
  for (const entry of entries) {
    if (entry.type === 'blob') blobs.set(entry.path, entry);
    else directories.add(entry.path);
  }

  const deleted = new Set<string>();
  for (const path of plan.deletions) {
    if (!blobs.has(path)) {
      throw new BridgeError(
        400,
        'invalid_update',
        'The update tried to delete a file that is not present in the base snapshot.',
      );
    }
    deleted.add(path);
  }

  const remainingBlobs = new Set<string>();
  const directoriesContainingBlobs = new Set<string>();
  for (const path of blobs.keys()) {
    if (deleted.has(path)) continue;
    remainingBlobs.add(path);
    const segments = path.split('/');
    for (let i = 1; i < segments.length; i += 1) {
      directoriesContainingBlobs.add(segments.slice(0, i).join('/'));
    }
  }

  for (const addition of plan.additions) {
    if (directories.has(addition.path)) {
      throw new BridgeError(
        400,
        'invalid_update',
        'The update cannot add a file at a path that is a directory.',
      );
    }
    const segments = addition.path.split('/');
    for (let i = 1; i < segments.length; i += 1) {
      const ancestor = segments.slice(0, i).join('/');
      if (remainingBlobs.has(ancestor)) {
        throw new BridgeError(
          400,
          'invalid_update',
          'The update cannot add a file beneath an existing file.',
        );
      }
    }
    if (directoriesContainingBlobs.has(addition.path)) {
      throw new BridgeError(
        400,
        'invalid_update',
        'The update cannot add a file at a path that contains existing files.',
      );
    }
  }
}

/**
 * Rejects an update that would push the resulting repository tree over
 * `maxTreeEntries` (blobs plus their ancestor directories) before either
 * backend mutates the repository.
 */
export function assertProjectedTreeEntryLimit(
  plan: UpdatePlan,
  entries: readonly TreeEntry[],
  maxTreeEntries: number,
): void {
  const blobs = new Set<string>();
  for (const entry of entries) {
    if (entry.type === 'blob') blobs.add(entry.path);
  }
  for (const path of plan.deletions) blobs.delete(path);
  for (const addition of plan.additions) blobs.add(addition.path);

  const directories = new Set<string>();
  for (const path of blobs) {
    const segments = path.split('/');
    for (let i = 1; i < segments.length; i += 1) {
      directories.add(segments.slice(0, i).join('/'));
    }
  }
  if (blobs.size + directories.size > maxTreeEntries) {
    throw new BridgeError(
      413,
      'limit_exceeded',
      'The update would make the repository tree exceed the configured entry limit.',
    );
  }
}
