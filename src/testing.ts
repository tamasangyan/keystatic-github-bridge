import type { CredentialContext, CredentialProvider } from './types.js';

export interface FakeCredentialProvider extends CredentialProvider {
  readonly calls: CredentialContext[];
  /** Set the next returned token, or null to simulate a provider failure. */
  setToken(token: string | null): void;
}

/**
 * Deterministic in-memory credential provider for tests. Not intended for
 * production use; it exists so the credential-provider boundary can be tested
 * without external services or real secrets.
 */
export function createFakeCredentialProvider(token = 'fake-test-token'): FakeCredentialProvider {
  let current: string | null = token;
  const calls: CredentialContext[] = [];
  return {
    calls,
    setToken(next: string | null): void {
      current = next;
    },
    getCredential(context: CredentialContext): { token: string } {
      calls.push({
        repository: { ...context.repository },
        branch: context.branch,
        operation: context.operation,
      });
      if (current === null || current.length === 0) {
        throw new Error('Fake credential provider has no token.');
      }
      return { token: current };
    },
  };
}
