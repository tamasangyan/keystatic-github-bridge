import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const fixtureDir = fileURLToPath(new URL('../tests/fixtures/next-app/', import.meta.url));
const nextBin = fileURLToPath(new URL('../node_modules/next/dist/bin/next', import.meta.url));
const distEntry = fileURLToPath(new URL('../dist/next.js', import.meta.url));

if (!existsSync(distEntry)) {
  console.error('dist/next.js is missing. Run "npm run build" before the Next.js fixture build.');
  process.exit(1);
}

const result = spawnSync(process.execPath, [nextBin, 'build'], {
  cwd: fixtureDir,
  stdio: 'inherit',
  env: { ...process.env, NODE_ENV: 'production' },
});

rmSync(new URL('../tests/fixtures/next-app/.next/', import.meta.url), {
  recursive: true,
  force: true,
});
rmSync(new URL('../tests/fixtures/next-app/next-env.d.ts', import.meta.url), {
  force: true,
});

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
