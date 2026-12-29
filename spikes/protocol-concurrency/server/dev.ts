import { startTestServer } from './http-server';

async function main() {
  const mode = process.env.BRIDGE_MODE === 'protocol' ? 'protocol' : 'guarded';
  const adapterEnabled = process.env.ADAPTER === '0' ? false : mode === 'guarded';
  const server = await startTestServer({
    mode,
    adapterEnabled,
    allowedPathPrefixes: ['content/posts/', 'public/images/posts/', 'content/settings.json'],
  });
  console.log(`Keystatic protocol/concurrency spike server: ${server.url}/keystatic`);
  console.log(`Bridge mode: ${server.mode}; browser adapter enabled: ${server.adapterEnabled}`);
  console.log(`Seed commit: ${server.repo.headOid()}`);
  process.on('SIGINT', () => {
    void server.close().then(() => process.exit(0));
  });
}

void main();
