import React from 'react';
import { createRoot } from 'react-dom/client';
import { Keystatic } from '@keystatic/core/ui';
import type { Config } from '@keystatic/core';
import { keystaticConfig } from './keystatic.config';
import { installKeystaticBridgeAdapter } from './adapter';
import type { AdapterHandle } from './adapter';

declare global {
  interface Window {
    __KSB_ADAPTER__?: boolean;
    __ksbAdapter?: AdapterHandle;
  }
}

async function boot() {
  if (window.__KSB_ADAPTER__) {
    window.__ksbAdapter = await installKeystaticBridgeAdapter();
  }
  const root = createRoot(document.getElementById('root')!);
  root.render(
    <React.StrictMode>
      <Keystatic config={keystaticConfig as unknown as Config} />
    </React.StrictMode>
  );
}

void boot();
