import { describe, expect, it } from 'vitest';
import { Buffer } from 'node:buffer';
import { createBasicAuth } from '../src/auth.js';
import { BridgeConfigError } from '../src/internal/errors.js';

const options = { username: 'editor', password: 's3cret-password' };

function requestWith(header?: string): Request {
  const headers = new Headers();
  if (header !== undefined) headers.set('authorization', header);
  return new Request('https://editor.example/tree', { headers });
}

function header(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

describe('createBasicAuth', () => {
  it('authenticates a valid credential', async () => {
    const auth = createBasicAuth(options);
    expect(await auth.authenticate(requestWith(header('editor', 's3cret-password')))).toEqual({
      ok: true,
    });
  });

  it.each([
    undefined,
    '',
    'Bearer token',
    'Basic',
    'Basic !!!!',
    'Basic ' + Buffer.from('editor').toString('base64'),
    header('editor', 'wrong-password'),
    header('other', 's3cret-password'),
    header('editor', 's3cret-password:extra'),
    `Basic ${Buffer.from('editor:s3cret-password', 'utf8').toString('base64')} extra`,
  ])('rejects invalid or wrong authorization header %#', async (value) => {
    const auth = createBasicAuth(options);
    const result = await auth.authenticate(requestWith(value));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.wwwAuthenticate).toContain('Basic realm="Keystatic"');
  });

  it('returns a 401 challenge from check()', async () => {
    const auth = createBasicAuth(options);
    const response = await auth.check(requestWith());
    expect(response?.status).toBe(401);
    expect(response?.headers.get('www-authenticate')).toBe(
      'Basic realm="Keystatic", charset="UTF-8"',
    );
    expect(response?.headers.get('cache-control')).toBe('no-store');
    expect(response?.headers.get('content-type')).toContain('text/plain');
    expect(response?.headers.get('x-keystatic-error')).toBe('unauthorized');
    expect(await response?.text()).toBe('Authentication required.');
  });

  it('returns null from check() when authorized', async () => {
    const auth = createBasicAuth(options);
    expect(await auth.check(requestWith(header('editor', 's3cret-password')))).toBeNull();
  });

  it('protects wrapped handlers', async () => {
    const auth = createBasicAuth(options);
    let called = 0;
    const protectedHandler = auth.protect(async () => {
      called += 1;
      return new Response('ok');
    });
    const denied = await protectedHandler(requestWith());
    expect(denied.status).toBe(401);
    expect(called).toBe(0);
    const allowed = await protectedHandler(requestWith(header('editor', 's3cret-password')));
    expect(allowed.status).toBe(200);
    expect(called).toBe(1);
  });

  it('preserves extra handler arguments', async () => {
    const auth = createBasicAuth(options);
    const protectedHandler = auth.protect(
      async (_request: Request, a: number, b: string) => new Response(`${a}:${b}`),
    );
    const response = await protectedHandler(
      requestWith(header('editor', 's3cret-password')),
      4,
      'x',
    );
    expect(await response.text()).toBe('4:x');
  });

  it('escapes the realm safely', async () => {
    const auth = createBasicAuth({ ...options, realm: 'Admin "Area"' });
    const response = await auth.check(requestWith());
    expect(response?.headers.get('www-authenticate')).toBe(
      'Basic realm="Admin \\"Area\\"", charset="UTF-8"',
    );
  });

  it.each([
    undefined,
    null,
    {},
    { username: '', password: 'x' },
    { username: 'a:b', password: 'x' },
    { username: 'a\n', password: 'x' },
    { username: 'user', password: '' },
    { username: 'user', password: 'x', realm: '' },
    { username: 'user', password: 'x', extra: true },
  ])('rejects incomplete or invalid options without echoing secrets %#', (bad) => {
    let message = '';
    try {
      createBasicAuth(bad as never);
    } catch (error) {
      expect(error).toBeInstanceOf(BridgeConfigError);
      message = (error as Error).message;
    }
    expect(message).not.toContain('s3cret');
  });
});
