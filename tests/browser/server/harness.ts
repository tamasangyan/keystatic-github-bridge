import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridge } from '../../../dist/index.js';
import { createBasicAuth } from '../../../dist/auth.js';
import { createFakeCredentialProvider } from '../../../dist/testing.js';
import { FakeGitHub } from '../../helpers/fake-github.js';
import type { BridgeHandler, KeystaticConfigLike } from '../../../dist/types.js';

const UI_DIR = path.resolve(fileURLToPath(new URL('../dist-ui/', import.meta.url)));
const DEFAULT_USERNAME = 'editor';
const DEFAULT_PASSWORD = 'correct horse battery staple';
const REVISION_SECRET = 'browser-test-revision-secret-at-least-32-bytes-long';

/** Standard 1x1 transparent PNG used by the fixture image field. */
export const FIXTURE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
/** Second 1x1 PNG used under a filename containing a space. */
export const SPACE_IMAGE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQqbjzHwAEdAJoYorqwwAAAABJRU5ErkJggg==';

export const BROWSER_SCHEMA: KeystaticConfigLike = {
  storage: { kind: 'local' },
  collections: {
    posts: {
      label: 'Posts',
      path: 'content/posts/*',
      format: { data: 'json' },
      schema: {
        title: { kind: 'form', formKind: 'slug' },
        summary: { kind: 'form' },
        cover: { kind: 'form', formKind: 'asset', directory: 'public/images/posts' },
      },
    },
  },
  singletons: {
    settings: {
      label: 'Settings',
      path: 'content/settings',
      format: { data: 'json' },
      schema: {
        siteTitle: { kind: 'form' },
        tagline: { kind: 'form' },
      },
    },
  },
};

export type FaultTarget = 'tree' | 'blob' | 'update';

export interface FaultRule {
  target: FaultTarget;
  delayMs: number;
}

export interface HttpExchange {
  seq: number;
  method: string;
  /** Raw request-target path (still percent-encoded), as parsed by the server. */
  path: string;
  requestHeaders: Record<string, string>;
  requestBodyBase64: string | null;
  status: number;
  responseHeaders: Record<string, string>;
  responseBodyBase64: string;
}

export interface BrowserTestServer {
  url: string;
  port: number;
  github: FakeGitHub;
  handler: BridgeHandler;
  httpLog: HttpExchange[];
  close: () => Promise<void>;
  queueFault: (fault: FaultRule) => void;
  clearFaults: () => void;
  headOid: () => string;
  headParentOid: () => string | null;
  headFiles: () => Map<string, Uint8Array>;
  headFileText: (filePath: string) => string | undefined;
  entrySummary: (filePath?: string) => string;
  pushUnrelated: (content?: string) => string;
  pushExternalFiles: (files: Record<string, string | Uint8Array>, message?: string) => string;
}

const RECORDED_REQUEST_HEADERS = [
  'no-cors',
  'content-type',
  'accept',
  'origin',
  'sec-fetch-site',
  'x-keystatic-revision',
];
const RECORDED_RESPONSE_HEADERS = [
  'content-type',
  'cache-control',
  'x-keystatic-revision',
  'allow',
];

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

function pickHeaders(
  source: Record<string, string | string[] | undefined>,
  names: string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = source[name];
    if (value === undefined) continue;
    out[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

async function readBody(req: http.IncomingMessage, limit = 20 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > limit) throw new Error('Request body too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function classifyPath(pathname: string): FaultTarget | null {
  if (pathname === '/api/keystatic/tree') return 'tree';
  if (pathname === '/api/keystatic/update') return 'update';
  if (pathname.startsWith('/api/keystatic/blob/')) return 'blob';
  return null;
}

export function seedBrowserFixtureFiles(): Record<string, string | Uint8Array> {
  const png = new Uint8Array(Buffer.from(FIXTURE_PNG_BASE64, 'base64'));
  const spacePng = new Uint8Array(Buffer.from(SPACE_IMAGE_PNG_BASE64, 'base64'));
  return {
    'content/posts/hello-world.json':
      JSON.stringify(
        {
          title: 'Hello World',
          summary: 'Original summary',
          cover: '/images/posts/hello-world/cover.png',
        },
        null,
        2,
      ) + '\n',
    'content/posts/second-post.json':
      JSON.stringify(
        {
          title: 'Second Post',
          summary: 'Second summary',
          cover: '/images/posts/second-post/cover.png',
        },
        null,
        2,
      ) + '\n',
    'content/settings.json':
      JSON.stringify(
        {
          siteTitle: 'Bridge Demo',
          tagline: 'Original tagline',
        },
        null,
        2,
      ) + '\n',
    'public/images/posts/hello-world/cover.png': png,
    'public/images/posts/hello-world/space name.png': spacePng,
    'public/images/posts/second-post/cover.png': png,
    'docs/unrelated.txt': 'Unrelated fixture file.\n',
    'README.md': '# Fixture repository\n',
  };
}

export function basicAuthHeader(username = DEFAULT_USERNAME, password = DEFAULT_PASSWORD): string {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

export function unauthorizedAuthHeader(): string {
  return basicAuthHeader('editor', 'wrong-password');
}

export async function startBrowserTestServer(): Promise<BrowserTestServer> {
  const github = new FakeGitHub({ files: seedBrowserFixtureFiles() });
  const faults: FaultRule[] = [];
  const httpLog: HttpExchange[] = [];
  let httpSeq = 0;
  const bridgeRef: { current?: BridgeHandler } = {};

  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? '127.0.0.1';
      const url = new URL(req.url ?? '/', `http://${host}`);
      const method = (req.method ?? 'GET').toUpperCase();

      if (url.pathname.startsWith('/api/keystatic/')) {
        const activeHandler = bridgeRef.current;
        if (activeHandler === undefined) {
          res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Bridge handler not ready');
          return;
        }
        let body: Buffer | undefined;
        if (method !== 'GET' && method !== 'HEAD') {
          try {
            body = await readBody(req);
          } catch {
            res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('Payload too large');
            return;
          }
        }
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (value === undefined) continue;
          headers.set(key, Array.isArray(value) ? value.join(', ') : value);
        }
        const request = new Request(url.toString(), {
          method,
          headers,
          ...(body !== undefined && method !== 'GET' && method !== 'HEAD'
            ? { body: body as unknown as BodyInit }
            : {}),
        });

        // The real bridge handler runs immediately so the response captures the
        // snapshot at request time. A configured fault then delays delivery,
        // producing a genuinely stale (but validly shaped) response.
        const response = await activeHandler(request);
        const responseHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          responseHeaders[key] = value;
        });
        const responseBody = Buffer.from(await response.arrayBuffer());
        const loggedRequestHeaders = pickHeaders(req.headers, RECORDED_REQUEST_HEADERS);
        if (method !== 'GET' && method !== 'HEAD' && body !== undefined) {
          loggedRequestHeaders['content-type'] = req.headers['content-type'] ?? '';
          if (loggedRequestHeaders['content-type'] === '') {
            delete loggedRequestHeaders['content-type'];
          }
        }
        httpLog.push({
          seq: ++httpSeq,
          method,
          path: req.url ?? '/',
          requestHeaders: loggedRequestHeaders,
          requestBodyBase64:
            body !== undefined && method !== 'GET' && method !== 'HEAD'
              ? body.toString('base64')
              : null,
          status: response.status,
          responseHeaders: pickHeaders(
            Object.fromEntries(Object.entries(responseHeaders)),
            RECORDED_RESPONSE_HEADERS,
          ),
          responseBodyBase64: responseBody.toString('base64'),
        });

        const faultTarget = classifyPath(url.pathname);
        const faultIndex = faults.findIndex((fault) => fault.target === faultTarget);
        if (faultIndex !== -1) {
          const [fault] = faults.splice(faultIndex, 1);
          if (fault !== undefined) {
            await new Promise((resolve) => setTimeout(resolve, fault.delayMs));
          }
        }
        const wireHeaders = {
          ...responseHeaders,
          'content-length': String(responseBody.byteLength),
        };
        res.writeHead(response.status, wireHeaders);
        res.end(responseBody);
        return;
      }

      // Static UI files + SPA fallback for /keystatic paths.
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(url.pathname);
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }
      const isAppRoute = decodedPath === '/keystatic' || decodedPath.startsWith('/keystatic/');
      let filePath = path.resolve(UI_DIR, `.${decodedPath}`);
      const withinUiDir = filePath.startsWith(UI_DIR + path.sep) || filePath === UI_DIR;
      let servingIndex = false;
      if (!withinUiDir) {
        filePath = path.join(UI_DIR, 'index.html');
        servingIndex = true;
      } else {
        try {
          const stat = await fs.stat(filePath);
          if (!stat.isFile()) {
            filePath = path.join(UI_DIR, 'index.html');
            servingIndex = true;
          }
        } catch {
          if (isAppRoute) {
            filePath = path.join(UI_DIR, 'index.html');
            servingIndex = true;
          } else {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('Not Found');
            return;
          }
        }
      }
      void servingIndex;
      const contents = await fs.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
        'content-length': String(contents.byteLength),
        'cache-control': 'no-store',
      });
      res.end(contents);
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`Internal error: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Server did not bind to a TCP port');
  }
  const port = address.port;
  const origin = `http://127.0.0.1:${port}`;

  const handler = createBridge({
    keystatic: BROWSER_SCHEMA,
    github: {
      repository: `${github.owner}/${github.name}`,
      branch: github.branch,
      fetch: github.fetch,
    },
    credentials: createFakeCredentialProvider('browser-test-github-token'),
    auth: createBasicAuth({ username: DEFAULT_USERNAME, password: DEFAULT_PASSWORD }),
    trustedOrigins: [origin],
    revisionSigningSecret: REVISION_SECRET,
    development: { enabled: true, allowInsecureHttp: true },
    basePath: '/api/keystatic',
  });
  bridgeRef.current = handler;

  const headCommit = () => github.headCommit();

  return {
    url: origin,
    port,
    github,
    handler,
    httpLog,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
    queueFault: (fault) => {
      faults.push(fault);
    },
    clearFaults: () => {
      faults.length = 0;
    },
    headOid: () => github.head(),
    headParentOid: () => headCommit().parentOid,
    headFiles: () => new Map(headCommit().files),
    headFileText: (filePath) => {
      const bytes = headCommit().files.get(filePath);
      return bytes === undefined ? undefined : Buffer.from(bytes).toString('utf8');
    },
    entrySummary: (filePath = 'content/posts/hello-world.json') => {
      const text = headCommit().files.get(filePath);
      if (text === undefined) throw new Error(`Missing file ${filePath}`);
      return (JSON.parse(Buffer.from(text).toString('utf8')) as { summary: string }).summary;
    },
    pushUnrelated: (content = 'Unrelated change pushed externally.\n') =>
      github.pushUnrelated({ path: 'docs/unrelated.txt', content }),
    pushExternalFiles: (files, message = 'External push') =>
      github.pushChanges({ additions: files, message }),
  };
}
