import React from 'react';
import { createRoot } from 'react-dom/client';
import { Keystatic } from '@keystatic/core/ui';
import type { Config } from '@keystatic/core';
import {
  installKeystaticBridgeClient,
  type KeystaticBridgeClient,
} from 'keystatic-github-bridge/client';
import { keystaticConfig } from './keystatic.config';

declare global {
  interface Window {
    __ksbClient?: KeystaticBridgeClient;
  }
}

async function boot(): Promise<void> {
  const client = await installKeystaticBridgeClient();
  window.__ksbClient = client;
  const container = document.getElementById('root');
  if (container === null) throw new Error('Missing #root container');
  createRoot(container).render(
    <React.StrictMode>
      <Keystatic config={keystaticConfig as unknown as Config} />
    </React.StrictMode>,
  );
}

void boot();
