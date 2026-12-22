#!/usr/bin/env node
/**
 * Testnet end-to-end smoke test (#1280): deploys the built WASM to testnet,
 * runs one plain fund and one timelocked flow through this SDK, checks the
 * balances on chain, then tears down. Run by .github/workflows/testnet-e2e.yml.
 *
 * Environment:
 *   E2E_SECRET_KEY   secret key of a funded throwaway testnet account (required)
 *   WASM_PATH        built contract (default ../target/wasm32v1-none/release/onboarding_bridge.wasm)
 *   RPC_URL          default https://soroban-testnet.stellar.org
 *
 * Needs the SDK build in dist/ (npm run build). Each run deploys fresh
 * contracts with a random salt, so runs never share state.
 *
 * Teardown: Stellar contracts can't be deleted. The run cancels the timelock
 * (refunding the deposit), withdraws the fees and leaves the contracts to
 * expire. The net amount of the plain fund (0.099 XLM) stays in the target
 * contract, which has no way to send it back.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const {
  Address, Asset, BASE_FEE, Contract, Keypair, Networks, Operation, TransactionBuilder,
  nativeToScVal, rpc, scValToNative,
} = require('@stellar/stellar-sdk');

const RPC_URL = process.env.RPC_URL || 'https://soroban-testnet.stellar.org';
const PASSPHRASE = Networks.TESTNET;
const WASM_PATH = process.env.WASM_PATH || resolve(here, '..', '..', 'target', 'wasm32v1-none', 'release', 'onboarding_bridge.wasm');
const FEE_BPS = 100; // 1%
const AMOUNT = 1_000_000n; // 0.1 XLM in stroops

const step = (message) => console.log(`\n== ${message}`);
function check(condition, message) {
  if (!condition) throw new Error(`check failed: ${message}`);
  console.log(`ok   ${message}`);
}

async function main() {
  if (!process.env.E2E_SECRET_KEY) {
    throw new Error('E2E_SECRET_KEY is not set: add a funded throwaway testnet key as the TESTNET_E2E_SECRET_KEY repository secret.');
  }
  const { OnboardingBridgeSDK } = require(resolve(here, '..', 'dist', 'index.js'));
  const source = Keypair.fromSecret(process.env.E2E_SECRET_KEY);
  const server = new rpc.Server(RPC_URL);
  const nativeAsset = Asset.native().contractId(PASSPHRASE);

  async function submit(operation, label) {
    const account = await server.getAccount(source.publicKey());
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
      .addOperation(operation)
      .setTimeout(60)
      .build();
    const prepared = await server.prepareTransaction(tx);
    prepared.sign(source);
    const sent = await server.sendTransaction(prepared);
    if (sent.status === 'ERROR') throw new Error(`${label}: send failed ${JSON.stringify(sent.errorResult)}`);
    const result = await server.pollTransaction(sent.hash, { attempts: 30 });
    if (result.status !== 'SUCCESS') throw new Error(`${label}: ${result.status} (${sent.hash})`);
    console.log(`     ${label}: ${sent.hash}`);
    return result;
  }

  async function simulate(contractId, method, ...args) {
    const account = await server.getAccount(source.publicKey());
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(60)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error}`);
    return scValToNative(sim.result.retval);
  }

  const balance = async (holder) => BigInt(await simulate(nativeAsset, 'balance', new Address(holder).toScVal()));

  async function confirmed(result, label) {
    check(result.status !== 'failed', `${label} submitted (${result.error ?? result.hash})`);
    const final = await server.pollTransaction(result.hash, { attempts: 30 });
    check(final.status === 'SUCCESS', `${label} confirmed (${final.status})`);
  }

  async function deployBridge(wasmHash, label) {
    const result = await submit(
      Operation.createCustomContract({
        address: Address.fromString(source.publicKey()),
        wasmHash,
        salt: randomBytes(32),
        constructorArgs: [
          Address.fromString(source.publicKey()).toScVal(), // admin
          Address.fromString(source.publicKey()).toScVal(), // fee collector
          nativeToScVal(FEE_BPS, { type: 'u32' }),
          nativeToScVal(null),
          nativeToScVal(wasmHash, { type: 'bytes' }),
        ],
      }),
      `deploy ${label}`,
    );
    return Address.fromScVal(result.returnValue).toString();
  }

  step(`setup on ${RPC_URL}`);
  try {
    await server.getAccount(source.publicKey());
  } catch {
    throw new Error(`throwaway account ${source.publicKey()} does not exist on testnet: fund it (e.g. with friendbot) and store its secret as TESTNET_E2E_SECRET_KEY`);
  }
  const xlm = await balance(source.publicKey());
  check(xlm > 50_000_000n, `throwaway account ${source.publicKey()} is funded (${xlm} stroops)`);

  step('deploy');
  const wasm = readFileSync(WASM_PATH);
  const wasmHash = createHash('sha256').update(wasm).digest();
  await submit(Operation.uploadContractWasm({ wasm }), 'upload wasm');
  const bridgeId = await deployBridge(wasmHash, 'bridge');
  // A second instance only serves as a C-address to fund.
  const targetId = await deployBridge(wasmHash, 'target C-address');
  console.log(`     bridge ${bridgeId}\n     target ${targetId}`);

  const sdk = new OnboardingBridgeSDK({ contractId: bridgeId, rpcUrl: RPC_URL, networkPassphrase: PASSPHRASE });
  await confirmed(await sdk.addAsset(nativeAsset, source), 'addAsset(native XLM)');

  step('fund flow: fundCAddress');
  const fee = (AMOUNT * BigInt(FEE_BPS)) / 10_000n;
  await confirmed(
    await sdk.fundCAddress({ source: source.publicKey(), target: targetId, asset: nativeAsset, amount: AMOUNT.toString() }, source),
    'fundCAddress',
  );
  check((await balance(targetId)) === AMOUNT - fee, `target holds the net amount ${AMOUNT - fee}`);
  check((await balance(bridgeId)) === fee, `bridge holds the fee ${fee}`);

  step('timelocked flow: fundCAddressTimelockedAndWait, queryTimelocked');
  const releaseTime = Math.floor(Date.now() / 1000) + 3_600;
  const locked = await sdk.fundCAddressTimelockedAndWait(
    { source: source.publicKey(), target: targetId, asset: nativeAsset, amount: AMOUNT.toString(), releaseTime },
    source,
  );
  check(locked.status === 'success', `fundCAddressTimelockedAndWait confirmed (${locked.error ?? locked.hash})`);
  const entry = await sdk.queryTimelocked(locked.timelockId);
  check(entry !== null, `queryTimelocked(${locked.timelockId}) finds the entry`);
  check(entry.target === targetId && entry.amount === AMOUNT.toString() && entry.claimed === false,
    'the entry has the target and the amount, and is unclaimed');
  check(Number(entry.releaseTime) === releaseTime, 'the entry has the requested release time');
  check((await balance(bridgeId)) === fee + AMOUNT, 'the bridge escrows the timelocked amount');

  step('teardown');
  // The target is a contract without account logic, so it can't authorize a
  // claim; the depositor cancels before release instead, which refunds it.
  const before = await balance(source.publicKey());
  await submit(new Contract(bridgeId).call('cancel_timelocked', nativeToScVal(locked.timelockId, { type: 'u64' })), 'cancel_timelocked');
  check((await balance(bridgeId)) === fee, 'cancel returned the escrowed amount');
  check((await balance(source.publicKey())) > before, 'the depositor got the refund');
  await confirmed(await sdk.withdrawFees({ asset: nativeAsset, amount: fee.toString() }, source), 'withdrawFees');
  check((await balance(bridgeId)) === 0n, 'the bridge is empty after withdrawing fees');

  console.log('\ntestnet e2e: all checks passed');
}

main().catch((error) => {
  console.error(`\ntestnet e2e FAILED: ${error instanceof Error ? error.message : JSON.stringify(error)}`);
  process.exit(1);
});
