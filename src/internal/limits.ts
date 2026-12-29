import { BridgeConfigError } from './errors.js';
import type { BridgeLimits } from '../types.js';

const MiB = 1024 * 1024;

export const DEFAULT_LIMITS: Readonly<BridgeLimits> = Object.freeze({
  maxBodyBytes: 16 * MiB,
  maxBlobBytes: 5 * MiB,
  maxTotalDecodedBytes: 10 * MiB,
  maxUpdateFiles: 100,
  maxPathBytes: 512,
  maxTreeEntries: 25_000,
  maxApiResponseBytes: 12 * MiB,
  requestTimeoutMs: 15_000,
});

const LIMIT_KEYS = Object.keys(DEFAULT_LIMITS) as (keyof BridgeLimits)[];

export function normalizeLimits(raw: unknown): BridgeLimits {
  if (raw === undefined) return { ...DEFAULT_LIMITS };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new BridgeConfigError('`limits` must be an object when provided.');
  }

  const record = raw as Record<string, unknown>;
  const result: BridgeLimits = { ...DEFAULT_LIMITS };

  for (const key of Object.keys(record)) {
    if (!LIMIT_KEYS.includes(key as keyof BridgeLimits)) {
      throw new BridgeConfigError('`limits` contains an unsupported option.');
    }
  }

  for (const key of LIMIT_KEYS) {
    const value = record[key];
    if (value === undefined) continue;
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value <= 0 ||
      !Number.isFinite(value)
    ) {
      throw new BridgeConfigError(`\`limits.${key}\` must be a positive safe integer.`);
    }
    (result as unknown as Record<string, number>)[key] = value;
  }

  return result;
}
