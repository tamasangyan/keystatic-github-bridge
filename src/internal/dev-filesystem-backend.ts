import { lstatSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { BridgeConfigError, BridgeError } from './errors.js';
import { gitBlobSha, gitTreeSha } from './git-object.js';
import { CONFLICT_MESSAGE } from './messages.js';
import { randomId } from './crypto.js';
import { validateSafeRepoPath } from './paths.js';
import {
  assertProjectedTreeEntryLimit,
  validatePlanAgainstSnapshot,
  type UpdatePlan,
} from './update.js';
import type { RepositoryBackend, RepositorySnapshot } from './backend.js';
import type { BridgeLimits } from '../types.js';
import type { TreeEntry } from './tree.js';

interface DirectoryNode {
  readonly directories: Map<string, DirectoryNode>;
  readonly files: Map<string, string>;
}

interface SnapshotData {
  readonly rootSha: string;
  readonly entries: readonly TreeEntry[];
}

function unsupportedEntry(
  message = 'The development workspace contains an unsupported entry.',
): BridgeError {
  return new BridgeError(500, 'unsupported_repository_entry', message);
}

function snapshotChanged(): BridgeError {
  return new BridgeError(
    409,
    'snapshot_changed',
    'The development workspace changed while the snapshot was being read. Reload and try again.',
  );
}

function revisionConflict(): BridgeError {
  return new BridgeError(409, 'revision_conflict', CONFLICT_MESSAGE);
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

const SKIPPED_DIRECTORIES = new Set(['node_modules', '.next', 'coverage']);

export function assertFilesystemRoot(root: string): void {
  let stat;
  try {
    stat = lstatSync(root);
  } catch {
    throw new BridgeConfigError(
      '`development.filesystemRoot` does not exist or is not accessible.',
    );
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new BridgeConfigError(
      '`development.filesystemRoot` must be a real directory, not a symlink.',
    );
  }
}

export class FilesystemBackend implements RepositoryBackend {
  readonly kind = 'filesystem' as const;
  private readonly root: string;
  private readonly limits: BridgeLimits;

  constructor(root: string, limits: BridgeLimits) {
    assertFilesystemRoot(root);
    this.root = root;
    this.limits = limits;
  }

  private async assertRootIsDirectory(): Promise<void> {
    let stat;
    try {
      stat = await lstat(this.root);
    } catch {
      throw unsupportedEntry('The development workspace root is not accessible.');
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw unsupportedEntry('The development workspace root must be a real directory.');
    }
  }

  private async buildSnapshot(): Promise<SnapshotData> {
    await this.assertRootIsDirectory();
    const root: DirectoryNode = { directories: new Map(), files: new Map() };
    const entries: TreeEntry[] = [];
    let fileCount = 0;

    const getDirectory = (segments: readonly string[]): DirectoryNode => {
      let node = root;
      for (const segment of segments) {
        let child = node.directories.get(segment);
        if (child === undefined) {
          child = { directories: new Map(), files: new Map() };
          node.directories.set(segment, child);
        }
        node = child;
      }
      return node;
    };

    const walk = async (
      absoluteDir: string,
      relativeSegments: readonly string[],
    ): Promise<void> => {
      let dirEntries;
      try {
        dirEntries = await readdir(absoluteDir, { withFileTypes: true });
      } catch {
        throw unsupportedEntry('The development workspace contains an unreadable directory.');
      }
      dirEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const dirent of dirEntries) {
        const name = dirent.name;
        const isRootGit = relativeSegments.length === 0 && name === '.git';
        if (isRootGit) continue;
        if (name === '.git') {
          throw unsupportedEntry('Submodules and nested Git metadata are not supported.');
        }
        if (relativeSegments.length === 0 && SKIPPED_DIRECTORIES.has(name)) continue;

        const childSegments = [...relativeSegments, name];
        const relativePath = childSegments.join('/');
        if (!validateSafeRepoPath(relativePath, this.limits.maxPathBytes).ok) {
          throw unsupportedEntry('The development workspace contains an unsafe path.');
        }
        const absolutePath = join(absoluteDir, name);
        let stat;
        try {
          stat = await lstat(absolutePath);
        } catch {
          throw unsupportedEntry('The development workspace contains an unreadable entry.');
        }
        if (stat.isSymbolicLink()) {
          throw unsupportedEntry('Symbolic links are not supported in the development workspace.');
        }
        if (stat.isDirectory()) {
          fileCount += 1;
          if (fileCount > this.limits.maxTreeEntries) {
            throw new BridgeError(
              500,
              'repository_tree_too_large',
              'The development workspace exceeds the configured entry limit.',
            );
          }
          getDirectory(childSegments);
          await walk(absolutePath, childSegments);
          continue;
        }
        if (!stat.isFile()) {
          throw unsupportedEntry('The development workspace contains an unsupported entry type.');
        }
        fileCount += 1;
        if (fileCount > this.limits.maxTreeEntries) {
          throw new BridgeError(
            500,
            'repository_tree_too_large',
            'The development workspace exceeds the configured entry limit.',
          );
        }
        let bytes: Uint8Array;
        try {
          bytes = await readFile(absolutePath);
        } catch {
          throw unsupportedEntry('The development workspace contains an unreadable file.');
        }
        const sha = await gitBlobSha(bytes);
        entries.push({
          path: relativePath,
          mode: '100644',
          type: 'blob',
          sha,
        });
        getDirectory(relativeSegments).files.set(name, sha);
      }
    };

    await walk(this.root, []);

    const computeTree = async (
      node: DirectoryNode,
      segments: readonly string[],
    ): Promise<string> => {
      const children: { name: string; mode: string; sha: string }[] = [];
      for (const [name, sha] of node.files) {
        children.push({ name, mode: '100644', sha });
      }
      for (const [name, child] of node.directories) {
        const childSegments = [...segments, name];
        const childSha = await computeTree(child, childSegments);
        children.push({ name, mode: '040000', sha: childSha });
        entries.push({
          path: childSegments.join('/'),
          mode: '040000',
          type: 'tree',
          sha: childSha,
        });
      }
      return gitTreeSha(children);
    };

    const rootSha = await computeTree(root, []);
    const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { rootSha, entries: sorted };
  }

  async getCurrentSnapshot(): Promise<RepositorySnapshot> {
    const snapshot = await this.buildSnapshot();
    return {
      snapshotId: snapshot.rootSha,
      treeId: snapshot.rootSha,
      entries: snapshot.entries,
    };
  }

  async getSnapshotById(snapshotId: string): Promise<RepositorySnapshot> {
    const snapshot = await this.buildSnapshot();
    if (snapshot.rootSha !== snapshotId) {
      throw new BridgeError(
        404,
        'snapshot_not_found',
        'The requested snapshot is no longer available.',
      );
    }
    return {
      snapshotId: snapshot.rootSha,
      treeId: snapshot.rootSha,
      entries: snapshot.entries,
    };
  }

  private async inspectTarget(
    segments: readonly string[],
    mode: 'read' | 'write',
  ): Promise<{ absolutePath: string; exists: boolean; isDirectory: boolean }> {
    await this.assertRootIsDirectory();
    let current = this.root;
    let exists = true;
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i];
      if (segment === undefined) throw new BridgeError(400, 'invalid_path', 'The path is invalid.');
      current = join(current, segment);
      const isLast = i === segments.length - 1;
      if (!exists) continue;
      let stat;
      try {
        stat = await lstat(current);
      } catch (error) {
        if (isErrno(error, 'ENOENT')) {
          exists = false;
          if (mode === 'read') {
            throw new BridgeError(404, 'blob_not_found', 'The requested blob was not found.');
          }
          continue;
        }
        throw unsupportedEntry();
      }
      if (stat.isSymbolicLink()) {
        throw unsupportedEntry('Symbolic links are not supported in the development workspace.');
      }
      if (!isLast) {
        if (!stat.isDirectory()) {
          if (mode === 'read') {
            throw new BridgeError(404, 'blob_not_found', 'The requested blob was not found.');
          }
          throw new BridgeError(
            400,
            'invalid_update',
            'The update cannot create a path beneath an existing file.',
          );
        }
      } else if (mode === 'read' && !stat.isFile()) {
        throw new BridgeError(404, 'blob_not_found', 'The requested blob was not found.');
      }
      if (isLast) {
        return { absolutePath: current, exists: true, isDirectory: stat.isDirectory() };
      }
    }
    const absolutePath = join(this.root, ...segments);
    if (!absolutePath.startsWith(this.root + sep)) {
      throw new BridgeError(400, 'invalid_path', 'The path escapes the workspace root.');
    }
    return { absolutePath, exists: false, isDirectory: false };
  }

  async readBlob(snapshot: RepositorySnapshot, path: string, sha: string): Promise<Uint8Array> {
    const entry = snapshot.entries.find((candidate) => candidate.path === path);
    if (entry === undefined || entry.type !== 'blob' || entry.sha !== sha) {
      throw new BridgeError(
        404,
        'blob_not_found',
        'The requested blob was not found in this snapshot.',
      );
    }
    const segments = path.split('/');
    const target = await this.inspectTarget(segments, 'read');
    if (!target.exists || target.isDirectory) {
      throw new BridgeError(404, 'blob_not_found', 'The requested blob was not found.');
    }
    let bytes: Uint8Array;
    try {
      bytes = await readFile(target.absolutePath);
    } catch {
      throw new BridgeError(404, 'blob_not_found', 'The requested blob was not found.');
    }
    if (bytes.byteLength > this.limits.maxBlobBytes) {
      throw new BridgeError(
        413,
        'blob_too_large',
        'The requested blob exceeds the configured size limit.',
      );
    }
    const actualSha = await gitBlobSha(bytes);
    if (actualSha !== sha) throw snapshotChanged();
    return bytes;
  }

  async commitUpdate(input: {
    readonly baseSnapshotId: string;
    readonly requestId: string;
    readonly plan: UpdatePlan;
  }): Promise<RepositorySnapshot> {
    const before = await this.buildSnapshot();
    if (before.rootSha !== input.baseSnapshotId) throw revisionConflict();
    validatePlanAgainstSnapshot(input.plan, before.entries);
    assertProjectedTreeEntryLimit(input.plan, before.entries, this.limits.maxTreeEntries);

    // Validate every target before touching the filesystem.
    const additionTargets: { path: string; absolutePath: string; bytes: Uint8Array }[] = [];
    for (const addition of input.plan.additions) {
      const target = await this.inspectTarget(addition.path.split('/'), 'write');
      if (target.exists && target.isDirectory) {
        throw new BridgeError(400, 'invalid_update', 'The update cannot overwrite a directory.');
      }
      additionTargets.push({
        path: addition.path,
        absolutePath: target.absolutePath,
        bytes: addition.bytes,
      });
    }
    const deletionTargets: { path: string; absolutePath: string }[] = [];
    for (const path of input.plan.deletions) {
      const target = await this.inspectTarget(path.split('/'), 'read');
      if (!target.exists || target.isDirectory) {
        throw new BridgeError(
          400,
          'invalid_update',
          'The update tried to delete a file that is not present in the base snapshot.',
        );
      }
      deletionTargets.push({ path, absolutePath: target.absolutePath });
    }

    await this.assertRootIsDirectory();
    const stagingDir = join(this.root, `.keystatic-bridge-tmp-${randomId()}`);
    const createdDirectories: string[] = [];
    const movedBackups: { backupPath: string; originalPath: string }[] = [];
    const placedAdditions: { absolutePath: string; backup?: string }[] = [];
    let stagingCreated = false;

    try {
      await mkdir(stagingDir);
      stagingCreated = true;

      // Stage all new file contents before modifying any target.
      const staged: { absolutePath: string; stagedPath: string; bytes: Uint8Array }[] = [];
      for (let i = 0; i < additionTargets.length; i += 1) {
        const target = additionTargets[i];
        if (target === undefined) continue;
        const stagedPath = join(stagingDir, `add-${i}`);
        await writeFile(stagedPath, target.bytes, { flag: 'wx' });
        staged.push({ absolutePath: target.absolutePath, stagedPath, bytes: target.bytes });
      }

      // Move existing files that will be deleted or overwritten out of the way.
      const backupSources = new Map<string, string>();
      for (const deletion of deletionTargets)
        backupSources.set(deletion.path, deletion.absolutePath);
      for (const addition of additionTargets) {
        const existing = await this.inspectTarget(addition.path.split('/'), 'write');
        if (existing.exists && !existing.isDirectory) {
          backupSources.set(addition.path, existing.absolutePath);
        }
      }

      let backupIndex = 0;
      for (const originalPath of backupSources.values()) {
        const backupPath = join(stagingDir, `backup-${backupIndex}`);
        backupIndex += 1;
        await rename(originalPath, backupPath);
        movedBackups.push({ backupPath, originalPath });
      }

      const ensureParentDirectories = async (absolutePath: string): Promise<void> => {
        const parent = dirname(absolutePath);
        const missing: string[] = [];
        let cursor = parent;
        for (;;) {
          if (cursor === this.root) break;
          try {
            const stat = await lstat(cursor);
            if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsupportedEntry();
            break;
          } catch (error) {
            if (!isErrno(error, 'ENOENT')) throw error;
            missing.push(cursor);
            const next = dirname(cursor);
            if (next === cursor) break;
            cursor = next;
          }
        }
        for (const dir of missing.reverse()) {
          await mkdir(dir);
          createdDirectories.push(dir);
        }
      };

      const backupByOriginal = new Map(
        movedBackups.map((item) => [item.originalPath, item.backupPath]),
      );
      for (const item of staged) {
        await ensureParentDirectories(item.absolutePath);
        await rename(item.stagedPath, item.absolutePath);
        const backup = backupByOriginal.get(item.absolutePath);
        placedAdditions.push(
          backup !== undefined
            ? { absolutePath: item.absolutePath, backup }
            : { absolutePath: item.absolutePath },
        );
      }

      // Success: remove staging directory (and any backups) after the new snapshot is visible.
      try {
        await rm(stagingDir, { recursive: true, force: true });
      } catch {
        // A leftover temporary directory is outside schema scopes; report success only if cleanup is harmless.
      }
      stagingCreated = false;
    } catch (error) {
      // Best-effort rollback of everything this update touched.
      for (const placed of [...placedAdditions].reverse()) {
        try {
          await unlink(placed.absolutePath);
        } catch {
          // Ignore rollback errors.
        }
        if (placed.backup !== undefined) {
          try {
            await rename(placed.backup, placed.absolutePath);
          } catch {
            // Ignore rollback errors.
          }
        }
      }
      for (const moved of [...movedBackups].reverse()) {
        try {
          await rename(moved.backupPath, moved.originalPath);
        } catch {
          // Ignore rollback errors (already restored for overwritten additions above).
        }
      }
      for (const dir of [...createdDirectories].reverse()) {
        try {
          await rm(dir, { recursive: false });
        } catch {
          // Ignore rollback errors.
        }
      }
      if (stagingCreated) {
        try {
          await rm(stagingDir, { recursive: true, force: true });
        } catch {
          // Ignore rollback errors.
        }
      }
      if (error instanceof BridgeError) throw error;
      throw new BridgeError(
        500,
        'internal_error',
        'The development workspace update could not be completed.',
      );
    }

    let after: SnapshotData;
    try {
      after = await this.buildSnapshot();
    } catch {
      throw new BridgeError(
        503,
        'result_tree_unavailable',
        'Your changes were saved, but the updated tree could not be loaded. Reload the editor to continue.',
      );
    }
    return { snapshotId: after.rootSha, treeId: after.rootSha, entries: after.entries };
  }
}
