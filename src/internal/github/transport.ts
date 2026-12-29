import { decodeGitHubBlobBase64, encodeBase64 } from '../base64.js';
import { concatBytes } from '../git-object.js';
import { BridgeError } from '../errors.js';
import { CONFLICT_MESSAGE } from '../messages.js';
import type { BridgeLimits, FetchLike, RepositoryCoordinates } from '../../types.js';

type GitHubOperation = 'read' | 'write';

export interface GitHubTransportOptions {
  readonly repository: RepositoryCoordinates;
  readonly fullName: string;
  readonly branch: string;
  readonly apiBaseUrl: string;
  readonly fetchImpl: FetchLike;
  readonly limits: BridgeLimits;
  readonly getToken: (operation: GitHubOperation) => Promise<string>;
}

export interface ResolvedBranchHead {
  readonly commitOid: string;
  readonly treeOid: string;
}

export interface BranchCommitState {
  readonly headOid: string;
  readonly treeOid: string;
  readonly messageBody: string;
  readonly parentOid: string | null;
}

export interface CommitInput {
  readonly baseCommitOid: string;
  readonly requestId: string;
  readonly additions: readonly { readonly path: string; readonly bytes: Uint8Array }[];
  readonly deletions: readonly string[];
}

export type CommitOutcome =
  | { readonly status: 'committed'; readonly commitOid: string; readonly treeOid: string }
  | { readonly status: 'rejected'; readonly error: BridgeError }
  | { readonly status: 'ambiguous' };

type TransportFailureKind = 'timeout' | 'network' | 'aborted' | 'response_too_large';

class GitHubRequestFailure extends Error {
  readonly kind: TransportFailureKind;

  constructor(kind: TransportFailureKind) {
    super(kind);
    this.kind = kind;
  }
}

const SHA_PATTERN = /^[0-9a-f]{40}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidResponse(message = 'GitHub returned an invalid response.'): BridgeError {
  return new BridgeError(502, 'invalid_github_response', message);
}

function resourceNotFound(): BridgeError {
  return new BridgeError(
    502,
    'github_resource_not_found',
    'The configured GitHub repository or branch is not available.',
  );
}

function rateLimitError(response: RawHttpResponse): BridgeError {
  const retryAfter = response.headers.get('retry-after');
  const headers: Record<string, string> = {};
  if (retryAfter !== null && /^\d{1,6}$/.test(retryAfter)) headers['Retry-After'] = retryAfter;
  return new BridgeError(
    503,
    'github_rate_limited',
    'GitHub rate limit exceeded; try again later.',
    {
      retryable: true,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    },
  );
}

function isRateLimited(response: RawHttpResponse): boolean {
  return (
    response.status === 429 ||
    response.headers.get('x-ratelimit-remaining') === '0' ||
    response.headers.get('retry-after') !== null
  );
}

function mapGraphQLErrors(errors: unknown): BridgeError {
  if (!Array.isArray(errors) || errors.length === 0) return invalidResponse();
  const first = errors[0];
  if (!isPlainObject(first)) return invalidResponse('GitHub returned a GraphQL error.');
  const typeRaw = first.type;
  const extensions = first.extensions;
  const extensionType = isPlainObject(extensions) ? extensions.type : undefined;
  const type =
    typeof typeRaw === 'string' ? typeRaw : typeof extensionType === 'string' ? extensionType : '';
  const message = typeof first.message === 'string' ? first.message : '';

  if (type === 'STALE_DATA' || /expected branch to point/i.test(message)) {
    return new BridgeError(409, 'revision_conflict', CONFLICT_MESSAGE);
  }
  if (
    type === 'BRANCH_PROTECTION_RULE_VIOLATION' ||
    /repository rule violations|protected branch/i.test(message)
  ) {
    return new BridgeError(
      403,
      'branch_protected',
      'The target branch is protected and does not allow direct commits.',
    );
  }
  if (
    type === 'FORBIDDEN' ||
    type === 'INSUFFICIENT_SCOPES' ||
    /resource not accessible|permission|not authorized/i.test(message)
  ) {
    return new BridgeError(
      403,
      'github_permission_denied',
      'The configured GitHub credentials do not have permission to access or update this repository.',
    );
  }
  if (
    type === 'NOT_FOUND' ||
    /could not resolve to a (?:repository|node)|not found/i.test(message)
  ) {
    return resourceNotFound();
  }
  if (type === 'RATE_LIMITED' || /rate limit/i.test(message)) {
    return new BridgeError(
      503,
      'github_rate_limited',
      'GitHub rate limit exceeded; try again later.',
      {
        retryable: true,
      },
    );
  }
  return new BridgeError(502, 'github_request_rejected', 'GitHub rejected the request.');
}

/**
 * Only positively recognized GraphQL errors prove that a mutation was
 * rejected before landing. INTERNAL/unknown errors are ambiguous because the
 * commit may already have been applied and must be reconciled against the branch.
 */
function isDeterminateCommitRejection(error: BridgeError): boolean {
  return (
    error.code === 'revision_conflict' ||
    error.code === 'branch_protected' ||
    error.code === 'github_permission_denied' ||
    error.code === 'github_resource_not_found' ||
    error.code === 'github_rate_limited'
  );
}

interface RawHttpResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

async function readResponseText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength)) {
    if (Number(contentLength) > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel errors; the size limit is already violated.
      }
      throw new GitHubRequestFailure('response_too_large');
    }
  }

  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) {
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel errors; the size limit is already violated.
          }
          throw new GitHubRequestFailure('response_too_large');
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = concatBytes(chunks);
  return new TextDecoder('utf-8').decode(bytes);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw invalidResponse();
  }
}

function graphQlErrors(body: Record<string, unknown>): unknown[] | null {
  const errors = body.errors;
  if (errors === undefined) return null;
  if (!Array.isArray(errors)) throw invalidResponse();
  return errors.length > 0 ? errors : null;
}

export class GitHubTransport {
  private readonly options: GitHubTransportOptions;

  constructor(options: GitHubTransportOptions) {
    this.options = options;
  }

  private async request(
    operation: GitHubOperation,
    method: 'GET' | 'POST',
    url: string,
    options: {
      readonly headers?: Record<string, string>;
      readonly body?: string;
      readonly maxResponseBytes: number;
      readonly signal?: AbortSignal;
      readonly onTooLarge?: BridgeError;
    },
  ): Promise<RawHttpResponse> {
    let token: string;
    try {
      token = await this.options.getToken(operation);
    } catch {
      throw new BridgeError(
        500,
        'auth_unavailable',
        'The server could not obtain credentials to access GitHub.',
      );
    }
    if (typeof token !== 'string' || token.length === 0) {
      throw new BridgeError(
        500,
        'auth_unavailable',
        'The server could not obtain credentials to access GitHub.',
      );
    }

    const controller = new AbortController();
    let timedOut = false;
    let abortedExternally = false;
    const outerSignal = options.signal;
    const onOuterAbort = (): void => {
      abortedExternally = true;
      controller.abort();
    };
    if (outerSignal !== undefined) {
      if (outerSignal.aborted) {
        throw new BridgeError(408, 'request_cancelled', 'The request was cancelled.');
      }
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.options.limits.requestTimeoutMs);

    try {
      const response = await this.options.fetchImpl(url, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'keystatic-github-bridge',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(options.headers ?? {}),
        },
        ...(options.body !== undefined ? { body: options.body } : {}),
        signal: controller.signal,
      });
      const text = await readResponseText(response, options.maxResponseBytes);
      return { status: response.status, headers: response.headers, text };
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      if (error instanceof GitHubRequestFailure) {
        if (error.kind === 'response_too_large' && options.onTooLarge !== undefined) {
          throw options.onTooLarge;
        }
        throw error;
      }
      if (timedOut) throw new GitHubRequestFailure('timeout');
      if (abortedExternally) throw new GitHubRequestFailure('aborted');
      throw new GitHubRequestFailure('network');
    } finally {
      clearTimeout(timer);
      if (outerSignal !== undefined) outerSignal.removeEventListener('abort', onOuterAbort);
    }
  }

  private async requestRead(
    method: 'GET' | 'POST',
    url: string,
    options: {
      readonly headers?: Record<string, string>;
      readonly body?: string;
      readonly maxResponseBytes?: number;
      readonly signal?: AbortSignal;
      readonly onTooLarge?: BridgeError;
    } = {},
  ): Promise<RawHttpResponse> {
    try {
      return await this.request('read', method, url, {
        ...(options.headers !== undefined ? { headers: options.headers } : {}),
        ...(options.body !== undefined ? { body: options.body } : {}),
        maxResponseBytes: options.maxResponseBytes ?? this.options.limits.maxApiResponseBytes,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.onTooLarge !== undefined ? { onTooLarge: options.onTooLarge } : {}),
      });
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      throw this.mapReadFailure(error);
    }
  }

  private mapReadFailure(error: unknown): BridgeError {
    if (error instanceof GitHubRequestFailure) {
      switch (error.kind) {
        case 'timeout':
          return new BridgeError(504, 'github_timeout', 'GitHub did not respond in time.', {
            retryable: true,
          });
        case 'network':
          return new BridgeError(503, 'github_unavailable', 'GitHub is currently unavailable.', {
            retryable: true,
          });
        case 'aborted':
          return new BridgeError(408, 'request_cancelled', 'The request was cancelled.');
        case 'response_too_large':
          return new BridgeError(
            502,
            'invalid_github_response',
            'GitHub returned an oversized response.',
          );
      }
    }
    return new BridgeError(503, 'github_unavailable', 'GitHub is currently unavailable.', {
      retryable: true,
    });
  }

  private mapReadHttpError(response: RawHttpResponse): BridgeError {
    if (response.status === 401) {
      return new BridgeError(
        502,
        'github_auth_failed',
        'The server could not authenticate with GitHub.',
      );
    }
    if (response.status === 403) {
      if (isRateLimited(response)) return rateLimitError(response);
      return new BridgeError(
        403,
        'github_permission_denied',
        'The configured GitHub credentials do not have permission to access this repository.',
      );
    }
    if (response.status === 404) return resourceNotFound();
    if (response.status === 429) return rateLimitError(response);
    if (response.status >= 500) {
      return new BridgeError(503, 'github_unavailable', 'GitHub is currently unavailable.', {
        retryable: true,
      });
    }
    return new BridgeError(502, 'github_request_rejected', 'GitHub rejected the request.');
  }

  private graphqlBody(query: string, variables: Record<string, unknown>): string {
    return JSON.stringify({ query, variables });
  }

  async resolveBranchHead(signal?: AbortSignal): Promise<ResolvedBranchHead> {
    const query = `query KeystaticBridgeBranchHead($owner: String!, $name: String!, $qualifiedName: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $qualifiedName) {
      target {
        oid
        ... on Commit { tree { oid } }
      }
    }
  }
}`;
    const response = await this.requestRead('POST', `${this.options.apiBaseUrl}/graphql`, {
      headers: { 'Content-Type': 'application/json' },
      body: this.graphqlBody(query, {
        owner: this.options.repository.owner,
        name: this.options.repository.name,
        qualifiedName: `refs/heads/${this.options.branch}`,
      }),
      ...(signal !== undefined ? { signal } : {}),
    });
    if (response.status < 200 || response.status >= 300) throw this.mapReadHttpError(response);
    const body = parseJson(response.text);
    if (!isPlainObject(body)) throw invalidResponse();
    const errors = graphQlErrors(body);
    if (errors !== null) throw mapGraphQLErrors(errors);
    const data = body.data;
    if (!isPlainObject(data)) throw invalidResponse();
    const repository = data.repository;
    if (repository === null) throw resourceNotFound();
    if (!isPlainObject(repository)) throw invalidResponse();
    const ref = repository.ref;
    if (ref === null) throw resourceNotFound();
    if (!isPlainObject(ref)) throw invalidResponse();
    const target = ref.target;
    if (!isPlainObject(target)) throw invalidResponse();
    const commitOid = target.oid;
    const tree = target.tree;
    if (!isPlainObject(tree)) throw invalidResponse();
    const treeOid = tree.oid;
    if (
      typeof commitOid !== 'string' ||
      !SHA_PATTERN.test(commitOid) ||
      typeof treeOid !== 'string' ||
      !SHA_PATTERN.test(treeOid)
    ) {
      throw invalidResponse();
    }
    return { commitOid, treeOid };
  }

  async resolveCommitTree(commitOid: string, signal?: AbortSignal): Promise<string> {
    const query = `query KeystaticBridgeCommitTree($owner: String!, $name: String!, $oid: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      oid
      ... on Commit { tree { oid } }
    }
  }
}`;
    const response = await this.requestRead('POST', `${this.options.apiBaseUrl}/graphql`, {
      headers: { 'Content-Type': 'application/json' },
      body: this.graphqlBody(query, {
        owner: this.options.repository.owner,
        name: this.options.repository.name,
        oid: commitOid,
      }),
      ...(signal !== undefined ? { signal } : {}),
    });
    if (response.status < 200 || response.status >= 300) throw this.mapReadHttpError(response);
    const body = parseJson(response.text);
    if (!isPlainObject(body)) throw invalidResponse();
    const errors = graphQlErrors(body);
    if (errors !== null) throw mapGraphQLErrors(errors);
    const data = body.data;
    if (!isPlainObject(data)) throw invalidResponse();
    const repository = data.repository;
    if (repository === null) throw resourceNotFound();
    if (!isPlainObject(repository)) throw invalidResponse();
    const object = repository.object;
    if (object === null || object === undefined) {
      throw new BridgeError(
        404,
        'snapshot_not_found',
        'The requested snapshot is no longer available.',
      );
    }
    if (!isPlainObject(object)) throw invalidResponse();
    const tree = object.tree;
    if (!isPlainObject(tree)) throw invalidResponse();
    const treeOid = tree.oid;
    if (object.oid !== commitOid || typeof treeOid !== 'string' || !SHA_PATTERN.test(treeOid)) {
      throw invalidResponse();
    }
    return treeOid;
  }

  async getTree(treeOid: string, signal?: AbortSignal): Promise<unknown[]> {
    const owner = encodeURIComponent(this.options.repository.owner);
    const name = encodeURIComponent(this.options.repository.name);
    const url = `${this.options.apiBaseUrl}/repos/${owner}/${name}/git/trees/${treeOid}?recursive=1`;
    const response = await this.requestRead('GET', url, {
      ...(signal !== undefined ? { signal } : {}),
      onTooLarge: new BridgeError(
        500,
        'repository_tree_too_large',
        'The repository tree exceeds the configured response limit and cannot be authorized safely.',
      ),
    });
    if (response.status < 200 || response.status >= 300) throw this.mapReadHttpError(response);
    const body = parseJson(response.text);
    if (!isPlainObject(body)) throw invalidResponse();
    if (body.sha !== treeOid) throw invalidResponse();
    if (body.truncated === true) {
      throw new BridgeError(
        500,
        'repository_tree_too_large',
        'GitHub truncated the repository tree, so it cannot be authorized safely.',
      );
    }
    if (body.truncated !== undefined && body.truncated !== false) throw invalidResponse();
    if (!Array.isArray(body.tree)) throw invalidResponse();
    return body.tree;
  }

  async getBlob(blobSha: string, maxBlobBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (!SHA_PATTERN.test(blobSha)) {
      throw new BridgeError(400, 'invalid_path', 'The blob identifier is invalid.');
    }
    const owner = encodeURIComponent(this.options.repository.owner);
    const name = encodeURIComponent(this.options.repository.name);
    const url = `${this.options.apiBaseUrl}/repos/${owner}/${name}/git/blobs/${blobSha}`;
    const encodedLength = Math.ceil(maxBlobBytes / 3) * 4;
    // GitHub wraps base64 content at 60 characters with LF, and JSON escapes
    // each newline as two bytes ("\\n"). Size the wire limit for that wrapping
    // plus a small JSON envelope (sha, node_id, url, size, encoding).
    const wrappedLength = encodedLength + Math.ceil(encodedLength / 60) * 2;
    const encodedLimit = wrappedLength + 8192;
    const maxResponseBytes = Math.min(this.options.limits.maxApiResponseBytes, encodedLimit);
    const response = await this.requestRead('GET', url, {
      maxResponseBytes,
      ...(signal !== undefined ? { signal } : {}),
      onTooLarge: new BridgeError(
        413,
        'blob_too_large',
        'The requested blob exceeds the configured size limit.',
      ),
    });
    if (response.status < 200 || response.status >= 300) {
      if (response.status === 404) {
        throw new BridgeError(404, 'blob_not_found', 'The requested blob was not found.');
      }
      throw this.mapReadHttpError(response);
    }
    const body = parseJson(response.text);
    if (!isPlainObject(body)) throw invalidResponse();
    if (body.sha !== blobSha || body.encoding !== 'base64' || typeof body.content !== 'string') {
      throw invalidResponse();
    }
    let bytes: Uint8Array;
    try {
      bytes = decodeGitHubBlobBase64(body.content);
    } catch {
      throw invalidResponse();
    }
    if (bytes.byteLength > maxBlobBytes) {
      throw new BridgeError(
        413,
        'blob_too_large',
        'The requested blob exceeds the configured size limit.',
      );
    }
    if (body.size !== undefined) {
      if (
        typeof body.size !== 'number' ||
        !Number.isSafeInteger(body.size) ||
        body.size !== bytes.byteLength
      ) {
        throw invalidResponse();
      }
    }
    return bytes;
  }

  private parseCommitStateNode(value: unknown): BranchCommitState {
    if (!isPlainObject(value)) throw invalidResponse();
    const headOid = value.oid;
    const tree = value.tree;
    if (!isPlainObject(tree)) throw invalidResponse();
    const treeOid = tree.oid;
    if (
      typeof headOid !== 'string' ||
      !SHA_PATTERN.test(headOid) ||
      typeof treeOid !== 'string' ||
      !SHA_PATTERN.test(treeOid)
    ) {
      throw invalidResponse();
    }
    const messageBody = typeof value.messageBody === 'string' ? value.messageBody : '';
    let parentOid: string | null = null;
    const parents = value.parents;
    if (isPlainObject(parents) && Array.isArray(parents.nodes) && parents.nodes.length > 0) {
      const firstParent = parents.nodes[0];
      if (
        isPlainObject(firstParent) &&
        typeof firstParent.oid === 'string' &&
        SHA_PATTERN.test(firstParent.oid)
      ) {
        parentOid = firstParent.oid;
      }
    }
    return { headOid, treeOid, messageBody, parentOid };
  }

  async getCommitState(commitOid: string, signal?: AbortSignal): Promise<BranchCommitState> {
    if (!SHA_PATTERN.test(commitOid)) throw invalidResponse();
    const query = `query KeystaticBridgeCommitState($owner: String!, $name: String!, $oid: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      oid
      ... on Commit {
        oid
        messageBody
        tree { oid }
        parents(first: 1) { nodes { oid } }
      }
    }
  }
}`;
    const response = await this.requestRead('POST', `${this.options.apiBaseUrl}/graphql`, {
      headers: { 'Content-Type': 'application/json' },
      body: this.graphqlBody(query, {
        owner: this.options.repository.owner,
        name: this.options.repository.name,
        oid: commitOid,
      }),
      ...(signal !== undefined ? { signal } : {}),
    });
    if (response.status < 200 || response.status >= 300) throw this.mapReadHttpError(response);
    const body = parseJson(response.text);
    if (!isPlainObject(body)) throw invalidResponse();
    const errors = graphQlErrors(body);
    if (errors !== null) throw mapGraphQLErrors(errors);
    const data = body.data;
    if (!isPlainObject(data)) throw invalidResponse();
    const repository = data.repository;
    if (repository === null) throw resourceNotFound();
    if (!isPlainObject(repository)) throw invalidResponse();
    const object = repository.object;
    if (object === null || object === undefined) {
      throw new BridgeError(
        404,
        'snapshot_not_found',
        'The requested snapshot is no longer available.',
      );
    }
    const state = this.parseCommitStateNode(object);
    if (state.headOid !== commitOid) throw invalidResponse();
    return state;
  }

  async getBranchState(signal?: AbortSignal): Promise<BranchCommitState> {
    const query = `query KeystaticBridgeBranchState($owner: String!, $name: String!, $qualifiedName: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $qualifiedName) {
      target {
        oid
        ... on Commit {
          oid
          messageBody
          tree { oid }
          parents(first: 1) { nodes { oid } }
        }
      }
    }
  }
}`;
    const response = await this.requestRead('POST', `${this.options.apiBaseUrl}/graphql`, {
      headers: { 'Content-Type': 'application/json' },
      body: this.graphqlBody(query, {
        owner: this.options.repository.owner,
        name: this.options.repository.name,
        qualifiedName: `refs/heads/${this.options.branch}`,
      }),
      ...(signal !== undefined ? { signal } : {}),
    });
    if (response.status < 200 || response.status >= 300) throw this.mapReadHttpError(response);
    const body = parseJson(response.text);
    if (!isPlainObject(body)) throw invalidResponse();
    const errors = graphQlErrors(body);
    if (errors !== null) throw mapGraphQLErrors(errors);
    const data = body.data;
    if (!isPlainObject(data)) throw invalidResponse();
    const repository = data.repository;
    if (repository === null) throw resourceNotFound();
    if (!isPlainObject(repository)) throw invalidResponse();
    const ref = repository.ref;
    if (ref === null) throw resourceNotFound();
    if (!isPlainObject(ref)) throw invalidResponse();
    const target = ref.target;
    if (!isPlainObject(target)) throw invalidResponse();
    return this.parseCommitStateNode(target);
  }

  async createCommit(input: CommitInput, signal?: AbortSignal): Promise<CommitOutcome> {
    const query = `mutation KeystaticBridgeCreateCommit($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit {
      oid
      tree { oid }
    }
    ref {
      target { oid }
    }
  }
}`;
    const variables = {
      input: {
        branch: {
          repositoryNameWithOwner: this.options.fullName,
          branchName: this.options.branch,
        },
        expectedHeadOid: input.baseCommitOid,
        message: {
          headline: 'Update content via keystatic-github-bridge',
          body: `Keystatic-Bridge-Request-Id: ${input.requestId}`,
        },
        fileChanges: {
          additions: input.additions.map((addition) => ({
            path: addition.path,
            contents: encodeBase64(addition.bytes),
          })),
          deletions: input.deletions.map((path) => ({ path })),
        },
      },
    };

    let response: RawHttpResponse;
    try {
      response = await this.request('write', 'POST', `${this.options.apiBaseUrl}/graphql`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
        maxResponseBytes: this.options.limits.maxApiResponseBytes,
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      // Network failures, timeouts and truncated/oversized responses leave the commit outcome unknown.
      if (error instanceof BridgeError && error.code === 'auth_unavailable') {
        return { status: 'rejected', error };
      }
      return { status: 'ambiguous' };
    }

    if (response.status < 200 || response.status >= 300) {
      if (response.status === 401) {
        return {
          status: 'rejected',
          error: new BridgeError(
            502,
            'github_auth_failed',
            'The server could not authenticate with GitHub.',
          ),
        };
      }
      if (response.status === 403) {
        if (isRateLimited(response)) return { status: 'rejected', error: rateLimitError(response) };
        return {
          status: 'rejected',
          error: new BridgeError(
            403,
            'github_permission_denied',
            'The configured GitHub credentials do not have permission to update this repository.',
          ),
        };
      }
      if (response.status === 404) return { status: 'rejected', error: resourceNotFound() };
      if (response.status === 429) return { status: 'rejected', error: rateLimitError(response) };
      if (response.status === 422 || response.status === 400) {
        return {
          status: 'rejected',
          error: new BridgeError(422, 'github_request_rejected', 'GitHub rejected the update.'),
        };
      }
      if (response.status >= 500) return { status: 'ambiguous' };
      return {
        status: 'rejected',
        error: new BridgeError(502, 'github_request_rejected', 'GitHub rejected the request.'),
      };
    }

    let body: unknown;
    try {
      body = JSON.parse(response.text);
    } catch {
      return { status: 'ambiguous' };
    }
    if (!isPlainObject(body)) return { status: 'ambiguous' };
    let errors: unknown[] | null;
    try {
      errors = graphQlErrors(body);
    } catch {
      return { status: 'ambiguous' };
    }
    if (errors !== null) {
      const mapped = mapGraphQLErrors(errors);
      if (isDeterminateCommitRejection(mapped)) {
        return { status: 'rejected', error: mapped };
      }
      // Ambiguous GraphQL failures (for example INTERNAL) may occur after
      // GitHub applied the mutation; reconcile instead of claiming rejection.
      return { status: 'ambiguous' };
    }
    const data = body.data;
    if (!isPlainObject(data)) return { status: 'ambiguous' };
    const payload = data.createCommitOnBranch;
    if (!isPlainObject(payload)) return { status: 'ambiguous' };
    const commit = payload.commit;
    if (!isPlainObject(commit)) return { status: 'ambiguous' };
    const tree = commit.tree;
    if (!isPlainObject(tree)) return { status: 'ambiguous' };
    const commitOid = commit.oid;
    const treeOid = tree.oid;
    if (
      typeof commitOid !== 'string' ||
      !SHA_PATTERN.test(commitOid) ||
      typeof treeOid !== 'string' ||
      !SHA_PATTERN.test(treeOid)
    ) {
      return { status: 'ambiguous' };
    }
    return { status: 'committed', commitOid, treeOid };
  }
}
