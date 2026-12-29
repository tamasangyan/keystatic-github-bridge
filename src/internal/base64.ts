const STANDARD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const STANDARD_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < STANDARD_ALPHABET.length; i += 1) {
  STANDARD_LOOKUP[STANDARD_ALPHABET.charCodeAt(i)] = i;
}

const STANDARD_BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

/** Strictly decodes canonical standard base64 (with padding). */
export function decodeBase64(input: string): Uint8Array {
  if (typeof input !== 'string' || input.length % 4 !== 0 || !STANDARD_BASE64_PATTERN.test(input)) {
    throw new Error('Invalid base64 input.');
  }
  if (input.length === 0) return new Uint8Array(0);

  const padding = input.endsWith('==') ? 2 : input.endsWith('=') ? 1 : 0;
  const outputLength = (input.length / 4) * 3 - padding;
  const output = new Uint8Array(outputLength);

  let outputOffset = 0;
  for (let i = 0; i < input.length; i += 4) {
    const c0 = valueOf(input.charCodeAt(i));
    const c1 = valueOf(input.charCodeAt(i + 1));
    const c2Char = input.charCodeAt(i + 2);
    const c3Char = input.charCodeAt(i + 3);
    const c2 = c2Char === 61 ? 0 : valueOf(c2Char);
    const c3 = c3Char === 61 ? 0 : valueOf(c3Char);

    const isLastBlock = i + 4 === input.length;
    if (isLastBlock && padding === 2 && (c1 & 0x0f) !== 0) {
      throw new Error('Non-canonical base64 padding bits.');
    }
    if (isLastBlock && padding === 1 && (c2 & 0x03) !== 0) {
      throw new Error('Non-canonical base64 padding bits.');
    }

    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    output[outputOffset] = (triple >> 16) & 0xff;
    outputOffset += 1;
    if (outputOffset < outputLength) {
      output[outputOffset] = (triple >> 8) & 0xff;
      outputOffset += 1;
    }
    if (outputOffset < outputLength) {
      output[outputOffset] = triple & 0xff;
      outputOffset += 1;
    }
  }

  return output;
}

function valueOf(code: number): number {
  if (code >= 128) throw new Error('Invalid base64 character.');
  const value = STANDARD_LOOKUP[code];
  if (value === undefined || value < 0) throw new Error('Invalid base64 character.');
  return value;
}

/** Encodes bytes as canonical standard base64 with padding. */
export function encodeBase64(bytes: Uint8Array): string {
  let output = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const triple = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);

    output += STANDARD_ALPHABET[(triple >> 18) & 0x3f];
    output += STANDARD_ALPHABET[(triple >> 12) & 0x3f];
    output += b1 === undefined ? '=' : STANDARD_ALPHABET[(triple >> 6) & 0x3f];
    output += b2 === undefined ? '=' : STANDARD_ALPHABET[triple & 0x3f];
  }
  return output;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeBase64Url(input: string): Uint8Array {
  if (typeof input !== 'string' || !BASE64URL_PATTERN.test(input)) {
    throw new Error('Invalid base64url input.');
  }
  const remainder = input.length % 4;
  if (remainder === 1) throw new Error('Invalid base64url length.');
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - remainder) % 4);
  return decodeBase64(padded);
}
