#!/usr/bin/env node
/**
 * Diffs the contract's public surface against the hand-written TypeScript SDK
 * layer, so CI fails when the WASM spec and the SDK drift apart.
 *
 * The contract surface is read from `contracts/onboarding-bridge/src/lib.rs`
 * (the same source `stellar contract bindings typescript` derives its spec
 * from). The SDK surface is read from `sdk/src/bridge.ts`: every
 * `this.contract.call('<fn>', ...)` invocation must name a contract function,
 * and every contract function must be reachable from the SDK.
 *
 * Usage: node scripts/check-contract-bindings.js [--json]
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CONTRACT_PATH = path.join(ROOT, 'contracts', 'onboarding-bridge', 'src', 'lib.rs');
const BRIDGE_PATH = path.join(ROOT, 'sdk', 'src', 'bridge.ts');

/**
 * Public contract helpers that are not invocation entry points and therefore
 * have no SDK wrapper. Mirrors the allowlist in scripts/check_contract_spec.py.
 */
const IGNORED_CONTRACT_FNS = new Set([
  'new',
  'cancel_timelocked',
  'fund_crosschain_reserve',
  'initialize_with_wasm_hash',
  'query_crosschain_processed',
  'query_crosschain_reserve',
  'query_effective_fee',
  'query_fee_balance',
  'query_is_deactivated',
  'query_migrated_to',
  'query_user_deposit',
  'reclaim_timelocked',
  'safe_add',
  'safe_div',
  'safe_mul',
  'safe_sub',
  'unregister_meta_signer',
  'withdraw_crosschain_reserve',
]);

/** Contract functions the SDK intentionally does not wrap yet. */
const IGNORED_SDK_GAPS = new Set([]);

/** @returns {string[]} Sorted public contract function names. */
function extractContractFunctions(source) {
  const names = new Set();
  const re = /pub\s+fn\s+([a-z][a-z0-9_]*)\s*\(/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    names.add(match[1]);
  }
  return [...names].sort();
}

/** @returns {string[]} Sorted contract functions invoked by the SDK. */
function extractSdkCalls(source) {
  const names = new Set();
  const re = /contract\.call\(\s*['"]([a-z][a-z0-9_]*)['"]/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    names.add(match[1]);
  }
  return [...names].sort();
}

function main() {
  const contractSource = fs.readFileSync(CONTRACT_PATH, 'utf8');
  const bridgeSource = fs.readFileSync(BRIDGE_PATH, 'utf8');

  const contractFns = extractContractFunctions(contractSource).filter(
    (name) => !IGNORED_CONTRACT_FNS.has(name),
  );
  const sdkCalls = extractSdkCalls(bridgeSource);

  const contractSet = new Set(contractFns);
  const sdkSet = new Set(sdkCalls);

  const missingInSdk = contractFns.filter(
    (name) => !sdkSet.has(name) && !IGNORED_SDK_GAPS.has(name),
  );
  const unknownInSdk = sdkCalls.filter((name) => !contractSet.has(name));

  const report = { contractFns, sdkCalls, missingInSdk, unknownInSdk };

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    if (missingInSdk.length > 0) {
      console.error('Contract functions missing from the SDK:');
      console.error('  ' + missingInSdk.join('\n  '));
    }
    if (unknownInSdk.length > 0) {
      console.error('SDK calls not found in the contract spec:');
      console.error('  ' + unknownInSdk.join('\n  '));
    }
    if (missingInSdk.length === 0 && unknownInSdk.length === 0) {
      console.log(
        `Contract bindings OK: ${contractFns.length} contract functions covered by the SDK`,
      );
    }
  }

  if (missingInSdk.length > 0 || unknownInSdk.length > 0) {
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { extractContractFunctions, extractSdkCalls };
