import { createHash } from 'node:crypto';
import { decodeBase64, encodeBase64 } from '../../src/internal/base64.js';

export interface RawTreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

export type FailureSpec =
  | { kind: 'timeout'; afterCommit?: boolean }
  | { kind: 'network'; afterCommit?: boolean }
  | {
      kind: 'http';
      status: number;
      body?: string;
      headers?: Record<string, string>;
      afterCommit?: boolean;
    }
  | { kind: 'graphql'; errors: Record<string, unknown>[]; afterCommit?: boolean }
  | { kind: 'malformed-json'; afterCommit?: boolean }
  | {
      kind: 'custom';
      run: (signal: AbortSignal | null | undefined) => Promise<Response> | Response;
      afterCommit?: boolean;
    }
  | { kind: 'malformed-shape'; body?: string; afterCommit?: boolean };

export interface CreateCommitInput {
  branch: { repositoryNameWithOwner: string; branchName: string };
  expectedHeadOid: string;
  message: { headline: string; body?: string };
  fileChanges: {
    additions?: { path: string; contents: string }[];
    deletions?: { path: string }[];
  };
}

interface StoredCommit {
  oid: string;
  treeOid: string;
  parentOid: string | null;
  messageHeadline: string;
  messageBody: string;
  files: Map<string, Uint8Array>;
}

export interface FetchCall {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
}

function gitBlobSha(bytes: Uint8Array): string {
  const header = Buffer.from(`blob ${bytes.byteLength}\0`, 'utf8');
  return createHash('sha1').update(header).update(bytes).digest('hex');
}

function gitTreeSha(children: { name: string; mode: string; sha: string }[]): string {
  const sorted = [...children].sort((a, b) => {
    const aName = a.mode === '040000' ? `${a.name}/` : a.name;
    const bName = b.mode === '040000' ? `${b.name}/` : b.name;
    return aName < bName ? -1 : aName > bName ? 1 : 0;
  });
  const parts: Buffer[] = [];
  for (const child of sorted) {
    const mode = child.mode.replace(/^0/, '');
    parts.push(Buffer.from(`${mode} ${child.name}\0`, 'utf8'));
    parts.push(Buffer.from(child.sha, 'hex'));
  }
  const body = Buffer.concat(parts);
  return createHash('sha1')
    .update(Buffer.from(`tree ${body.length}\0`, 'utf8'))
    .update(body)
    .digest('hex');
}

function buildTree(files: Map<string, Uint8Array>): { entries: RawTreeEntry[]; rootSha: string } {
  interface DirNode {
    dirs: Map<string, DirNode>;
    files: Map<string, string>;
  }
  const root: DirNode = { dirs: new Map(), files: new Map() };
  for (const [path, bytes] of files) {
    const segments = path.split('/');
    let node = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const segment = segments[i];
      if (segment === undefined) continue;
      let child = node.dirs.get(segment);
      if (child === undefined) {
        child = { dirs: new Map(), files: new Map() };
        node.dirs.set(segment, child);
      }
      node = child;
    }
    const name = segments[segments.length - 1];
    if (name === undefined) continue;
    node.files.set(name, gitBlobSha(bytes));
  }

  const entries: RawTreeEntry[] = [];
  const compute = (node: DirNode, prefix: readonly string[]): string => {
    const children: { name: string; mode: string; sha: string }[] = [];
    for (const [name, sha] of node.files) {
      children.push({ name, mode: '100644', sha });
      entries.push({ path: [...prefix, name].join('/'), mode: '100644', type: 'blob', sha });
    }
    for (const [name, child] of node.dirs) {
      const childPrefix = [...prefix, name];
      const sha = compute(child, childPrefix);
      children.push({ name, mode: '040000', sha });
      entries.push({ path: childPrefix.join('/'), mode: '040000', type: 'tree', sha });
    }
    return gitTreeSha(children);
  };
  const rootSha = compute(root, []);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, rootSha };
}

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function simulateFailure(
  spec: FailureSpec,
  signal: AbortSignal | null | undefined,
): Promise<Response> | Response {
  switch (spec.kind) {
    case 'timeout':
      return new Promise<Response>((_resolve, reject) => {
        const abort = (): void => {
          reject(new DOMException('The operation timed out.', 'TimeoutError'));
        };
        if (signal?.aborted) {
          abort();
          return;
        }
        signal?.addEventListener('abort', abort, { once: true });
      });
    case 'network':
      return Promise.reject(new TypeError('fetch failed'));
    case 'http':
      return jsonResponse(spec.status, spec.body ?? { message: 'upstream error' }, spec.headers);
    case 'graphql':
      return jsonResponse(200, { data: null, errors: spec.errors });
    case 'malformed-json':
      return jsonResponse(200, '{"data":');
    case 'malformed-shape':
      return jsonResponse(200, spec.body ?? '{}');
    case 'custom':
      return spec.run(signal);
  }
}

export type EndpointName =
  'branchHead' | 'commitTree' | 'tree' | 'blob' | 'branchState' | 'commitState' | 'createCommit';

export class FakeGitHub {
  readonly owner: string;
  readonly name: string;
  readonly branch: string;
  readonly calls: FetchCall[] = [];
  readonly commits = new Map<string, StoredCommit>();
  readonly trees = new Map<string, RawTreeEntry[]>();
  readonly blobs = new Map<string, Uint8Array>();
  headOid = '';
  createCommitCalls = 0;
  createCommitInputs: CreateCommitInput[] = [];
  failures: Partial<Record<EndpointName, FailureSpec>> = {};
  private sequence = 0;

  constructor(
    options: {
      owner?: string;
      name?: string;
      branch?: string;
      files?: Record<string, string | Uint8Array>;
    } = {},
  ) {
    this.owner = options.owner ?? 'acme';
    this.name = options.name ?? 'content';
    this.branch = options.branch ?? 'main';
    this.seed(options.files ?? {});
  }

  private nextOid(kind: string, parentOid: string | null): string {
    this.sequence += 1;
    return createHash('sha1')
      .update(`${kind}:${parentOid ?? 'root'}:${this.sequence}`)
      .digest('hex');
  }

  private storeTree(files: Map<string, Uint8Array>): { treeOid: string; entries: RawTreeEntry[] } {
    const { entries, rootSha } = buildTree(files);
    this.trees.set(rootSha, entries);
    for (const bytes of files.values()) {
      this.blobs.set(gitBlobSha(bytes), bytes);
    }
    return { treeOid: rootSha, entries };
  }

  private createCommit(
    parentOid: string | null,
    files: Map<string, Uint8Array>,
    messageHeadline: string,
    messageBody: string,
  ): StoredCommit {
    const { treeOid } = this.storeTree(files);
    const oid = this.nextOid('commit', parentOid);
    const commit: StoredCommit = {
      oid,
      treeOid,
      parentOid,
      messageHeadline,
      messageBody,
      files,
    };
    this.commits.set(oid, commit);
    return commit;
  }

  seed(files: Record<string, string | Uint8Array>, branch = this.branch): void {
    const map = new Map<string, Uint8Array>();
    for (const [path, content] of Object.entries(files)) {
      map.set(
        path,
        typeof content === 'string' ? Buffer.from(content, 'utf8') : new Uint8Array(content),
      );
    }
    const commit = this.createCommit(null, map, 'Seed commit', '');
    this.headOid = commit.oid;
    this.branches.set(branch, commit.oid);
  }

  readonly branches = new Map<string, string>();

  head(): string {
    const oid = this.branches.get(this.branch);
    if (oid === undefined) throw new Error('No head');
    return oid;
  }

  headCommit(): StoredCommit {
    const commit = this.commits.get(this.head());
    if (commit === undefined) throw new Error('No head commit');
    return commit;
  }

  /** Advances the branch head with a new commit to simulate an unrelated push. */
  pushUnrelated(options: { path?: string; content?: string; message?: string } = {}): string {
    return this.pushChanges({
      additions: {
        [options.path ?? 'README.md']: options.content ?? `unrelated ${this.sequence + 1}`,
      },
      message: options.message ?? 'Unrelated push',
    });
  }

  pushChanges(options: {
    additions?: Record<string, string | Uint8Array>;
    deletions?: string[];
    message?: string;
  }): string {
    const parent = this.headCommit();
    const files = new Map(parent.files);
    for (const [path, content] of Object.entries(options.additions ?? {})) {
      files.set(
        path,
        typeof content === 'string' ? Buffer.from(content, 'utf8') : new Uint8Array(content),
      );
    }
    for (const path of options.deletions ?? []) files.delete(path);
    const commit = this.createCommit(parent.oid, files, options.message ?? 'External change', '');
    this.branches.set(this.branch, commit.oid);
    this.headOid = commit.oid;
    return commit.oid;
  }

  /** Installs a raw tree directly on the branch (for symlink/submodule/malformed tree tests). */
  setHeadTree(entries: RawTreeEntry[]): string {
    const treeOid = this.nextOid('raw-tree', this.headOid);
    this.trees.set(treeOid, entries);
    const parent = this.commits.get(this.headOid);
    const commit: StoredCommit = {
      oid: this.nextOid('commit', parent?.oid ?? null),
      treeOid,
      parentOid: parent?.oid ?? null,
      messageHeadline: 'Raw tree commit',
      messageBody: '',
      files: parent?.files ?? new Map(),
    };
    this.commits.set(commit.oid, commit);
    this.branches.set(this.branch, commit.oid);
    this.headOid = commit.oid;
    return commit.oid;
  }

  files(): Map<string, Uint8Array> {
    return new Map(this.headCommit().files);
  }

  private takeFailure(endpoint: EndpointName): FailureSpec | undefined {
    const spec = this.failures[endpoint];
    if (spec !== undefined) delete this.failures[endpoint];
    return spec;
  }

  private applyCommit(input: CreateCommitInput): { commitOid: string; treeOid: string } {
    const ownerRepo = `${this.owner}/${this.name}`;
    if (
      input.branch.repositoryNameWithOwner !== ownerRepo ||
      input.branch.branchName !== this.branch
    ) {
      throw new Error('bad branch target');
    }
    const current = this.headCommit();
    if (input.expectedHeadOid !== current.oid) {
      return { commitOid: '', treeOid: '' };
    }
    const files = new Map(current.files);
    for (const addition of input.fileChanges.additions ?? []) {
      files.set(addition.path, decodeBase64(addition.contents));
    }
    for (const deletion of input.fileChanges.deletions ?? []) {
      files.delete(deletion.path);
    }
    const commit = this.createCommit(
      current.oid,
      files,
      input.message.headline,
      input.message.body ?? '',
    );
    this.branches.set(this.branch, commit.oid);
    this.headOid = commit.oid;
    return { commitOid: commit.oid, treeOid: commit.treeOid };
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlString =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlString);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : null;
    this.calls.push({ url: urlString, method, headers, body });

    if (method === 'POST' && url.pathname === '/graphql') {
      const parsed = JSON.parse(body ?? '{}') as {
        query?: string;
        variables?: Record<string, unknown>;
      };
      const query = parsed.query ?? '';
      const variables = parsed.variables ?? {};

      if (query.includes('KeystaticBridgeBranchHead')) {
        const failure = this.takeFailure('branchHead');
        if (failure) return simulateFailure(failure, init?.signal);
        const commit = this.commits.get(this.head());
        if (commit === undefined || commit.oid !== this.branches.get(this.branch)) {
          return jsonResponse(200, {
            data: { repository: { ref: null } },
          });
        }
        return jsonResponse(200, {
          data: {
            repository: {
              ref: { target: { oid: commit.oid, tree: { oid: commit.treeOid } } },
            },
          },
        });
      }

      if (query.includes('KeystaticBridgeCommitTree')) {
        const failure = this.takeFailure('commitTree');
        if (failure) return simulateFailure(failure, init?.signal);
        const commit = this.commits.get(String(variables.oid));
        return jsonResponse(200, {
          data: {
            repository: {
              object: commit ? { oid: commit.oid, tree: { oid: commit.treeOid } } : null,
            },
          },
        });
      }

      if (query.includes('KeystaticBridgeBranchState')) {
        const failure = this.takeFailure('branchState');
        if (failure) return simulateFailure(failure, init?.signal);
        const commit = this.commits.get(this.head());
        return jsonResponse(200, {
          data: {
            repository: {
              ref: {
                target: {
                  oid: commit?.oid ?? null,
                  messageBody: commit?.messageBody ?? '',
                  tree: { oid: commit?.treeOid ?? null },
                  parents: { nodes: commit?.parentOid ? [{ oid: commit.parentOid }] : [] },
                },
              },
            },
          },
        });
      }

      if (query.includes('KeystaticBridgeCommitState')) {
        const failure = this.takeFailure('commitState');
        if (failure) return simulateFailure(failure, init?.signal);
        const commit = this.commits.get(String(variables.oid));
        return jsonResponse(200, {
          data: {
            repository: {
              object: commit
                ? {
                    oid: commit.oid,
                    messageBody: commit.messageBody,
                    tree: { oid: commit.treeOid },
                    parents: { nodes: commit.parentOid ? [{ oid: commit.parentOid }] : [] },
                  }
                : null,
            },
          },
        });
      }

      if (query.includes('KeystaticBridgeCreateCommit')) {
        const failure = this.takeFailure('createCommit');
        const inputValue = variables.input as CreateCommitInput;
        this.createCommitCalls += 1;
        this.createCommitInputs.push(inputValue);

        if (failure?.afterCommit === true) {
          const applied = this.applyCommit(inputValue);
          if (!applied.commitOid) {
            return jsonResponse(200, {
              data: { createCommitOnBranch: null },
              errors: [
                {
                  type: 'STALE_DATA',
                  message: 'Expected branch to point to another commit.',
                },
              ],
            });
          }
          return simulateFailure(failure, init?.signal);
        }
        if (failure) return simulateFailure(failure, init?.signal);

        const applied = this.applyCommit(inputValue);
        if (!applied.commitOid) {
          return jsonResponse(200, {
            data: { createCommitOnBranch: null },
            errors: [
              {
                type: 'STALE_DATA',
                message: 'Expected branch to point to another commit.',
              },
            ],
          });
        }
        return jsonResponse(200, {
          data: {
            createCommitOnBranch: {
              commit: { oid: applied.commitOid, tree: { oid: applied.treeOid } },
              ref: { target: { oid: applied.commitOid } },
            },
          },
        });
      }

      return jsonResponse(400, { message: 'unknown graphql operation' });
    }

    const treeMatch = /^\/repos\/([^/]+)\/([^/]+)\/git\/trees\/([0-9a-f]{40})$/.exec(url.pathname);
    if (method === 'GET' && treeMatch) {
      const failure = this.takeFailure('tree');
      if (failure) return simulateFailure(failure, init?.signal);
      const treeOid = treeMatch[3];
      if (treeOid === undefined) return jsonResponse(404, { message: 'Not Found' });
      const entries = this.trees.get(treeOid);
      if (entries === undefined) return jsonResponse(404, { message: 'Not Found' });
      if (url.searchParams.get('recursive') !== '1') {
        return jsonResponse(400, { message: 'expected recursive' });
      }
      return jsonResponse(200, { sha: treeOid, tree: entries, truncated: false });
    }

    const blobMatch = /^\/repos\/([^/]+)\/([^/]+)\/git\/blobs\/([0-9a-f]{40})$/.exec(url.pathname);
    if (method === 'GET' && blobMatch) {
      const failure = this.takeFailure('blob');
      if (failure) return simulateFailure(failure, init?.signal);
      const sha = blobMatch[3];
      if (sha === undefined) return jsonResponse(404, { message: 'Not Found' });
      const bytes = this.blobs.get(sha);
      if (bytes === undefined) return jsonResponse(404, { message: 'Not Found' });
      // Match GitHub REST's real blob shape: base64 wrapped at 60 chars with LF
      // (escaped as "\\n" in JSON) plus the surrounding metadata fields.
      const base64 = encodeBase64(bytes);
      const lines: string[] = [];
      for (let offset = 0; offset < base64.length; offset += 60) {
        lines.push(base64.slice(offset, offset + 60));
      }
      return jsonResponse(200, {
        sha,
        node_id: `BLOB_${sha}`,
        size: bytes.byteLength,
        url: `https://api.github.com/repos/${this.owner}/${this.name}/git/blobs/${sha}`,
        content: lines.length > 0 ? `${lines.join('\n')}\n` : '',
        encoding: 'base64',
      });
    }

    return jsonResponse(404, { message: 'Not Found' });
  };
}
