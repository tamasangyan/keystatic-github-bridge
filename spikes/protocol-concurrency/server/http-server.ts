import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridgeStub, MESSAGES } from './bridge';
import type { BridgeLogEntry, BridgeMode, BridgeStub } from './bridge';
import { seedFixtureRepository, FIXTURE_SECRET } from './fixtures';
import type { TestRepository } from './repo';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_UI_DIR = path.resolve(__dirname, '..', 'dist-ui');

export type FaultTarget = 'tree' | 'blob' | 'update';

export interface FaultRule {
  target: FaultTarget;
  delayMs: number;
}

export interface TestServerOptions {
  repo?: TestRepository;
  mode?: BridgeMode;
  adapterEnabled?: boolean;
  secret?: string;
  branch?: string;
  allowedPathPrefixes?: string[];
  uiDir?: string;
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

export interface TestServer {
  url: string;
  port: number;
  repo: TestRepository;
  bridge: BridgeStub;
  adapterEnabled: boolean;
  mode: BridgeMode;
  log: BridgeLogEntry[];
  httpLog: HttpExchange[];
  close: () => Promise<void>;
  queueFault: (fault: FaultRule) => void;
  clearFaults: () => void;
}

const RECORDED_REQUEST_HEADERS = ['no-cors', 'content-type', 'accept', 'x-keystatic-revision'];
const RECORDED_RESPONSE_HEADERS = ['content-type', 'cache-control', 'x-keystatic-revision'];

function pickHeaders(source: Record<string, string | string[] | undefined>, names: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = source[name];
    if (value === undefined) continue;
    out[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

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

async function readBody(req: http.IncomingMessage, limit = 20 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > limit) {
      throw new Error('Request body too large');
    }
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

export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  const repo = options.repo ?? seedFixtureRepository();
  const branch = options.branch ?? repo.branch;
  const mode: BridgeMode = options.mode ?? 'guarded';
  const adapterEnabled = options.adapterEnabled ?? (mode === 'guarded');
  const bridge = createBridgeStub({
    repo,
    branch,
    mode,
    secret: options.secret ?? FIXTURE_SECRET,
    allowedPathPrefixes: options.allowedPathPrefixes,
  });
  const uiDir = options.uiDir ?? DEFAULT_UI_DIR;
  const faults: FaultRule[] = [];
  const httpLog: HttpExchange[] = [];
  let httpSeq = 0;

  const injectAdapterFlag = (html: string): string =>
    html.replace(
      '<head>',
      `<head><script>window.__KSB_ADAPTER__ = ${adapterEnabled ? 'true' : 'false'};</script>`
    );

  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? '127.0.0.1';
      const url = new URL(req.url ?? '/', `http://${host}`);
      const method = (req.method ?? 'GET').toUpperCase();

      if (url.pathname.startsWith('/api/keystatic/')) {
        let body: Buffer | undefined;
        if (method !== 'GET' && method !== 'HEAD') {
          try {
            body = await readBody(req);
          } catch {
            res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' });
            res.end(MESSAGES.payloadTooLarge);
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
          body:
            body && method !== 'GET' && method !== 'HEAD'
              ? (body as unknown as BodyInit)
              : undefined,
        });

        // The bridge handler runs immediately so the response captures the
        // snapshot at request time. A configured fault then delays delivery,
        // producing a genuinely stale (but validly shaped) response.
        const response = await bridge.handler(request);
        const responseHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          responseHeaders[key] = value;
        });
        const responseBody = Buffer.from(await response.arrayBuffer());
        const filteredRequestHeaders = pickHeaders(req.headers, RECORDED_REQUEST_HEADERS);
        if (method !== 'GET' && method !== 'HEAD' && body) {
          // Node's req.headers already reflect the actual transmitted content-type.
          filteredRequestHeaders['content-type'] = req.headers['content-type'] ?? '';
          if (filteredRequestHeaders['content-type'] === '') delete filteredRequestHeaders['content-type'];
        }
        httpLog.push({
          seq: ++httpSeq,
          method,
          path: req.url ?? '/',
          requestHeaders: filteredRequestHeaders,
          requestBodyBase64: body && method !== 'GET' && method !== 'HEAD' ? body.toString('base64') : null,
          status: response.status,
          responseHeaders: pickHeaders(
            Object.fromEntries(Object.entries(responseHeaders)),
            RECORDED_RESPONSE_HEADERS
          ),
          responseBodyBase64: responseBody.toString('base64'),
        });

        const faultTarget = classifyPath(url.pathname);
        const faultIndex = faults.findIndex((fault) => fault.target === faultTarget);
        if (faultIndex !== -1) {
          const [fault] = faults.splice(faultIndex, 1);
          await new Promise((resolve) => setTimeout(resolve, fault.delayMs));
        }
        const wireHeaders = { ...responseHeaders, 'content-length': String(responseBody.byteLength) };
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
      let filePath = path.resolve(uiDir, `.${decodedPath}`);
      const withinUiDir = filePath.startsWith(uiDir + path.sep) || filePath === uiDir;
      let servingIndex = false;
      if (!withinUiDir) {
        filePath = path.join(uiDir, 'index.html');
        servingIndex = true;
      } else {
        try {
          const stat = await fs.stat(filePath);
          if (!stat.isFile()) {
            filePath = path.join(uiDir, 'index.html');
            servingIndex = true;
          }
        } catch {
          if (isAppRoute) {
            filePath = path.join(uiDir, 'index.html');
            servingIndex = true;
          } else {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('Not Found');
            return;
          }
        }
      }
      let contents = await fs.readFile(filePath);
      if (servingIndex || filePath.endsWith('.html')) {
        contents = Buffer.from(injectAdapterFlag(contents.toString('utf8')), 'utf8');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
        'content-length': String(contents.byteLength),
        'cache-control': 'no-store',
      });
      res.end(contents);
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`Internal error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Server did not bind to a TCP port');
  }
  const port = address.port;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    repo,
    bridge,
    adapterEnabled,
    mode,
    log: bridge.log,
    httpLog,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
    queueFault: (fault) => {
      faults.push(fault);
    },
    clearFaults: () => {
      faults.length = 0;
    },
  };
}
