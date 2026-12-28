/**
 * @fileoverview C-Address Onboarding Bridge SDK — public entry point.
 *
 * This package provides a TypeScript/JavaScript SDK for the Onboarding Bridge
 * Soroban smart contract on Stellar. It handles transaction building, signing,
 * submission, and automatic retries so callers only need to supply their
 * Keypair and intent.
 *
 * ## Quick start
 *
 * ```ts
 * import { OnboardingBridgeSDK, OffRampIntegration } from '@stellar/c-address-onboarding-bridge-sdk';
 * import { Keypair, Networks } from '@stellar/stellar-sdk';
 *
 * const sdk = new OnboardingBridgeSDK({
 *   contractId: 'CA...',
 *   rpcUrl: 'https://soroban-testnet.stellar.org',
 *   networkPassphrase: Networks.TESTNET,
 * });
 *
 * const result = await sdk.fundCAddress(
 *   { source: keypair.publicKey(), target: 'CC...', asset: 'CD...', amount: '1000000' },
 *   keypair,
 * );
 * ```
 *
 * ## Exports
 *
 * | Export | Description |
 * |---|---|
 * | {@link OnboardingBridgeSDK} | Main SDK class — wraps all contract calls |
 * | {@link OffRampIntegration} | Moonpay / Transak / Ramp / Banxa URL builder + CEX memo helpers |
 * | {@link CachedContractClient} | Contract client wrapper with read caching |
 * | {@link InMemoryCache} | Default in-memory cache provider |
 * | {@link EventSubscriber} | Subscribes to bridge contract events |
 * | `assertAccountAddress` | Validates a G-address; throws on invalid input |
 * | `assertAddress` | Validates a G-address or C-address; throws on invalid input |
 * | `assertContractAddress` | Validates a C-address; throws on invalid input |
 * | `assertRelayerPubkey` | Validates a relayer public key; throws on invalid input |
 * | `toScVals` | Converts typed args into Soroban `scVal`s |
 * | `buildSimulationTx` | Builds a transaction for simulation of arbitrary contract calls |
 * | `withTransactionHooks` | Wraps a transaction function with observability hooks |
 * | `withRpcHook` | Wraps an RPC call with observability hooks |
 * | `withRetry` | Low-level retry wrapper for arbitrary async functions |
 * | `withRpcRetry` | Wraps an `rpc.Server` with automatic retries |
 * | `isRetryableRpcError` | Classifies an error as transient (worth retrying) |
 * | `computeBackoffDelay` | Computes exponential backoff delay with optional jitter |
 * | `VIEW_RETRY_POLICY` | Default retry policy for idempotent read calls |
 * | `STATE_CHANGING_RETRY_POLICY` | Conservative retry policy for write calls |
 * | `BATCH_TX_LIMIT` | Maximum targets per batch funding transaction |
 * | `BASE_RESERVE_STROOPS` | Stellar base reserve used to derive minimum balances |
 *
 * All types are also re-exported; import them directly:
 *
 * ```ts
 * import type { BridgeConfig, FundCOptions, TransactionResult } from '@stellar/c-address-onboarding-bridge-sdk';
 * ```
 *
 * @module index
 * @packageDocumentation
 */

export {
  OnboardingBridgeSDK,
  BATCH_TX_LIMIT,
  BASE_RESERVE_STROOPS,
  computeCommitmentHash,
  computeMetaFundPayload,
  signMetaFund,
} from './bridge';
export type { CommitmentHashOptions, SignedMetaFund } from './bridge';
export { OffRampIntegration } from './offramp';
export {
  assertAccountAddress,
  assertAddress,
  assertContractAddress,
  assertRelayerPubkey,
  assertSingleHopSwapRoute,
} from './validate';
export { CachedContractClient } from './cachedBridge';
export type { CacheOptions, CacheKey } from './cachedBridge';
export { InMemoryCache } from './cache';
export type { ICacheProvider, InMemoryCacheOptions } from './cache';
export { toScVals, buildSimulationTx } from './encoding';
export type { TypedArg } from './encoding';
export { BridgeErrorCode, parseContractError } from './errors';
export {
  withRetry,
  withRpcRetry,
  isRetryableRpcError,
  computeBackoffDelay,
  VIEW_RETRY_POLICY,
  STATE_CHANGING_RETRY_POLICY,
} from './retry';
export type {
  RetryOptions,
  RpcRetryOptions,
  RetryAttempt,
  RetryLogger,
  RetryableClassifier,
} from './retry';

// Issue #214: Observability hooks + OpenTelemetry integration
export {
  ConsoleLogger,
  createOpenTelemetryHooks,
  composeHooks,
  bigintReplacer,
  withTransactionHooks,
  withRpcHook,
} from './observability';
export type { ObservabilityHooks, OpenTelemetryHooksOptions } from './observability';

// #1287: cancellation
export { AbortError, isAbortError } from './abort';
export type { WaitOptions } from './abort';
// #1289: fee bumps
export { buildFeeBump, minFeeBumpFee, FeeBumpError } from './feeBump';
export type { FeeBumpSponsor } from './feeBump';
// #1290: network presets
export { NETWORKS, getNetwork, NetworkConfigError } from './networks';
export type { NetworkBridgeConfig, NetworkName, NetworkOverrides, NetworkPreset } from './networks';

// Issue #57: Event subscription
export { EventSubscriber, eventsIterator } from './events';
export type { EventsIteratorFilter, EventsIteratorOptions } from './events';
export type {
  BridgeEventName,
  BridgeEventPayload,
  BridgeEventCallback,
  BridgeEventMap,
  EventSubscriberConfig,
  Unsubscribe,
  CAddressFundedEvent,
  FeesWithdrawnEvent,
  AdminProposedEvent,
  AdminTransferredEvent,
  FeeCollectorTransferProposedEvent,
  FeeCollectorTransferredEvent,
  MetaFundExecutedEvent,
  GenericBridgeEvent,
} from './events';

// Issue #58: Cost estimation
export type { CostEstimate } from './types';

// #1291: per-chunk outcome of batchFundCAddresses
export { batchChunkCount, summarizeBatchChunks } from './batch';
export type { BatchChunkSummary } from './batch';

// #1292: typed memos that respect Stellar's limits
export {
  fitMemo,
  toStellarMemo,
  fromStellarMemo,
  cexDepositMemo,
  decodeCexDepositMemo,
  MemoError,
  MEMO_TEXT_MAX_BYTES,
  MEMO_ID_MAX,
  MEMO_HASH_BYTES,
} from './memo';
export type { FittedMemo, MemoErrorCode, MemoInput, MemoKind } from './memo';

// #1286: signing core only; wallet adapters are separate entry points
// ('./signers/freighter', './signers/xbull', './signers/lobstr', './signers/mock')
export { keypairSigner, signTransactionWith, SignerError } from './signers';
export type { Signer, SignerErrorCode, SignTransactionOptions } from './signers';

export * from './types';
