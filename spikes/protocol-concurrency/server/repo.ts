import { createHash } from 'node:crypto';

export interface TreeEntry {
  path: string;
  mode: string;
  type: 'blob' | 'tree';
  sha: string;
}

export interface Commit {
  oid: string;
  parent: string | null;
  treeOid: string;
  entries: TreeEntry[];
  files: Map<string, Uint8Array>;
  message: string;
}

export interface UpdateResult {
  status: 200 | 400 | 409;
  message?: string;
  commit?: Commit;
  entries?: TreeEntry[];
}

function sha1(data: Uint8Array | string): string {
  return createHash('sha1').update(data).digest('hex');
}

/** Git blob object id: sha1("blob " + byteLength + "\0" + contents). */
export function gitBlobSha(contents: Uint8Array): string {
  const prefix = Buffer.from(`blob ${contents.byteLength}\0`, 'utf8');
  const hash = createHash('sha1');
  hash.update(prefix);
  hash.update(contents);
  return hash.digest('hex');
}

export function bytesToBase64(contents: Uint8Array): string {
  return Buffer.from(contents).toString('base64');
}

export function base64ToBytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, 'base64'));
}

type FileNode = { kind: 'file'; contents: Uint8Array; sha: string };
type DirNode = { kind: 'dir'; children: Map<string, TreeNode>; sha: string };
type TreeNode = FileNode | DirNode;

function compareTreeNames(a: string, nodeA: TreeNode, b: string, nodeB: TreeNode): number {
  const aName = nodeA.kind === 'dir' ? `${a}/` : a;
  const bName = nodeB.kind === 'dir' ? `${b}/` : b;
  // Git sorts tree entry names by raw UTF-8 byte order, not JS UTF-16 order.
  return Buffer.compare(Buffer.from(aName, 'utf8'), Buffer.from(bName, 'utf8'));
}

function gitTreeOid(children: Map<string, TreeNode>): string {
  const sorted = [...children.entries()].sort(([a, na], [b, nb]) => compareTreeNames(a, na, b, nb));
  const parts: Buffer[] = [];
  for (const [name, node] of sorted) {
    const mode = node.kind === 'dir' ? '40000' : '100644';
    parts.push(Buffer.from(`${mode} ${name}\0`, 'utf8'));
    parts.push(Buffer.from(node.sha, 'hex'));
  }
  const body = Buffer.concat(parts);
  return sha1(Buffer.concat([Buffer.from(`tree ${body.byteLength}\0`, 'utf8'), body]));
}

function buildTree(files: Map<string, Uint8Array>): { entries: TreeEntry[]; rootOid: string } {
  const root: DirNode = { kind: 'dir', children: new Map(), sha: '' };
  for (const [path, contents] of files) {
    const segments = path.split('/');
    if (segments.some((s) => s.length === 0 || s === '.' || s === '..' || s.includes('\\'))) {
      throw new Error(`Invalid file path in repository: ${path}`);
    }
    let dir = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const segment = segments[i];
      let child = dir.children.get(segment);
      if (!child) {
        child = { kind: 'dir', children: new Map(), sha: '' };
        dir.children.set(segment, child);
      }
      if (child.kind !== 'dir') {
        throw new Error(`Path conflict in repository at ${path}`);
      }
      dir = child;
    }
    const name = segments[segments.length - 1];
    if (dir.children.has(name)) {
      throw new Error(`Path conflict in repository at ${path}`);
    }
    dir.children.set(name, { kind: 'file', contents, sha: gitBlobSha(contents) });
  }

  // Compute Git tree object ids bottom-up.
  const computeShas = (node: DirNode): string => {
    for (const child of node.children.values()) {
      if (child.kind === 'dir') {
        computeShas(child);
      }
    }
    const oid = gitTreeOid(node.children);
    node.sha = oid;
    return oid;
  };
  const rootOid = computeShas(root);

  // Emit entries in depth-first pre-order so parent directory entries always
  // precede their children (required by Keystatic's treeEntriesToTreeNodes).
  const entries: TreeEntry[] = [];
  const walk = (node: DirNode, prefix: string) => {
    const sorted = [...node.children.entries()].sort(([a, na], [b, nb]) => compareTreeNames(a, na, b, nb));
    for (const [name, child] of sorted) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (child.kind === 'dir') {
        entries.push({ path, mode: '040000', type: 'tree', sha: child.sha });
        walk(child, path);
      } else {
        entries.push({ path, mode: '100644', type: 'blob', sha: child.sha });
      }
    }
  };
  walk(root, '');
  return { entries, rootOid };
}

const FIXED_AUTHOR = 'Bridge Stub <stub@example.invalid>';
const FIXED_TIMESTAMP = '0 +0000';

function commitOid(treeOid: string, parent: string | null, message: string): string {
  const content =
    `tree ${treeOid}\n` +
    (parent ? `parent ${parent}\n` : '') +
    `author ${FIXED_AUTHOR} ${FIXED_TIMESTAMP}\n` +
    `committer ${FIXED_AUTHOR} ${FIXED_TIMESTAMP}\n` +
    `\n${message}\n`;
  const body = Buffer.from(content, 'utf8');
  return sha1(Buffer.concat([Buffer.from(`commit ${body.byteLength}\0`, 'utf8'), body]));
}

export class TestRepository {
  readonly branch: string;
  private readonly commits = new Map<string, Commit>();
  private readonly branchHeads = new Map<string, string>();
  private revisionCounter = 0;
  /**
   * Monotonic server-side counter that changes on every branch update. Revision
   * tokens bind to both the commit oid and this epoch; the epoch makes a stale
   * token fail closed even if a branch head were ever rewound to an old oid.
   */
  readonly generation = new Map<string, number>();

  constructor(options: { branch?: string } = {}) {
    this.branch = options.branch ?? 'main';
  }

  seedInitial(files: Map<string, Uint8Array>, message = 'Seed fixture repository'): Commit {
    if (this.commits.size > 0) {
      throw new Error('Repository already seeded');
    }
    const built = buildTree(files);
    const oid = commitOid(built.rootOid, null, message);
    const commit: Commit = {
      oid,
      parent: null,
      treeOid: built.rootOid,
      entries: built.entries,
      files: new Map(files),
      message,
    };
    this.commits.set(oid, commit);
    this.branchHeads.set(this.branch, oid);
    this.generation.set(this.branch, ++this.revisionCounter);
    return commit;
  }

  headOid(branch = this.branch): string {
    const oid = this.branchHeads.get(branch);
    if (!oid) throw new Error(`Branch not found: ${branch}`);
    return oid;
  }

  head(branch = this.branch): Commit {
    const commit = this.commits.get(this.headOid(branch));
    if (!commit) throw new Error(`Commit not found for branch ${branch}`);
    return commit;
  }

  headGeneration(branch = this.branch): number {
    return this.generation.get(branch) ?? 0;
  }

  getCommit(oid: string): Commit | undefined {
    return this.commits.get(oid);
  }

  findFileInCommit(commitOid: string, path: string): Uint8Array | undefined {
    return this.commits.get(commitOid)?.files.get(path);
  }

  listFiles(commitOid = this.headOid()): Record<string, string> {
    const commit = this.commits.get(commitOid);
    if (!commit) return {};
    const out: Record<string, string> = {};
    for (const [path, contents] of [...commit.files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      out[path] = Buffer.from(contents).toString('base64');
    }
    return out;
  }

  /**
   * Atomically verify the expected head and apply additions/deletions as one
   * commit. No await occurs between the head check and the branch update.
   */
  commitChanges(args: {
    branch?: string;
    expectedHeadOid: string;
    additions: Array<{ path: string; contents: Uint8Array }>;
    deletions: Array<{ path: string }>;
    message?: string;
  }): UpdateResult {
    const branch = args.branch ?? this.branch;
    const currentOid = this.headOid(branch);
    if (currentOid !== args.expectedHeadOid) {
      return { status: 409, message: `expected ${args.expectedHeadOid}, current ${currentOid}` };
    }
    const head = this.head(branch);
    const nextFiles = new Map(head.files);
    for (const deletion of args.deletions) {
      if (!nextFiles.has(deletion.path)) {
        return { status: 400, message: `Cannot delete missing path: ${deletion.path}` };
      }
    }
    for (const deletion of args.deletions) {
      nextFiles.delete(deletion.path);
    }
    for (const addition of args.additions) {
      for (const existing of [...nextFiles.keys()]) {
        if (existing === addition.path) continue;
        // A file path cannot also become a directory or vice versa.
        if (existing.startsWith(`${addition.path}/`) || addition.path.startsWith(`${existing}/`)) {
          return { status: 400, message: `Path conflict: ${addition.path}` };
        }
      }
      nextFiles.set(addition.path, addition.contents);
    }
    const built = buildTree(nextFiles);
    const message = args.message ?? 'Update';
    const oid = commitOid(built.rootOid, currentOid, message);
    const commit: Commit = {
      oid,
      parent: currentOid,
      treeOid: built.rootOid,
      entries: built.entries,
      files: nextFiles,
      message,
    };
    this.commits.set(oid, commit);
    this.branchHeads.set(branch, oid);
    this.generation.set(branch, ++this.revisionCounter);
    return { status: 200, commit, entries: built.entries };
  }

  /** Test-only helper: simulate an external push to the branch. */
  externalPush(files: Map<string, Uint8Array>, message = 'External push'): Commit {
    const head = this.head();
    const nextFiles = new Map(head.files);
    for (const [path, contents] of files) {
      nextFiles.set(path, contents);
    }
    const built = buildTree(nextFiles);
    const oid = commitOid(built.rootOid, head.oid, message);
    const commit: Commit = {
      oid,
      parent: head.oid,
      treeOid: built.rootOid,
      entries: built.entries,
      files: nextFiles,
      message,
    };
    this.commits.set(oid, commit);
    this.branchHeads.set(this.branch, oid);
    this.generation.set(this.branch, ++this.revisionCounter);
    return commit;
  }
}
