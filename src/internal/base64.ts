const STANDARD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const STANDARD_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < STANDARD_ALPHABET.length; i += 1) {
  STANDARD_LOOKUP[STANDARD_ALPHABET.charCodeAt(i)] = i;
}

function isBase64Char(code: number): boolean {
  return code < 128 && (STANDARD_LOOKUP[code] ?? -1) >= 0;
}

function isBase64UrlChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    code === 45 || // -
    code === 95 // _
  );
}

/**
 * Strictly decodes canonical standard base64 (with padding). Validation is
 * iterative so multi-megabyte payloads never hit regex-engine stack limits.
 */
export function decodeBase64(input: string): Uint8Array {
  if (typeof input !== 'string' || input.length % 4 !== 0) {
    throw new Error('Invalid base64 input.');
  }
  if (input.length === 0) return new Uint8Array(0);

  let padding = 0;
  if (input.charCodeAt(input.length - 1) === 61) {
    padding = input.charCodeAt(input.length - 2) === 61 ? 2 : 1;
  }
  const dataEnd = input.length - padding;

  for (let i = 0; i < dataEnd; i += 1) {
    if (!isBase64Char(input.charCodeAt(i))) {
      throw new Error('Invalid base64 input.');
    }
  }
  for (let i = dataEnd; i < input.length; i += 1) {
    if (input.charCodeAt(i) !== 61) {
      throw new Error('Invalid base64 input.');
    }
  }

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

/**
 * Decodes the base64 payload GitHub REST returns for git blobs. GitHub wraps
 * lines at 60 characters with LF; JSON responses therefore carry escaped "\n"
 * sequences. Only CR/LF wrapping is tolerated; everything else remains strict.
 */
export function decodeGitHubBlobBase64(input: string): Uint8Array {
  if (typeof input !== 'string') throw new Error('Invalid base64 input.');
  let normalized = input;
  if (input.includes('\n') || input.includes('\r')) {
    normalized = input.replace(/\r?\n/g, '');
  }
  return decodeBase64(normalized);
}

function valueOf(code: number): number {
  if (code >= 128) throw new Error('Invalid base64 character.');
  const value = STANDARD_LOOKUP[code];
  if (value === undefined || value < 0) throw new Error('Invalid base64 character.');
  return value;
}

/** Encodes bytes as canonical standard base64 with padding. */
export function encodeBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  const outputLength = Math.ceil(bytes.length / 3) * 4;
  const out = new Uint8Array(outputLength);
  let outPos = 0;
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out[outPos] = STANDARD_ALPHABET.charCodeAt((triple >> 18) & 0x3f);
    out[outPos + 1] = STANDARD_ALPHABET.charCodeAt((triple >> 12) & 0x3f);
    out[outPos + 2] = STANDARD_ALPHABET.charCodeAt((triple >> 6) & 0x3f);
    out[outPos + 3] = STANDARD_ALPHABET.charCodeAt(triple & 0x3f);
    outPos += 4;
  }
  const remaining = bytes.length - i;
  if (remaining > 0) {
    const b0 = bytes[i] ?? 0;
    const b1 = remaining === 2 ? (bytes[i + 1] ?? 0) : 0;
    const triple = (b0 << 16) | (b1 << 8);
    out[outPos] = STANDARD_ALPHABET.charCodeAt((triple >> 18) & 0x3f);
    out[outPos + 1] = STANDARD_ALPHABET.charCodeAt((triple >> 12) & 0x3f);
    out[outPos + 2] = remaining === 2 ? STANDARD_ALPHABET.charCodeAt((triple >> 6) & 0x3f) : 61;
    out[outPos + 3] = 61;
  }

  const CHUNK_SIZE = 8192;
  let output = '';
  for (let start = 0; start < out.length; start += CHUNK_SIZE) {
    output += String.fromCharCode(...out.subarray(start, start + CHUNK_SIZE));
  }
  return output;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeBase64Url(input: string): Uint8Array {
  if (typeof input !== 'string') throw new Error('Invalid base64url input.');
  for (let i = 0; i < input.length; i += 1) {
    if (!isBase64UrlChar(input.charCodeAt(i))) {
      throw new Error('Invalid base64url input.');
    }
  }
  const remainder = input.length % 4;
  if (remainder === 1) throw new Error('Invalid base64url length.');
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - remainder) % 4);
  return decodeBase64(padded);
}
