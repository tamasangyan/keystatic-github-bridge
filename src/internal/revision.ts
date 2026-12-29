import { decodeBase64Url, encodeBase64Url } from './base64.js';
import { hmacSign, hmacVerify, importHmacKey, utf8DecodeStrict, utf8Encode } from './crypto.js';

export const REVISION_HEADER = 'X-Keystatic-Revision';

export type BackendKind = 'github' | 'filesystem';

export interface RevisionPayload {
  readonly v: 1;
  readonly backend: BackendKind;
  readonly repository: string;
  readonly branch: string;
  /** Commit OID for GitHub or root tree SHA for the development filesystem. */
  readonly snapshotId: string;
}

export interface RevisionExpectation {
  readonly backend: BackendKind;
  readonly repository: string;
  readonly branch: string;
}

const TOKEN_PREFIX = 'kgbr1';
const SNAPSHOT_ID_PATTERN = /^[0-9a-f]{40}$/;
const MAX_TOKEN_LENGTH = 2048;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePayload(json: string): RevisionPayload | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 5) return null;
  if (
    value.v !== 1 ||
    (value.backend !== 'github' && value.backend !== 'filesystem') ||
    typeof value.repository !== 'string' ||
    value.repository.length === 0 ||
    value.repository.length > 512 ||
    typeof value.branch !== 'string' ||
    value.branch.length === 0 ||
    value.branch.length > 512 ||
    typeof value.snapshotId !== 'string' ||
    !SNAPSHOT_ID_PATTERN.test(value.snapshotId)
  ) {
    return null;
  }
  return {
    v: 1,
    backend: value.backend,
    repository: value.repository,
    branch: value.branch,
    snapshotId: value.snapshotId,
  };
}

export class RevisionSigner {
  private readonly keyPromise: Promise<CryptoKey>;

  constructor(secret: Uint8Array) {
    this.keyPromise = importHmacKey(secret);
  }

  async sign(payload: RevisionPayload): Promise<string> {
    const payloadPart = encodeBase64Url(utf8Encode(JSON.stringify(payload)));
    const signedPart = `${TOKEN_PREFIX}.${payloadPart}`;
    const signature = await hmacSign(await this.keyPromise, utf8Encode(signedPart));
    return `${signedPart}.${encodeBase64Url(signature)}`;
  }

  async verify(token: string, expected?: RevisionExpectation): Promise<RevisionPayload | null> {
    try {
      if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
        return null;
      }
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const [prefix, payloadPart, signaturePart] = parts;
      if (prefix !== TOKEN_PREFIX || payloadPart === undefined || signaturePart === undefined) {
        return null;
      }
      if (payloadPart.length === 0 || signaturePart.length === 0) return null;

      const signature = decodeBase64Url(signaturePart);
      if (signature.byteLength !== 32) return null;
      const valid = await hmacVerify(
        await this.keyPromise,
        signature,
        utf8Encode(`${prefix}.${payloadPart}`),
      );
      if (!valid) return null;

      const payload = parsePayload(utf8DecodeStrict(decodeBase64Url(payloadPart)));
      if (payload === null) return null;
      if (expected !== undefined) {
        if (
          payload.backend !== expected.backend ||
          payload.repository !== expected.repository ||
          payload.branch !== expected.branch
        ) {
          return null;
        }
      }
      return payload;
    } catch {
      return null;
    }
  }
}
