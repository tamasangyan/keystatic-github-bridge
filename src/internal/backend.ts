import { BridgeError } from './errors.js';
import type { NormalizedConfig } from './config.js';
import type { BackendKind } from './revision.js';
import type { TreeEntry } from './tree.js';
import type { UpdatePlan } from './update.js';

export interface RepositorySnapshot {
  readonly snapshotId: string;
  readonly treeId: string;
  readonly entries: readonly TreeEntry[];
}

export interface ReadBlobOptions {
  readonly signal?: AbortSignal;
}

export interface CommitUpdateInput {
  readonly baseSnapshotId: string;
  readonly requestId: string;
  readonly plan: UpdatePlan;
  readonly signal?: AbortSignal;
}

export interface RepositoryBackend {
  readonly kind: BackendKind;
  getCurrentSnapshot(options?: ReadBlobOptions): Promise<RepositorySnapshot>;
  getSnapshotById(snapshotId: string, options?: ReadBlobOptions): Promise<RepositorySnapshot>;
  readBlob(
    snapshot: RepositorySnapshot,
    path: string,
    sha: string,
    options?: ReadBlobOptions,
  ): Promise<Uint8Array>;
  commitUpdate(input: CommitUpdateInput): Promise<RepositorySnapshot>;
}

export type TokenResolver = (operation: 'read' | 'write') => Promise<string>;

export function createCredentialTokenResolver(config: NormalizedConfig): TokenResolver {
  const credentials = config.credentials;
  if (credentials === undefined || config.github === undefined) {
    throw new BridgeError(
      500,
      'auth_unavailable',
      'The server could not obtain credentials to access GitHub.',
    );
  }
  const contextBase = {
    repository: { ...config.github.repository },
    branch: config.github.branch,
  };
  return async (operation) => {
    try {
      const credential = await credentials.getCredential({ ...contextBase, operation });
      const token =
        typeof credential === 'object' && credential !== null && 'token' in credential
          ? credential.token
          : undefined;
      if (typeof token !== 'string' || token.length === 0) {
        throw new Error('empty credential');
      }
      return token;
    } catch {
      throw new BridgeError(
        500,
        'auth_unavailable',
        'The server could not obtain credentials to access GitHub.',
      );
    }
  };
}
