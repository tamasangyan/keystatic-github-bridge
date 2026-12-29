import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const fromRoot = (relative: string): string => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: 'keystatic-github-bridge/next', replacement: fromRoot('./src/next.ts') },
      { find: 'keystatic-github-bridge/auth', replacement: fromRoot('./src/auth.ts') },
      { find: 'keystatic-github-bridge/testing', replacement: fromRoot('./src/testing.ts') },
      { find: /^keystatic-github-bridge$/, replacement: fromRoot('./src/index.ts') },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      // src/client.ts is browser-only and is exercised by the Playwright concurrency suite.
      exclude: ['src/testing.ts', 'src/client.ts'],
      thresholds: {
        statements: 85,
        branches: 80,
        functions: 90,
        lines: 88,
      },
    },
  },
});
