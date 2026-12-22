/**
 * @fileoverview Contract-version compatibility check (#1297).
 *
 * On the first SDK call, the contract's `query_version` entry point is read
 * and compared against the supported range declared in `package.json`
 * (`contractVersionRange`).  A version outside the range warns by default, or
 * throws when `versionCheck: 'throw'` is configured.  Set
 * `versionCheck: false` to disable the check entirely.
 *
 * @module version
 */

import type { rpc } from '@stellar/stellar-sdk';

/** Behaviour of the contract-version compatibility check. */
export type VersionCheckMode = 'warn' | 'throw' | false;

/** Result of a contract-version compatibility check. */
export interface VersionCheckResult {
  /** Version reported by the contract, or `null` when unavailable. */
  contractVersion: string | null;
  /** Whether the reported version is inside the supported range. */
  compatible: boolean;
  /** Human-readable explanation when `compatible` is false. */
  reason?: string;
}

/**
 * Supported contract-version range, declared in `package.json` as
 * `contractVersionRange` (a semver range string, e.g. `">=0.1.0 <1.0.0"`).
 * Falls back to `>=0.1.0 <1.0.0` when the field is absent.
 */
export const DEFAULT_CONTRACT_VERSION_RANGE = '>=0.1.0 <1.0.0';

/** Parse a dotted numeric version (`1.2.3`, optional leading `v`). */
function parseVersion(version: string): [number, number, number] | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/**
 * Check whether `version` satisfies a simple semver range of the form
 * `">=X.Y.Z <A.B.C"` (space-separated comparators, each `>=`, `>`, `<=`, `<`
 * or `=`).  Returns `false` for unparseable input.
 */
export function satisfiesRange(version: string, range: string): boolean {
  const parsed = parseVersion(version);
  if (!parsed) return false;
  const comparators = range.trim().split(/\s+/).filter(Boolean);
  if (comparators.length === 0) return true;
  for (const comparator of comparators) {
    const match = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(comparator);
    if (!match) return false;
    const bound = parseVersion(match[2]);
    if (!bound) return false;
    const cmp = compareVersions(parsed, bound);
    switch (match[1] ?? '=') {
      case '>=':
        if (cmp < 0) return false;
        break;
      case '>':
        if (cmp <= 0) return false;
        break;
      case '<=':
        if (cmp > 0) return false;
        break;
      case '<':
        if (cmp >= 0) return false;
        break;
      default:
        if (cmp !== 0) return false;
    }
  }
  return true;
}

/** Read the supported range from this package's `package.json`. */
export function getSupportedContractVersionRange(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require('../package.json') as { contractVersionRange?: string };
    return pkg.contractVersionRange ?? DEFAULT_CONTRACT_VERSION_RANGE;
  } catch {
    return DEFAULT_CONTRACT_VERSION_RANGE;
  }
}

/**
 * Read the contract's `query_version` entry point and compare it against the
 * supported range.  Never throws: RPC or decoding failures yield
 * `{ contractVersion: null, compatible: true }` so a missing entry point on an
 * old contract does not break callers.
 */
export async function checkContractVersion(
  provider: rpc.Server,
  contractId: string,
  range: string = getSupportedContractVersionRange(),
): Promise<VersionCheckResult> {
  try {
    const { Contract } = await import('@stellar/stellar-sdk');
    const { scValToNative } = await import('@stellar/stellar-sdk');
    const contract = new Contract(contractId);
    const op = contract.call('query_version');
    const sim = await provider.simulateTransaction(
      // Minimal simulation transaction is built by the caller's provider; use
      // the raw operation through a throwaway builder-free simulation call.
      op as any,
    );
    const retval = (sim as any)?.result?.retval;
    if (!retval) return { contractVersion: null, compatible: true };
    const native = scValToNative(retval);
    const version = String(native);
    const compatible = satisfiesRange(version, range);
    return compatible
      ? { contractVersion: version, compatible: true }
      : {
          contractVersion: version,
          compatible: false,
          reason: `contract version ${version} is outside supported range "${range}"`,
        };
  } catch {
    return { contractVersion: null, compatible: true };
  }
}
