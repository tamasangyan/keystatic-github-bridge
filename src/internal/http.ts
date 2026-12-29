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

export function textResponse(
  status: number,
  body: string,
  headers: Readonly<Record<string, string>> = {},
): Response {
  const responseHeaders = new Headers();
  responseHeaders.set('Content-Type', 'text/plain; charset=utf-8');
  for (const [name, value] of Object.entries(BASE_HEADERS)) responseHeaders.set(name, value);
  for (const [name, value] of Object.entries(headers)) responseHeaders.set(name, value);
  return new Response(body, { status, headers: responseHeaders });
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

/**
 * Unmodified Keystatic 0.6.10 displays error response bodies verbatim as plain
 * text, so editor-facing errors must never be JSON envelopes or upstream
 * details. The stable error code is carried in a header for diagnostics/tests.
 */
export function errorResponse(error: unknown): Response {
  if (error instanceof BridgeError) {
    const headers: Record<string, string> = {
      ...error.headers,
      'X-Keystatic-Error': error.code,
      ...(error.retryable ? { 'X-Keystatic-Retryable': 'true' } : {}),
    };
    return textResponse(error.status, error.message, headers);
  }
  return textResponse(500, 'An unexpected error occurred.', {
    'X-Keystatic-Error': 'internal_error',
  });
}

export function methodNotAllowed(allow: string): Response {
  return textResponse(405, 'The HTTP method is not allowed for this endpoint.', {
    Allow: allow,
    'X-Keystatic-Error': 'method_not_allowed',
  });
}
