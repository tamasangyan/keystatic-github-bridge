import { fileURLToPath } from 'node:url';
import { build } from 'vite';

export default async function globalSetup(): Promise<void> {
  const previousNodeEnv = process.env.NODE_ENV;
  await build({
    configFile: fileURLToPath(new URL('./app/vite.config.ts', import.meta.url)),
    mode: 'production',
  });
  // Vite sets NODE_ENV=production during build; the bridge test server exercises
  // the explicit local-development HTTP exception and must not run as production.
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  process.env.NODE_ENV = 'test';
}
