import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'coverage/**',
      'node_modules/**',
      'tests/fixtures/next-app/.next/**',
      'tests/fixtures/next-app/next-env.d.ts',
      'tests/browser/dist-ui/**',
      'test-results/**',
      'playwright-report/**',
      // The protocol/concurrency spike from PR #19 has its own package,
      // typecheck and locked test suite; root lint must not interpret it.
      'spikes/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
    },
  },
  {
    files: ['**/*.{js,mjs}'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['tests/fixtures/next-app/**/*.ts'],
    rules: {
      // The fixture is typechecked by its own Next.js tsconfig during `next build`.
      '@typescript-eslint/ban-ts-comment': 'off',
    },
  },
  prettier,
);
