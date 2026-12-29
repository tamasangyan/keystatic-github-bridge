import { BridgeError } from './errors.js';
import { validateSafeRepoPath } from './paths.js';
import type { BridgeLimits } from '../types.js';
import type { PathAuthorizer } from './schema-authorizer.js';

export interface TreeEntry {
  readonly path: string;
  readonly mode: '040000' | '100644' | '100755';
  readonly type: 'blob' | 'tree';
  readonly sha: string;
}

export interface RawTreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
  readonly size?: number;
}

const SHA_PATTERN = /^[0-9a-f]{40}$/;

function invalidTree(): BridgeError {
  return new BridgeError(
    502,
    'invalid_github_response',
    'The repository tree response was malformed.',
  );
}

function unsupportedEntry(message: string): BridgeError {
  return new BridgeError(500, 'unsupported_repository_entry', message);
}

/**
 * Validates a full repository tree snapshot and returns a normalized,
 * parent-before-child ordered list. Rejects symlinks, submodules, duplicate or
 * unsafe paths and malformed entries so no downstream code has to handle them.
 */
export function normalizeTreeEntries(rawEntries: unknown, limits: BridgeLimits): TreeEntry[] {
  if (!Array.isArray(rawEntries)) throw invalidTree();
  if (rawEntries.length > limits.maxTreeEntries) {
    throw new BridgeError(
      500,
      'repository_tree_too_large',
      'The repository tree exceeds the configured entry limit and cannot be authorized safely.',
    );
  }

  const byPath = new Map<string, TreeEntry>();

  for (const raw of rawEntries) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw invalidTree();
    const entry = raw as Record<string, unknown>;
    if (typeof entry.path !== 'string') throw invalidTree();
    const validation = validateSafeRepoPath(entry.path, limits.maxPathBytes);
    if (!validation.ok) {
      throw unsupportedEntry('The repository contains a path that cannot be processed safely.');
    }
    if (typeof entry.sha !== 'string' || !SHA_PATTERN.test(entry.sha)) throw invalidTree();
    if (typeof entry.mode !== 'string' || typeof entry.type !== 'string') throw invalidTree();
    if (byPath.has(entry.path)) {
      throw unsupportedEntry('The repository tree contains duplicate paths.');
    }

    if (entry.mode === '120000') {
      throw unsupportedEntry('The repository contains a symbolic link, which is not supported.');
    }
    if (entry.type === 'commit' || entry.mode === '160000') {
      throw unsupportedEntry('The repository contains a submodule, which is not supported.');
    }

    if (entry.type === 'tree') {
      if (entry.mode !== '040000')
        throw unsupportedEntry('The repository contains an unsupported tree mode.');
      byPath.set(entry.path, {
        path: entry.path,
        mode: '040000',
        type: 'tree',
        sha: entry.sha,
      });
      continue;
    }

    if (entry.type === 'blob') {
      if (entry.mode !== '100644' && entry.mode !== '100755') {
        throw unsupportedEntry('The repository contains a file with an unsupported mode.');
      }
      byPath.set(entry.path, {
        path: entry.path,
        mode: entry.mode,
        type: 'blob',
        sha: entry.sha,
      });
      continue;
    }

    throw unsupportedEntry('The repository contains an unsupported entry type.');
  }

  // Every non-root entry must have an ancestor directory entry, and no blob may act as a directory.
  for (const entry of byPath.values()) {
    const segments = entry.path.split('/');
    for (let i = 1; i < segments.length; i += 1) {
      const ancestorPath = segments.slice(0, i).join('/');
      const ancestor = byPath.get(ancestorPath);
      if (!ancestor) {
        throw invalidTree();
      }
      if (ancestor.type !== 'tree') {
        throw unsupportedEntry(
          'The repository tree contains conflicting file and directory paths.',
        );
      }
    }
  }

  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Returns only permitted blobs plus the tree entries needed to describe them. */
export function filterPermittedTreeEntries(
  entries: readonly TreeEntry[],
  authorizer: PathAuthorizer,
): TreeEntry[] {
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const included = new Map<string, TreeEntry>();

  for (const entry of entries) {
    if (entry.type !== 'blob') continue;
    if (!authorizer.isAllowed(entry.path)) continue;
    included.set(entry.path, entry);
    const segments = entry.path.split('/');
    for (let i = 1; i < segments.length; i += 1) {
      const ancestorPath = segments.slice(0, i).join('/');
      const ancestor = byPath.get(ancestorPath);
      if (ancestor !== undefined && ancestor.type === 'tree') {
        included.set(ancestor.path, ancestor);
      }
    }
  }

  return [...included.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function toProtocolEntries(entries: readonly TreeEntry[]): TreeEntry[] {
  return entries.map((entry) => ({
    path: entry.path,
    mode: entry.mode,
    type: entry.type,
    sha: entry.sha,
  }));
}
