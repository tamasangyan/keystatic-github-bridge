import { fileURLToPath } from 'node:url';

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  turbopack: {
    root: fileURLToPath(new URL('../../..', import.meta.url)),
    resolveAlias: {
      'keystatic-github-bridge/next': '../../../dist/next.js',
      'keystatic-github-bridge/auth': '../../../dist/auth.js',
      'keystatic-github-bridge/testing': '../../../dist/testing.js',
      'keystatic-github-bridge': '../../../dist/index.js',
    },
  },
};

export default nextConfig;
