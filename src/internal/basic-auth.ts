import { decodeBase64 } from './base64.js';
import { constantTimeEqualBytes, sha256Bytes, utf8DecodeStrict, utf8Encode } from './crypto.js';
import { BridgeConfigError } from './errors.js';
import { jsonResponse } from './http.js';
import type { AuthProvider, AuthResult } from '../types.js';

export interface BasicAuthOptions {
  readonly username: string;
  readonly password: string;
  /** WWW-Authenticate realm. Defaults to "Keystatic". */
  readonly realm?: string;
}

export interface BasicAuth extends AuthProvider {
  readonly kind: 'basic';
  authenticate(request: Request): Promise<AuthResult>;
  /** Returns a 401 challenge response when unauthorized, or null when authorized. */
  check(request: Request): Promise<Response | null>;
  /** Wraps a route/page handler, returning a 401 challenge before calling it when unauthorized. */
  protect<Args extends unknown[]>(
    handler: (request: Request, ...args: Args) => Response | Promise<Response>,
  ): (request: Request, ...args: Args) => Promise<Response>;
}

// eslint-disable-next-line no-control-regex -- intentionally rejects ASCII control characters.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function validateOptions(options: unknown): {
  username: string;
  password: string;
  realm: string;
} {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new BridgeConfigError('Basic auth options must be an object.');
  }
  const record = options as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'username' && key !== 'password' && key !== 'realm') {
      throw new BridgeConfigError('Basic auth options contain an unsupported option.');
    }
  }
  if (
    typeof record.username !== 'string' ||
    record.username.length === 0 ||
    record.username.length > 256 ||
    record.username.includes(':') ||
    CONTROL_CHARS.test(record.username)
  ) {
    throw new BridgeConfigError(
      'Basic auth requires a non-empty username without colons or control characters.',
    );
  }
  if (
    typeof record.password !== 'string' ||
    record.password.length === 0 ||
    record.password.length > 4096 ||
    CONTROL_CHARS.test(record.password)
  ) {
    throw new BridgeConfigError(
      'Basic auth requires a non-empty password without control characters.',
    );
  }
  let realm = 'Keystatic';
  if (record.realm !== undefined) {
    if (
      typeof record.realm !== 'string' ||
      record.realm.length === 0 ||
      record.realm.length > 100 ||
      CONTROL_CHARS.test(record.realm)
    ) {
      throw new BridgeConfigError(
        'Basic auth realm must be a short string without control characters.',
      );
    }
    realm = record.realm;
  }
  return { username: record.username, password: record.password, realm };
}

function escapeRealm(realm: string): string {
  return realm.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function credentialDigest(username: string, password: string): Promise<Uint8Array> {
  return sha256Bytes(utf8Encode(`${username}\u0000${password}`));
}

function parseBasicHeader(header: string | null): { username: string; password: string } | null {
  if (header === null) return null;
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header);
  if (match === null || match[1] === undefined) return null;
  let decoded: string;
  try {
    decoded = utf8DecodeStrict(decodeBase64(match[1]));
  } catch {
    return null;
  }
  const separator = decoded.indexOf(':');
  if (separator <= 0) return null;
  const username = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);
  if (username.length === 0 || password.length === 0) return null;
  return { username, password };
}

export function createBasicAuth(options: BasicAuthOptions): BasicAuth {
  const { username, password, realm } = validateOptions(options);
  const expectedDigest = credentialDigest(username, password);
  const wwwAuthenticate = `Basic realm="${escapeRealm(realm)}", charset="UTF-8"`;

  const auth: BasicAuth = {
    kind: 'basic',
    async authenticate(request: Request): Promise<AuthResult> {
      const parsed = parseBasicHeader(request.headers.get('authorization'));
      if (parsed === null) return { ok: false, wwwAuthenticate };
      const actualDigest = await credentialDigest(parsed.username, parsed.password);
      const expected = await expectedDigest;
      if (!constantTimeEqualBytes(actualDigest, expected)) {
        return { ok: false, wwwAuthenticate };
      }
      return { ok: true };
    },
    async check(request: Request): Promise<Response | null> {
      const result = await auth.authenticate(request);
      if (result.ok) return null;
      return jsonResponse(
        401,
        { error: { code: 'unauthorized', message: 'Authentication required.' } },
        { 'WWW-Authenticate': result.wwwAuthenticate ?? wwwAuthenticate },
      );
    },
    protect<Args extends unknown[]>(
      handler: (request: Request, ...args: Args) => Response | Promise<Response>,
    ): (request: Request, ...args: Args) => Promise<Response> {
      return async (request: Request, ...args: Args): Promise<Response> => {
        const denied = await auth.check(request);
        if (denied !== null) return denied;
        return handler(request, ...args);
      };
    },
  };

  return auth;
}
