import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const appRoot = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root: appRoot,
  plugins: [react()],
  resolve: {
    alias: {
      'keystatic-github-bridge/client': fileURLToPath(
        new URL('../../../dist/client.js', import.meta.url),
      ),
    },
  },
  build: {
    outDir: fileURLToPath(new URL('../dist-ui/', import.meta.url)),
    emptyOutDir: true,
    sourcemap: true,
  },
});
