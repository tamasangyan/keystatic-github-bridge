import { chromium } from '@playwright/test';
import type { Browser } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startProtocolServer } from '../tests/helpers';
import { runProtocolScenario } from '../tests/protocol-scenario';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.resolve(__dirname, '..', 'fixtures', 'protocol', 'observed-flow.json');

export async function buildProtocolFlowFixture() {
  const server = await startProtocolServer();
  const seedCommitOid = server.repo.headOid();
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    const result = await runProtocolScenario(page, server);
    return {
      schemaVersion: 1,
      keystaticCoreVersion: '0.6.10',
      description:
        'Requests/responses observed on the wire while driving the unmodified @keystatic/core@0.6.10 editor UI against the Fetch-based bridge stub in protocol mode (no browser adapter). Captured in headless Chromium via Playwright.',
      seedCommitOid,
      steps: result.steps,
    };
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      await server.close();
    }
  }
}

async function main() {
  const fixture = await buildProtocolFlowFixture();
  await fs.mkdir(path.dirname(fixturePath), { recursive: true });
  await fs.writeFile(fixturePath, JSON.stringify(fixture, null, 2) + '\n', 'utf8');
  console.log(`Wrote ${fixturePath}`);
  console.log(
    `Steps: ${fixture.steps.map((step: { name: string; exchanges: unknown[] }) => `${step.name}(${step.exchanges.length})`).join(', ')}`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
