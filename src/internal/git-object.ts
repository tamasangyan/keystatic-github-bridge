import { hexToBytesStrict, sha1Hex, utf8Encode } from './crypto.js';

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const chunk of chunks) length += chunk.byteLength;
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export async function gitBlobSha(bytes: Uint8Array): Promise<string> {
  const header = utf8Encode(`blob ${bytes.byteLength}\0`);
  return sha1Hex(concatBytes([header, bytes]));
}

export interface GitTreeChild {
  readonly name: string;
  readonly mode: string;
  readonly sha: string;
}

/** Computes the Git tree object SHA-1 using Git's canonical entry ordering. */
export async function gitTreeSha(children: readonly GitTreeChild[]): Promise<string> {
  const sorted = [...children].sort((a, b) => {
    const aName = a.mode === '040000' ? `${a.name}/` : a.name;
    const bName = b.mode === '040000' ? `${b.name}/` : b.name;
    return aName < bName ? -1 : aName > bName ? 1 : 0;
  });
  const parts: Uint8Array[] = [];
  for (const child of sorted) {
    const mode = child.mode.replace(/^0/, '');
    const sha = hexToBytesStrict(child.sha, 20);
    parts.push(utf8Encode(`${mode} ${child.name}\0`), sha);
  }
  const body = concatBytes(parts);
  return sha1Hex(concatBytes([utf8Encode(`tree ${body.byteLength}\0`), body]));
}
