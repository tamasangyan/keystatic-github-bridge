import { randomId } from './crypto.js';
import { BridgeError } from './errors.js';
import { binaryResponse, jsonResponse } from './http.js';
import { INVALID_REVISION_MESSAGE, REVISION_REQUIRED_MESSAGE } from './messages.js';
import { decodeBlobPath } from './paths.js';
import { REVISION_HEADER, type RevisionPayload } from './revision.js';
import { readRequestBody } from './security.js';
import { filterPermittedTreeEntries, toProtocolEntries } from './tree.js';
import { parseUpdatePayload } from './update.js';
import type { RepositoryBackend, RepositorySnapshot } from './backend.js';
import type { NormalizedConfig } from './config.js';

const SHA_PATTERN = /^[0-9a-f]{40}$/;

export class BridgeProtocol {
  private readonly config: NormalizedConfig;
  private readonly backend: RepositoryBackend;

  constructor(config: NormalizedConfig, backend: RepositoryBackend) {
    this.config = config;
    this.backend = backend;
  }

  private revisionContext(): {
    backend: 'github' | 'filesystem';
    repository: string;
    branch: string;
  } {
    if (this.config.backendKind === 'github' && this.config.github !== undefined) {
      return {
        backend: 'github',
        repository: this.config.github.fullName,
        branch: this.config.github.branch,
      };
    }
    return { backend: 'filesystem', repository: 'local-filesystem', branch: 'local' };
  }

  private async signRevision(snapshotId: string): Promise<string> {
    const payload: RevisionPayload = {
      v: 1,
      ...this.revisionContext(),
      snapshotId,
    };
    return this.config.revisionSigner.sign(payload);
  }

  private async verifyRevisionHeader(header: string): Promise<RevisionPayload> {
    const payload = await this.config.revisionSigner.verify(header, this.revisionContext());
    if (payload === null) {
      throw new BridgeError(400, 'invalid_revision', INVALID_REVISION_MESSAGE);
    }
    return payload;
  }

  async handleTree(request: Request): Promise<Response> {
    const snapshot = await this.backend.getCurrentSnapshot({ signal: request.signal });
    const entries = toProtocolEntries(
      filterPermittedTreeEntries(snapshot.entries, this.config.authorizer),
    );
    const revision = await this.signRevision(snapshot.snapshotId);
    return jsonResponse(200, entries, { [REVISION_HEADER]: revision });
  }

  async handleBlob(request: Request, blobSha: string, rawPath: string): Promise<Response> {
    if (!SHA_PATTERN.test(blobSha)) {
      throw new BridgeError(400, 'invalid_path', 'The blob identifier is invalid.');
    }
    const path = decodeBlobPath(rawPath, this.config.limits.maxPathBytes);
    if (!this.config.authorizer.isAllowed(path)) {
      throw new BridgeError(
        403,
        'path_not_allowed',
        'The requested path is outside the configured Keystatic content locations.',
      );
    }

    // Guarded reads always resolve against a signed snapshot; a blob read
    // without a revision must never fall back to the latest branch head.
    const revisionHeader = request.headers.get(REVISION_HEADER);
    if (revisionHeader === null || revisionHeader.length === 0) {
      throw new BridgeError(428, 'revision_required', REVISION_REQUIRED_MESSAGE);
    }
    const payload = await this.verifyRevisionHeader(revisionHeader);
    const snapshot: RepositorySnapshot = await this.backend.getSnapshotById(payload.snapshotId, {
      signal: request.signal,
    });

    const bytes = await this.backend.readBlob(snapshot, path, blobSha, { signal: request.signal });
    const revision = await this.signRevision(snapshot.snapshotId);
    return binaryResponse(bytes, { [REVISION_HEADER]: revision });
  }

  async handleUpdate(request: Request): Promise<Response> {
    const contentType = request.headers.get('content-type');
    const mediaType = contentType?.split(';')[0]?.trim().toLowerCase();
    if (mediaType !== 'application/json') {
      throw new BridgeError(
        415,
        'unsupported_media_type',
        'Updates must use Content-Type: application/json.',
      );
    }

    const revisionHeader = request.headers.get(REVISION_HEADER);
    if (revisionHeader === null || revisionHeader.length === 0) {
      throw new BridgeError(428, 'revision_required', REVISION_REQUIRED_MESSAGE);
    }
    const payload = await this.verifyRevisionHeader(revisionHeader);

    const bodyText = await readRequestBody(request, this.config.limits.maxBodyBytes);
    const plan = parseUpdatePayload(bodyText, this.config.authorizer, this.config.limits);

    const requestId = randomId();
    const result = await this.backend.commitUpdate({
      baseSnapshotId: payload.snapshotId,
      requestId,
      plan,
      signal: request.signal,
    });
    const entries = toProtocolEntries(
      filterPermittedTreeEntries(result.entries, this.config.authorizer),
    );
    const revision = await this.signRevision(result.snapshotId);
    return jsonResponse(200, entries, { [REVISION_HEADER]: revision });
  }
}
