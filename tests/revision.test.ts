import { describe, expect, it } from 'vitest';
import { RevisionSigner, type RevisionPayload } from '../src/internal/revision.js';
import { utf8Encode } from '../src/internal/crypto.js';

const secret = utf8Encode('a-very-long-revision-secret-value-123456');
const payload: RevisionPayload = {
  v: 1,
  backend: 'github',
  repository: 'acme/content',
  branch: 'main',
  snapshotId: 'a'.repeat(40),
};
const expected = { backend: 'github', repository: 'acme/content', branch: 'main' } as const;

describe('revision signing', () => {
  it('signs and verifies a revision bound to backend/repository/branch', async () => {
    const signer = new RevisionSigner(secret);
    const token = await signer.sign(payload);
    expect(token.startsWith('kgbr1.')).toBe(true);
    expect(await signer.verify(token, expected)).toEqual(payload);
  });

  it('rejects tampered payloads and signatures', async () => {
    const signer = new RevisionSigner(secret);
    const token = await signer.sign(payload);
    const [prefix, body, signature] = token.split('.');
    expect(prefix).toBe('kgbr1');
    expect(body).toBeDefined();
    expect(signature).toBeDefined();
    const flipped = `${prefix}.${body?.slice(0, -1)}${body?.endsWith('A') ? 'B' : 'A'}.${signature}`;
    expect(await signer.verify(flipped, expected)).toBeNull();
    const badSig = `${prefix}.${body}.${signature?.slice(0, -1)}${signature?.endsWith('A') ? 'B' : 'A'}`;
    expect(await signer.verify(badSig, expected)).toBeNull();
  });

  it('rejects tokens signed with a different secret', async () => {
    const signer = new RevisionSigner(secret);
    const other = new RevisionSigner(utf8Encode('another-very-long-revision-secret-value-000'));
    const token = await signer.sign(payload);
    expect(await other.verify(token, expected)).toBeNull();
  });

  it('rejects tokens from another repository, branch or backend', async () => {
    const signer = new RevisionSigner(secret);
    const token = await signer.sign(payload);
    expect(await signer.verify(token, { ...expected, repository: 'acme/other' })).toBeNull();
    expect(await signer.verify(token, { ...expected, branch: 'dev' })).toBeNull();
    expect(await signer.verify(token, { ...expected, backend: 'filesystem' })).toBeNull();
  });

  it.each([
    '',
    'not-a-token',
    'kgbr1.only-two',
    'kgbr1..',
    'kgbr2.abc.def',
    'kgbr1.****.****',
    `kgbr1.${'a'.repeat(3000)}.bb`,
  ])('rejects malformed token %#', async (token) => {
    const signer = new RevisionSigner(secret);
    expect(await signer.verify(token, expected)).toBeNull();
  });
});
