import { BridgeError } from './errors.js';

const BASE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export function jsonResponse(
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): Response {
  const responseHeaders = new Headers();
  responseHeaders.set('Content-Type', 'application/json; charset=utf-8');
  for (const [name, value] of Object.entries(BASE_HEADERS)) responseHeaders.set(name, value);
  for (const [name, value] of Object.entries(headers)) responseHeaders.set(name, value);
  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

export function binaryResponse(
  bytes: Uint8Array,
  headers: Readonly<Record<string, string>> = {},
): Response {
  const responseHeaders = new Headers();
  responseHeaders.set('Content-Type', 'application/octet-stream');
  responseHeaders.set('Content-Length', String(bytes.byteLength));
  for (const [name, value] of Object.entries(BASE_HEADERS)) responseHeaders.set(name, value);
  for (const [name, value] of Object.entries(headers)) responseHeaders.set(name, value);
  return new Response(new Uint8Array(bytes), { status: 200, headers: responseHeaders });
}

export function errorResponse(error: unknown): Response {
  if (error instanceof BridgeError) {
    const body: {
      error: { code: string; message: string; retryable?: boolean };
    } = {
      error: {
        code: error.code,
        message: error.message,
        ...(error.retryable ? { retryable: true } : {}),
      },
    };
    return jsonResponse(error.status, body, error.headers);
  }
  return jsonResponse(500, {
    error: {
      code: 'internal_error',
      message: 'An unexpected error occurred.',
    },
  });
}

export function methodNotAllowed(allow: string): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: 'method_not_allowed',
        message: 'The HTTP method is not allowed for this endpoint.',
      },
    }),
    {
      status: 405,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        Allow: allow,
      },
    },
  );
}
