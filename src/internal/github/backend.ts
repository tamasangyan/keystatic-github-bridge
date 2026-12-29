import { BridgeError } from '../errors.js';
import { gitBlobSha } from '../git-object.js';
import { CONFLICT_MESSAGE } from '../messages.js';
import { normalizeTreeEntries, type TreeEntry } from '../tree.js';
import {
  assertProjectedTreeEntryLimit,
  validatePlanAgainstSnapshot,
  type UpdatePlan,
} from '../update.js';
import { createCredentialTokenResolver } from '../backend.js';
import { GitHubTransport } from './transport.js';
import type { RepositoryBackend, RepositorySnapshot } from '../backend.js';
import type { NormalizedConfig } from '../config.js';

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const MAX_CACHED_TREES = 8;
const MAX_RECONCILIATION_COMMITS = 16;

function revisionConflict(): BridgeError {
  return new BridgeError(409, 'revision_conflict', CONFLICT_MESSAGE);
}

function resultTreeUnavailable(): BridgeError {
  return new BridgeError(
    503,
    'result_tree_unavailable',
    'Your changes were saved, but the updated tree could not be loaded. Reload the editor to continue.',
  );
}

function outcomeUnknown(): BridgeError {
  return new BridgeError(
    503,
    'commit_outcome_unknown',
    'The save outcome could not be confirmed, so the save was NOT confirmed. Copy your changes if needed, reload the editor to check whether they are present, and only reapply them if they are missing.',
    { retryable: true },
  );
}

function commitNotApplied(): BridgeError {
  return new BridgeError(
    503,
    'commit_not_applied',
    'The save was not applied and can be retried.',
    { retryable: true },
  );
}

function hasRequestMarker(messageBody: string, requestId: string): boolean {
  const expected = `Keystatic-Bridge-Request-Id: ${requestId}`;
  return messageBody
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => line === expected);
}

export class GitHubBackend implements RepositoryBackend {
  readonly kind = 'github' as const;
  private readonly transport: GitHubTransport;
  private readonly limits: NormalizedConfig['limits'];
  private readonly trees = new Map<string, TreeEntry[]>();

  constructor(config: NormalizedConfig) {
    if (config.github === undefined || config.credentials === undefined) {
      throw new BridgeError(
        500,
        'auth_unavailable',
        'The server could not obtain credentials to access GitHub.',
      );
    }
    this.limits = config.limits;
    this.transport = new GitHubTransport({
      repository: config.github.repository,
      fullName: config.github.fullName,
      branch: config.github.branch,
      apiBaseUrl: config.github.apiBaseUrl,
      fetchImpl: config.github.fetchImpl,
      limits: config.limits,
      getToken: createCredentialTokenResolver(config),
    });
  }

  private async getTree(treeOid: string, signal?: AbortSignal): Promise<TreeEntry[]> {
    const cached = this.trees.get(treeOid);
    if (cached !== undefined) return cached;
    const raw = await this.transport.getTree(treeOid, signal);
    const normalized = normalizeTreeEntries(raw, this.limits);
    this.trees.set(treeOid, normalized);
    if (this.trees.size > MAX_CACHED_TREES) {
      const oldest = this.trees.keys().next().value;
      if (oldest !== undefined) this.trees.delete(oldest);
    }
    return normalized;
  }

  async getCurrentSnapshot(
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<RepositorySnapshot> {
    const head = await this.transport.resolveBranchHead(options.signal);
    const entries = await this.getTree(head.treeOid, options.signal);
    return { snapshotId: head.commitOid, treeId: head.treeOid, entries };
  }

  async getSnapshotById(
    snapshotId: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<RepositorySnapshot> {
    if (!SHA_PATTERN.test(snapshotId)) {
      throw new BridgeError(400, 'invalid_revision', 'The snapshot revision is invalid.');
    }
    const treeOid = await this.transport.resolveCommitTree(snapshotId, options.signal);
    const entries = await this.getTree(treeOid, options.signal);
    return { snapshotId, treeId: treeOid, entries };
  }

  async readBlob(
    snapshot: RepositorySnapshot,
    path: string,
    sha: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Uint8Array> {
    const match = snapshot.entries.find((entry) => entry.path === path);
    if (match === undefined || match.type !== 'blob' || match.sha !== sha) {
      throw new BridgeError(
        404,
        'blob_not_found',
        'The requested blob was not found in this snapshot.',
      );
    }
    const bytes = await this.transport.getBlob(sha, this.limits.maxBlobBytes, options.signal);
    const actualSha = await gitBlobSha(bytes);
    if (actualSha !== sha) {
      throw new BridgeError(502, 'invalid_github_response', 'GitHub returned an invalid blob.');
    }
    return bytes;
  }

  async commitUpdate(input: {
    readonly baseSnapshotId: string;
    readonly requestId: string;
    readonly plan: UpdatePlan;
    readonly signal?: AbortSignal;
  }): Promise<RepositorySnapshot> {
    const head = await this.transport.resolveBranchHead(input.signal);
    if (head.commitOid !== input.baseSnapshotId) throw revisionConflict();

    const baseEntries = await this.getTree(head.treeOid, input.signal);
    validatePlanAgainstSnapshot(input.plan, baseEntries);
    assertProjectedTreeEntryLimit(input.plan, baseEntries, this.limits.maxTreeEntries);

    const outcome = await this.transport.createCommit(
      {
        baseCommitOid: head.commitOid,
        requestId: input.requestId,
        additions: input.plan.additions,
        deletions: input.plan.deletions,
      },
      input.signal,
    );

    if (outcome.status === 'rejected') throw outcome.error;

    if (outcome.status === 'committed') {
      let entries: TreeEntry[];
      try {
        entries = await this.getTree(outcome.treeOid, input.signal);
      } catch {
        throw resultTreeUnavailable();
      }
      return { snapshotId: outcome.commitOid, treeId: outcome.treeOid, entries };
    }

    // Ambiguous mutation: reconcile branch state before returning anything.
    // Walk a bounded ancestry from the current head so a later unrelated push
    // cannot hide a commit that already landed with our marker and parent.
    let state;
    try {
      state = await this.transport.getBranchState(input.signal);
    } catch {
      throw outcomeUnknown();
    }

    if (state.headOid === head.commitOid) throw commitNotApplied();

    let current = state;
    let examined = 0;
    for (;;) {
      examined += 1;
      if (current.parentOid === head.commitOid) {
        if (hasRequestMarker(current.messageBody, input.requestId)) {
          let entries: TreeEntry[];
          try {
            entries = await this.getTree(current.treeOid, input.signal);
          } catch {
            throw resultTreeUnavailable();
          }
          return { snapshotId: current.headOid, treeId: current.treeOid, entries };
        }
        // The branch moved with a commit on top of the original base that does
        // not carry this request's marker: our mutation definitely did not land.
        throw revisionConflict();
      }

      if (current.parentOid === null || examined >= MAX_RECONCILIATION_COMMITS) {
        // History does not reach the original base within the bound, so the
        // outcome cannot be proven either way. Never guess or retry.
        throw outcomeUnknown();
      }

      try {
        current = await this.transport.getCommitState(current.parentOid, input.signal);
      } catch {
        throw outcomeUnknown();
      }
    }
  }
}
