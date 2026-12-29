import { BridgeError } from './errors.js';
import { isLoopbackHost } from './paths.js';
import type { NormalizedConfig } from './config.js';

export interface RequestBoundaryOptions {
  readonly stateChanging: boolean;
}

function parseRequestUrl(request: Request): URL {
  try {
    return new URL(request.url);
  } catch {
    throw new BridgeError(400, 'bad_request', 'The request URL is invalid.');
  }
}

/**
 * Enforces transport security, trusted Host, Origin and Fetch Metadata checks.
 * No CORS headers are ever emitted.
 */
export function enforceRequestBoundary(
  request: Request,
  config: NormalizedConfig,
  options: RequestBoundaryOptions,
): URL {
  const url = parseRequestUrl(request);

  const isHttps = url.protocol === 'https:';
  const isDevLoopbackHttp =
    config.allowInsecureHttp && url.protocol === 'http:' && isLoopbackHost(url.hostname);
  if (!isHttps && !isDevLoopbackHttp) {
    throw new BridgeError(403, 'https_required', 'HTTPS is required.');
  }

  if (!config.trustedOrigins.has(url.origin)) {
    throw new BridgeError(403, 'forbidden_origin', 'The request origin is not trusted.');
  }

  const hostHeader = request.headers.get('host');
  if (hostHeader !== null) {
    let hostUrl: URL;
    try {
      hostUrl = new URL(`${url.protocol}//${hostHeader}`);
    } catch {
      throw new BridgeError(403, 'host_mismatch', 'The Host header is invalid.');
    }
    if (
      hostUrl.username !== '' ||
      hostUrl.password !== '' ||
      hostUrl.search !== '' ||
      hostUrl.hash !== '' ||
      hostUrl.pathname !== '/' ||
      hostUrl.host !== url.host
    ) {
      throw new BridgeError(
        403,
        'host_mismatch',
        'The Host header does not match the request origin.',
      );
    }
  } else if (options.stateChanging) {
    throw new BridgeError(
      403,
      'host_mismatch',
      'The Host header is required for state-changing requests.',
    );
  }

  const originHeader = request.headers.get('origin');
  if (originHeader !== null) {
    let originUrl: URL;
    try {
      originUrl = new URL(originHeader);
    } catch {
      throw new BridgeError(403, 'forbidden_origin', 'The Origin header is invalid.');
    }
    if (
      originUrl.username !== '' ||
      originUrl.password !== '' ||
      originUrl.search !== '' ||
      originUrl.hash !== '' ||
      originUrl.pathname !== '/' ||
      !config.trustedOrigins.has(originUrl.origin)
    ) {
      throw new BridgeError(403, 'forbidden_origin', 'The request Origin is not trusted.');
    }
  } else if (options.stateChanging) {
    throw new BridgeError(
      403,
      'csrf_rejected',
      'State-changing requests require a trusted Origin header.',
    );
  }

  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null) {
    const normalized = fetchSite.trim().toLowerCase();
    if (normalized === 'cross-site' || normalized === 'same-site') {
      throw new BridgeError(
        403,
        options.stateChanging ? 'csrf_rejected' : 'forbidden_origin',
        'Cross-site requests are not allowed.',
      );
    }
  }

  return url;
}

export async function authenticateRequest(
  request: Request,
  config: NormalizedConfig,
): Promise<void> {
  let result: unknown;
  try {
    result = await config.auth.authenticate(request);
  } catch {
    throw new BridgeError(500, 'auth_unavailable', 'Authentication is temporarily unavailable.');
  }

  if (
    typeof result === 'object' &&
    result !== null &&
    'ok' in result &&
    (result as { ok?: unknown }).ok === true
  ) {
    return;
  }

  let wwwAuthenticate = 'Basic realm="Keystatic", charset="UTF-8"';
  if (
    typeof result === 'object' &&
    result !== null &&
    'ok' in result &&
    (result as { ok?: unknown }).ok === false &&
    'wwwAuthenticate' in result
  ) {
    const candidate = (result as { wwwAuthenticate?: unknown }).wwwAuthenticate;
    if (typeof candidate === 'string' && candidate.length > 0 && !/[\r\n]/.test(candidate)) {
      wwwAuthenticate = candidate;
    }
  }

  throw new BridgeError(401, 'unauthorized', 'Authentication required.', {
    headers: { 'WWW-Authenticate': wwwAuthenticate },
  });
}

export async function readRequestBody(request: Request, maxBytes: number): Promise<string> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    throw new BridgeError(
      413,
      'payload_too_large',
      'The request body exceeds the configured size limit.',
    );
  }

  if (request.body === null) return '';
  const reader = request.body.getReader();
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
          throw new BridgeError(
            413,
            'payload_too_large',
            'The request body exceeds the configured size limit.',
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  let length = 0;
  for (const chunk of chunks) length += chunk.byteLength;
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new BridgeError(400, 'bad_request', 'The request body is not valid UTF-8.');
  }
}
