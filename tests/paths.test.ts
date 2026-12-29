import { describe, expect, it } from 'vitest';
import { decodeBlobPath, validateSafeRepoPath } from '../src/internal/paths.js';
import {
  decodeBase64,
  decodeBase64Url,
  decodeGitHubBlobBase64,
  encodeBase64,
  encodeBase64Url,
} from '../src/internal/base64.js';

describe('safe repository paths', () => {
  it.each([
    'src/content/posts/hello/index.mdoc',
    'public/images/hero.png',
    'file-name_1.2.md',
    'unicode/café/index.yaml'.normalize('NFC'),
  ])('accepts safe path %s', (path) => {
    expect(validateSafeRepoPath(path, 512).ok).toBe(true);
  });

  it.each([
    ['', 'path_type'],
    ['/etc/passwd', 'path_leading_slash'],
    ['src/content/', 'path_trailing_slash'],
    ['src//content', 'path_empty_segment'],
    ['../secrets', 'path_traversal'],
    ['src/./content', 'path_traversal'],
    ['src\\content', 'path_backslash'],
    ['src/%2e%2e/secret', 'path_percent'],
    ['src/content/posts/bad#path.json', 'path_fragment'],
    ['src/content/posts/bad?path.json', 'path_query'],
    ['src/content\u0000evil', 'path_control'],
    ['src/.git/config', 'path_git_metadata'],
    ['src/.GIT/config', 'path_git_metadata'],
    ['.gitmodules', 'path_git_metadata'],
    ['caf\u0065\u0301/index.md', 'path_unicode'],
  ])('rejects unsafe path %j with %s', (path, reason) => {
    const result = validateSafeRepoPath(path, 512);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe(reason);
  });

  it('rejects paths beyond the configured byte limit', () => {
    const result = validateSafeRepoPath('a'.repeat(20), 10);
    expect(result).toEqual({ ok: false, reason: 'path_too_long' });
  });

  it('rejects non-string values', () => {
    expect(validateSafeRepoPath(42, 10).ok).toBe(false);
    expect(validateSafeRepoPath(null, 10).ok).toBe(false);
  });
});

describe('blob path decoding', () => {
  it('decodes unambiguous percent-encoding once', () => {
    expect(decodeBlobPath('src/content/posts/hello%20world/index.mdoc', 512)).toBe(
      'src/content/posts/hello world/index.mdoc',
    );
    expect(decodeBlobPath('unicode/caf%C3%A9/index.yaml', 512)).toBe('unicode/café/index.yaml');
  });

  it.each([
    '',
    'src//file',
    'src/../file',
    'src/%2e%2e/file',
    'src/%2E%2E/file',
    'src/%2fetc',
    'src/%2Fetc',
    'src/%5cetc',
    'src/%252e%252e/file',
    'src/%ZZ/file',
    'src/%00/file',
    'src/file%25name',
    'src\\file',
    'src/file/',
    'src/content/posts/bad%23path.json',
    'src/content/posts/bad%3Fpath.json',
  ])('rejects ambiguous or unsafe encoded path %j', (raw) => {
    expect(() => decodeBlobPath(raw, 512)).toThrow();
  });

  it('rejects decoded paths over the limit', () => {
    expect(() => decodeBlobPath('a'.repeat(11), 10)).toThrow();
  });
});

describe('strict base64', () => {
  it('round-trips binary bytes', () => {
    for (const bytes of [
      new Uint8Array(0),
      new Uint8Array([0]),
      new Uint8Array([1, 2, 3]),
      new Uint8Array(256).map((_, index) => index),
    ]) {
      const encoded = encodeBase64(bytes);
      expect(Array.from(decodeBase64(encoded))).toEqual(Array.from(bytes));
      const url = encodeBase64Url(bytes);
      expect(Array.from(decodeBase64Url(url))).toEqual(Array.from(bytes));
    }
  });

  it.each(['A', 'AA', 'AAA', '====', 'AB==', 'ABC=', 'AA==\n', '****', 'A==='])(
    'rejects invalid standard base64 %j',
    (value) => {
      expect(() => decodeBase64(value)).toThrow();
    },
  );

  it('rejects non-canonical padding bits', () => {
    expect(() => decodeBase64('AB==')).toThrow();
    expect(() => decodeBase64('AAB=')).toThrow();
  });

  it('rejects invalid base64url', () => {
    expect(() => decodeBase64Url('a')).toThrow();
    expect(() => decodeBase64Url('a+b')).toThrow();
    expect(() => decodeBase64Url('****')).toThrow();
  });

  it(
    'decodes canonical payloads at the 4 MiB and 5 MiB limits without regex stack overflow',
    { timeout: 30_000 },
    () => {
      for (const size of [4 * 1024 * 1024, 5 * 1024 * 1024]) {
        const bytes = new Uint8Array(size);
        bytes[0] = 1;
        bytes[Math.floor(size / 2)] = 2;
        bytes[size - 1] = 3;
        const encoded = encodeBase64(bytes);
        expect(encoded.length).toBe(Math.ceil(size / 3) * 4);
        const decoded = decodeBase64(encoded);
        expect(decoded.byteLength).toBe(size);
        expect(decoded[0]).toBe(1);
        expect(decoded[Math.floor(size / 2)]).toBe(2);
        expect(decoded[size - 1]).toBe(3);
      }
    },
  );

  it('accepts only GitHub LF/CRLF wrapping around strict base64', () => {
    const bytes = new Uint8Array(200).map((_, index) => index % 251);
    const encoded = encodeBase64(bytes);
    const lines: string[] = [];
    for (let offset = 0; offset < encoded.length; offset += 60) {
      lines.push(encoded.slice(offset, offset + 60));
    }
    const lfWrapped = `${lines.join('\n')}\n`;
    expect(Array.from(decodeGitHubBlobBase64(lfWrapped))).toEqual(Array.from(bytes));
    expect(Array.from(decodeGitHubBlobBase64(lines.join('\r\n')))).toEqual(Array.from(bytes));
    expect(() => decodeGitHubBlobBase64(`${encoded.slice(0, 4)} ${encoded.slice(4)}`)).toThrow();
    expect(() => decodeGitHubBlobBase64(`${encoded.slice(0, 4)}\r${encoded.slice(4)}`)).toThrow();
    expect(() => decodeGitHubBlobBase64(`${encoded.slice(0, 4)}\n****`)).toThrow();
  });
});
