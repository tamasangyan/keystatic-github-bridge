import { createBridgeRuntime } from './internal/bridge.js';
import { BridgeConfigError } from './internal/errors.js';
import { DEFAULT_LIMITS } from './internal/limits.js';
import { REVISION_HEADER } from './internal/revision.js';
import { createGitHubAppCredentialProvider } from './internal/github-app-credentials.js';
import type { BridgeConfig, BridgeHandler } from './types.js';

export { BridgeConfigError, DEFAULT_LIMITS, REVISION_HEADER, createGitHubAppCredentialProvider };

export type {
  AuthProvider,
  AuthResult,
  BridgeConfig,
  BridgeHandler,
  BridgeLimits,
  Credential,
  CredentialContext,
  CredentialProvider,
  DevelopmentOptions,
  FetchLike,
  GitHubOptions,
  KeystaticConfigLike,
  KeystaticEntryLike,
  RepositoryCoordinates,
  RepositoryOption,
} from './types.js';
export type { GitHubAppCredentialProviderOptions } from './internal/github-app-credentials.js';

/**
 * Creates a framework-independent Fetch handler implementing the Keystatic
 * local-editor protocol (/tree, /blob/{sha}/{path}, /update). Configuration is
 * validated synchronously and fails closed with secret-free errors.
 */
export function createBridge(config: BridgeConfig): BridgeHandler {
  return createBridgeRuntime(config, { defaultBasePath: '' }).handler;
}
