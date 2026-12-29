import { createHmac, timingSafeEqual } from 'node:crypto';

export interface RevisionPayload {
  v: 1;
  branch: string;
  headOid: string;
  treeOid: string;
  generation: number;
}

export type RevisionVerification =
  | { ok: true; payload: RevisionPayload }
  | { ok: false; reason: 'malformed' | 'invalid-signature' };

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(input: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]*$/.test(input)) return null;
  try {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    return Buffer.from(normalized + pad, 'base64');
  } catch {
    return null;
  }
}

export interface RevisionCodec {
  sign(payload: Omit<RevisionPayload, 'v'>): string;
  verify(token: string): RevisionVerification;
}

/**
 * Server-only signed revision codec. The secret never leaves the server; the
 * browser only ever receives the opaque signed token.
 */
export function createRevisionCodec(secret: string): RevisionCodec {
  if (secret.length < 16) {
    throw new Error('Revision secret must be at least 16 characters');
  }
  const signBytes = (data: string) => createHmac('sha256', secret).update(data).digest();

  return {
    sign(payload) {
      const full: RevisionPayload = { v: 1, ...payload };
      const encoded = base64UrlEncode(JSON.stringify(full));
      const signature = base64UrlEncode(signBytes(encoded));
      return `${encoded}.${signature}`;
    },
    verify(token) {
      if (typeof token !== 'string' || token.length === 0 || token.length > 4096) {
        return { ok: false, reason: 'malformed' };
      }
      const parts = token.split('.');
      if (parts.length !== 2 || parts[0].length === 0 || parts[1].length === 0) {
        return { ok: false, reason: 'malformed' };
      }
      const [encoded, signature] = parts;
      const payloadBytes = base64UrlDecode(encoded);
      const signatureBytes = base64UrlDecode(signature);
      if (!payloadBytes || !signatureBytes || signatureBytes.length !== 32) {
        return { ok: false, reason: 'malformed' };
      }
      const expected = signBytes(encoded);
      if (signatureBytes.length !== expected.length || !timingSafeEqual(signatureBytes, expected)) {
        return { ok: false, reason: 'invalid-signature' };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(payloadBytes.toString('utf8'));
      } catch {
        return { ok: false, reason: 'malformed' };
      }
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        (parsed as { v?: unknown }).v !== 1 ||
        typeof (parsed as { branch?: unknown }).branch !== 'string' ||
        typeof (parsed as { headOid?: unknown }).headOid !== 'string' ||
        typeof (parsed as { treeOid?: unknown }).treeOid !== 'string' ||
        typeof (parsed as { generation?: unknown }).generation !== 'number'
      ) {
        return { ok: false, reason: 'malformed' };
      }
      return { ok: true, payload: parsed as RevisionPayload };
    },
  };
}
