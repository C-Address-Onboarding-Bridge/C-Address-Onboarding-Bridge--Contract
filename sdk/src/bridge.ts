/**
 * @fileoverview Main SDK class for the C-Address Onboarding Bridge contract.
 *
 * {@link OnboardingBridgeSDK} wraps every public contract function in a
 * TypeScript method that handles account lookup, transaction building,
 * simulation, signing, submission, and automatic RPC retries.
 *
 * @module bridge
 */

import {
  BridgeConfig,
  FundCOptions,
  FundCAddressWithReferralOptions,
  FundCTimelockedOptions,
  BatchFundCOptions,
  BatchProgressCallback,
  CommitFundOptions,
  RevealFundOptions,
  CommitmentEntry,
  LoyaltyToken,
  FeeTier,
  WithdrawFeesOptions,
  UpgradeOptions,
  ScheduleUpgradeOptions,
  ExecuteUpgradeOptions,
  CancelUpgradeOptions,
  PendingUpgrade,
  PendingTransfer,
  ExecuteMetaFundOptions,
  MetaFundParams,
  ReclaimTokensOptions,
  TransactionResult,
  ConfirmedTransactionResult,
  CrossChainFundOptions,
  RelayerManagementOptions,
  FundCAddressWithSwapOptions,
  PaginatedResult,
  PaginationOptions,
  CostEstimate,
  TimelockEntry,
  CalculatedFee,
  EffectiveFee,
  TtlConfig,
  CrosschainReserveOptions,
} from './types';
import {
  type ObservabilityHooks,
  withTransactionHooks,
  withRpcHook,
  fireRpcCall,
} from './observability';
import { BridgeErrorCode, parseContractError } from './errors';

/**
 * Derives the optional `errorCode`/`errorName` fields of {@link TransactionResult}
 * from a caught exception, by parsing its message for a Soroban
 * `Error(Contract, #N)` code via {@link parseContractError}. Returns `{}`
 * (no fields) when the message doesn't contain a recognizable contract error
 * code, so it's safe to spread into every mutating method's catch-block
 * result unconditionally.
 */
function errorResultFields(error: any): { errorCode?: number; errorName?: string } {
  const parsed = parseContractError(error?.message);
  return parsed ? { errorCode: parsed.code, errorName: parsed.name } : {};
}

/**
 * Idempotency key for a submit helper: the SHA-256 hash of the signed
 * transaction envelope, i.e. the transaction hash the network will assign.
 *
 * Because the key is derived from the transaction itself, a retried call that
 * re-signs the *same* transaction produces the same key and can be matched
 * against an already-landed transaction instead of being resubmitted.
 *
 * Limits: the key is only stable while the transaction is byte-identical. A
 * rebuilt transaction (new sequence number, fee, or timeout) yields a new key
 * and is treated as a fresh submission. Keys are not persisted across
 * processes; the network lookup is the source of truth.
 */
export function idempotencyKeyFor(tx: { hash(): Buffer | string }): string {
  const h = tx.hash();
  return typeof h === 'string' ? h : h.toString('hex');
}

/**
 * Maximum number of `(target, amount)` pairs that can be included in a single
 * `batch_fund_c_address` contract call.  Matches the `MAX_BATCH_SIZE` constant
 * enforced on-chain (100).
 *
 * When {@link OnboardingBridgeSDK.batchFundCAddresses} is called with more
 * entries than this limit, it automatically splits the list into chunks of this
 * size and submits one transaction per chunk.
 */
export const BATCH_TX_LIMIT = 100;

/**
 * Stellar's default base reserve, in stroops (0.5 XLM).
 *
 * An account's minimum balance is `(2 + numSubentries) * baseReserve`: two
 * reserves for the account itself plus one for every subentry (trustline,
 * offer, data entry, or signer). Override per-instance with
 * `BridgeConfig.baseReserveStroops` if the network uses a different value.
 */
export const BASE_RESERVE_STROOPS = 5_000_000;
import {
  assertAccountAddress,
  assertAddress,
  assertContractAddress,
  assertRelayerPubkey,
  assertSingleHopSwapRoute,
} from './validate';
import { withRpcRetry } from './retry';
// #1287 cancellation, #1289 fee bumps, #1290 network presets
import { rewrapRpcRetry } from './retry';
import { abortableDelay, abortableProvider, scopedView, throwIfAborted, type WaitOptions } from './abort';
import { sponsoringProvider, toSponsor } from './feeBump';
import { resolveBridgeConfig, type NetworkBridgeConfig } from './networks';
import { toScVals, buildSimulationTx as buildSharedSimTx } from './encoding';
import {
  rpc,
  Contract,
  xdr,
  Address,
  Account,
  Keypair,
  nativeToScVal,
  scValToNative,
  TransactionBuilder,
  BASE_FEE,
  hash as sha256Hash,
} from '@stellar/stellar-sdk';
import { Buffer } from 'buffer';

/**
 * Inputs to {@link computeCommitmentHash}: everything the contract binds into
 * a `commit_fund` commitment, so a commitment cannot be replayed on another
 * contract, network, account pair, asset or amount.
 */
export interface CommitmentHashOptions {
  contractId: string;
  networkPassphrase: string;
  source: string;
  target: string;
  asset: string;
  amount: string | number | bigint;
  nonce: string | number | bigint;
}

/**
 * Compute the `amountHash` for {@link OnboardingBridgeSDK.commitFund}, exactly
 * as the contract recomputes it in `reveal_fund`: SHA-256 over the domain tag
 * `onboarding_bridge_commitment_v1`, the contract ID, the network ID, source,
 * target, asset, the amount as a big-endian i128 and the nonce as a big-endian u64.
 *
 * @param options - The commitment inputs. Keep `nonce` secret until reveal.
 * @returns The 32-byte hash as 64 lowercase hex characters.
 * @throws {Error} If `amount` is not a positive i128 or `nonce` is not a u64.
 */
export function computeCommitmentHash(options: CommitmentHashOptions): string {
  const amount = BigInt(options.amount);
  const nonce = BigInt(options.nonce);
  if (amount <= 0n || amount > (1n << 127n) - 1n) throw new Error('amount must fit a positive i128');
  if (nonce < 0n || nonce > (1n << 64n) - 1n) throw new Error('nonce must fit a u64');
  const amountBytes = Buffer.alloc(16);
  amountBytes.writeBigUInt64BE(amount >> 64n, 0);
  amountBytes.writeBigUInt64BE(amount & ((1n << 64n) - 1n), 8);
  const nonceBytes = Buffer.alloc(8);
  nonceBytes.writeBigUInt64BE(nonce);
  const networkId = sha256Hash(Buffer.from(options.networkPassphrase));
  return Buffer.from(sha256Hash(Buffer.concat([
    Buffer.from('onboarding_bridge_commitment_v1'),
    Buffer.from(options.contractId),
    networkId,
    Buffer.from(options.source),
    Buffer.from(options.target),
    Buffer.from(options.asset),
    amountBytes,
    nonceBytes,
  ]))).toString('hex');
}

/** Reproduce the contract's stable Receipt event id for a funding call. */
export function computeReceiptId(options: {
  ledgerSequence: number;
  source: string;
  target: string;
  amount: string | number | bigint;
  nonce?: string | number | bigint;
}): string {
  const amount = BigInt(options.amount);
  const nonce = BigInt(options.nonce ?? 0);
  if (amount < -(1n << 127n) || amount > (1n << 127n) - 1n) throw new Error('amount must fit i128');
  const amountBytes = Buffer.alloc(16); amountBytes.writeBigInt64BE(amount >> 64n, 0); amountBytes.writeBigUInt64BE(amount & MAX_U64, 8);
  const seq = Buffer.alloc(4); seq.writeUInt32BE(options.ledgerSequence >>> 0);
  const nonceBytes = Buffer.alloc(8); nonceBytes.writeBigUInt64BE(nonce);
  return sha256(Buffer.concat([Buffer.from('onboarding_bridge_receipt_v1'), seq, Buffer.from(options.source), Buffer.from(options.target), amountBytes, nonceBytes])).toString('hex');
}

const MAX_I128 = (1n << 127n) - 1n;
const MAX_U64 = (1n << 64n) - 1n;

function sha256(data: Buffer | Uint8Array | string): Buffer {
  return Buffer.from(sha256Hash(data instanceof Buffer ? data : typeof data === 'string' ? Buffer.from(data) : Buffer.from(data)));
}

/**
 * Compute the 32-byte payload hash that `execute_meta_fund` verifies.
 *
 * Mirrors the contract byte-for-byte:
 *
 * ```text
 * sha256("meta_fund" || network_id || sha256(contract_strkey) ||
 *        sha256(source_strkey) || sha256(target_strkey) || sha256(asset_strkey) ||
 *        amount_be16 || nonce_be8 || deadline_be8)
 * ```
 *
 * `params.networkId` must be the hex SHA-256 of the network passphrase
 * (what `env.ledger().network_id()` returns on-chain).
 *
 * @param params     - The meta-fund parameters the user is signing.
 * @param contractId - The bridge contract's C-address.
 * @returns The 32-byte payload hash.
 */
export function computeMetaFundPayload(params: MetaFundParams, contractId: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(params.networkId ?? '')) {
    throw new Error('networkId must be a 32-byte hex string');
  }
  const amount = BigInt(params.amount);
  const nonce = BigInt(params.nonce);
  const deadline = BigInt(params.deadline);
  if (amount <= 0n || amount > MAX_I128) throw new Error('amount must fit a positive i128');
  if (nonce < 0n || nonce > MAX_U64) throw new Error('nonce must fit a u64');
  if (deadline < 0n || deadline > MAX_U64) throw new Error('deadline must fit a u64');

  const amountBytes = Buffer.alloc(16);
  amountBytes.writeBigUInt64BE(amount >> 64n, 0);
  amountBytes.writeBigUInt64BE(amount & MAX_U64, 8);
  const nonceBytes = Buffer.alloc(8);
  nonceBytes.writeBigUInt64BE(nonce);
  const deadlineBytes = Buffer.alloc(8);
  deadlineBytes.writeBigUInt64BE(deadline);

  return sha256(Buffer.concat([
    Buffer.from('meta_fund'),
    Buffer.from(params.networkId, 'hex'),
    sha256(contractId),
    sha256(params.source),
    sha256(params.target),
    sha256(params.asset),
    amountBytes,
    nonceBytes,
    deadlineBytes,
  ]));
}

/** Result of {@link signMetaFund}; spread it into `executeMetaFund` options. */
export interface SignedMetaFund {
  /** Hex of the 32-byte payload hash that was signed. */
  payloadHash: string;
  /** Hex of the signer's 32-byte Ed25519 public key. */
  pubkey: string;
  /** Hex of the 64-byte Ed25519 signature. */
  signature: string;
}

/**
 * Sign a meta-fund request with the source's Ed25519 key.
 *
 * The returned `pubkey` must already be registered for `params.source`
 * via {@link OnboardingBridgeSDK.registerMetaSigner}, or the contract rejects
 * the call with `MetaTxPubkeySourceMismatch`.
 *
 * @example
 * ```ts
 * const { pubkey, signature } = signMetaFund(params, contractId, userKeypair);
 * await sdk.executeMetaFund({ params, pubkey, signature }, relayerKeypair);
 * ```
 */
export function signMetaFund(
  params: MetaFundParams,
  contractId: string,
  keypair: Keypair,
): SignedMetaFund {
  const payloadHash = computeMetaFundPayload(params, contractId);
  return {
    payloadHash: payloadHash.toString('hex'),
    pubkey: Buffer.from(keypair.rawPublicKey()).toString('hex'),
    signature: Buffer.from(keypair.sign(payloadHash)).toString('hex'),
  };
}

// #1291: per-chunk progress for batchFundCAddresses.
import { batchChunkProgress } from './batch';

/**
 * TypeScript SDK for the C-Address Onboarding Bridge Soroban contract.
 *
 * Provides typed wrappers around every contract function.  Mutating methods
 * return a {@link TransactionResult} and never throw — errors are surfaced
 * through `result.status === 'failed'`.  Read-only query methods throw on
 * RPC or contract error so you can use standard `try/catch` patterns.
 *
 * All RPC calls are automatically retried on transient network failures using
 * exponential backoff with full jitter (see {@link withRpcRetry}).  The retry
 * policy is configurable via `BridgeConfig.retry`.
 *
 * @example
 * ```ts
 * import { OnboardingBridgeSDK } from '@stellar/c-address-onboarding-bridge-sdk';
 * import { Keypair, Networks } from '@stellar/stellar-sdk';
 *
 * const sdk = new OnboardingBridgeSDK({
 *   contractId: 'CA...',
 *   rpcUrl: 'https://soroban-testnet.stellar.org',
 *   networkPassphrase: Networks.TESTNET,
 * });
 *
 * const keypair = Keypair.fromSecret(process.env.SECRET!);
 * const result = await sdk.fundCAddress(
 *   { source: keypair.publicKey(), target: 'CC...', asset: 'CD...', amount: '1000000' },
 *   keypair,
 * );
 * if (result.status === 'failed') console.error(result.error);
 * ```
 */
export class OnboardingBridgeSDK {
  private config: BridgeConfig;
  private contract: Contract;
  private provider: rpc.Server;
  private networkPassphrase: string;
  private hooks: ObservabilityHooks | undefined;
  /** Set only on a {@link OnboardingBridgeSDK.withSignal} view (#1287). */
  declare private abortSignal?: AbortSignal;

  /**
   * Create a new SDK instance.
   *
   * Validates `config.contractId` immediately and throws if it is not a valid
   * Stellar C-address.  No network call is made during construction.
   *
   * @param config - SDK configuration: contract ID, RPC URL, network passphrase,
   *                 and optional timeout / retry settings.
   *
   * @throws {Error} If `config.contractId` is not a valid contract address.
   *
   * @example
   * ```ts
   * const sdk = new OnboardingBridgeSDK({
   *   contractId: 'CA...',
   *   rpcUrl: 'https://soroban-testnet.stellar.org',
   *   networkPassphrase: Networks.TESTNET,
   *   retry: { maxRetries: 5 },
   * });
   * ```
   */
  constructor(input: BridgeConfig | NetworkBridgeConfig) {
    const config = resolveBridgeConfig(input);
    assertContractAddress(config.contractId, 'contractId');
    this.config = config;
    this.contract = new Contract(config.contractId);
    // Wrap the provider so every RPC call automatically retries transient
    // failures (network/timeout/rate-limit) with exponential backoff + jitter.
    // Reads use an aggressive policy; writes use a conservative one (see retry.ts).
    this.provider = withRpcRetry(
      new rpc.Server(config.rpcUrl, { ...config.rpcOptions, allowHttp: config.allowHttp ?? config.rpcOptions?.allowHttp }),
      config.retry,
    );
    this.networkPassphrase = config.networkPassphrase;
    this.hooks = config.hooks;
  }

  /**
   * Fund a single C-address from a source G-address.
   *
   * Transfers `options.amount` of `options.asset` from `source` into the
   * bridge contract, deducts the protocol fee, and forwards the net amount to
   * `target`.  The source account must authorise the token transfer — this is
   * handled automatically by Soroban's `require_auth` mechanism when the
   * transaction is signed with `sourceKeypair`.
   *
   * @param options      - Transfer parameters: source, target, asset, amount.
   * @param sourceKeypair - Keypair of the source account.  Used to sign the
   *                        transaction.  Must correspond to `options.source`.
   *
   * @returns A {@link TransactionResult} with `status: 'pending'` on successful
   *          submission, or `status: 'failed'` with an `error` message.
   *          Poll `rpc.Server.getTransaction(result.hash)` to confirm
   *          finality before showing success to the user.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   *
   * @example
   * ```ts
   * const result = await sdk.fundCAddress(
   *   {
   *     source: keypair.publicKey(),
   *     target: 'CC...',
   *     asset:  'CD...usdc',
   *     amount: '10000000', // 1 USDC (7 decimal places)
   *   },
   *   keypair,
   * );
   *
   * if (result.status === 'failed') {
   *   console.error('Transfer failed:', result.error);
   * } else {
   *   console.log('Submitted tx:', result.hash);
   * }
   * ```
   */
  async fundCAddress(
    options: FundCOptions,
    sourceKeypair: Keypair,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'fundCAddress',
      { source: options.source, target: options.target, asset: options.asset, amount: options.amount, nonce: options.nonce, deadline: options.deadline },
      async () => {
        try {
          assertAccountAddress(options.source, 'source');
          assertContractAddress(options.target, 'target');
          assertContractAddress(options.asset, 'asset');
          const sourceAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: options.source },
            () => this.provider.getAccount(options.source),
          );

          const nonceScVal = options.nonce === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(BigInt(options.nonce), { type: 'u64' });
          const deadlineScVal = options.deadline === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(BigInt(options.deadline), { type: 'u64' });

          const tx = new TransactionBuilder(sourceAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'fund_c_address',
                ...toScVals([
                  new Address(options.source),
                  new Address(options.target),
                  new Address(options.asset),
                  { value: BigInt(options.amount), type: 'i128' },
                ]),
                nonceScVal,
                deadlineScVal,
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'fund_c_address' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(sourceKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'fund_c_address' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Fund a C-address like {@link OnboardingBridgeSDK.fundCAddress}, paying a
   * share of the protocol fee to `options.referrer` in the same transaction.
   * The share is set by {@link OnboardingBridgeSDK.setReferralRate}.
   *
   * @param options - Funding parameters plus the optional `referrer`.
   * @param sourceKeypair - Signs the transaction as the source account.
   * @returns The submission result; errors are returned as `status: 'failed'`.
   */
  async fundCAddressWithReferral(
    options: FundCAddressWithReferralOptions,
    sourceKeypair: Keypair,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'fundCAddressWithReferral',
      {
        source: options.source,
        target: options.target,
        asset: options.asset,
        amount: options.amount,
        referrer: options.referrer,
        nonce: options.nonce,
        deadline: options.deadline,
      },
      async () => {
        try {
          assertAccountAddress(options.source, 'source');
          assertContractAddress(options.target, 'target');
          assertContractAddress(options.asset, 'asset');
          if (options.referrer) {
            assertAccountAddress(options.referrer, 'referrer');
          }

          const sourceAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: options.source },
            () => this.provider.getAccount(options.source),
          );

          const referrerScVal = options.referrer === undefined
            ? xdr.ScVal.scvVoid()
            : new Address(options.referrer).toScVal();
          const nonceScVal = options.nonce === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(BigInt(options.nonce), { type: 'u64' });
          const deadlineScVal = options.deadline === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(BigInt(options.deadline), { type: 'u64' });

          const tx = new TransactionBuilder(sourceAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'fund_c_address_with_referral',
                ...toScVals([
                  new Address(options.source),
                  new Address(options.target),
                  new Address(options.asset),
                  { value: BigInt(options.amount), type: 'i128' },
                ]),
                referrerScVal,
                nonceScVal,
                deadlineScVal,
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'fund_c_address_with_referral' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(sourceKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'fund_c_address_with_referral' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Store a blinded funding commitment (`commit_fund`) without revealing the
   * amount, so front-runners cannot see it. Reveal it later with
   * {@link OnboardingBridgeSDK.revealFund} using the same amount and nonce.
   *
   * @param options - Source, target, asset, the {@link computeCommitmentHash}
   *   result and the reveal deadline.
   * @param sourceKeypair - Signs the transaction as the source account.
   * @returns The submission result. Use {@link OnboardingBridgeSDK.commitFundAndWait}
   *   to get the commitment ID.
   */
  async commitFund(
    options: CommitFundOptions,
    sourceKeypair: Keypair,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'commitFund',
      { source: options.source, target: options.target, asset: options.asset, deadline: options.deadline },
      async () => {
        try {
          assertAccountAddress(options.source, 'source');
          assertContractAddress(options.target, 'target');
          assertContractAddress(options.asset, 'asset');

          const sourceAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: options.source },
            () => this.provider.getAccount(options.source),
          );

          const tx = new TransactionBuilder(sourceAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'commit_fund',
                new Address(options.source).toScVal(),
                new Address(options.target).toScVal(),
                new Address(options.asset).toScVal(),
                xdr.ScVal.scvBytes(Buffer.from(options.amountHash.replace(/^0x/, ''), 'hex')),
                nativeToScVal(BigInt(options.deadline), { type: 'u64' }),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'commit_fund' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(sourceKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'commit_fund' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Submit a commitment and wait until the network confirms it.
   *
   * Unlike {@link commitFund}, this method returns the commitment ID decoded
   * from the confirmed transaction's return value.
   */
  async commitFundAndWait(
    options: CommitFundOptions,
    sourceKeypair: Keypair,
    waitOptions: WaitOptions = {},
  ): Promise<ConfirmedTransactionResult<{ commitmentId: bigint }>> {
    const sdk = this.forWait(waitOptions);
    if (sdk !== this) return sdk.commitFundAndWait(options, sourceKeypair);
    const result = await this.commitFund(options, sourceKeypair);
    return this.waitForContractReturnValue(result, 'commitFund', (returnValue) => ({
      commitmentId: this.decodeU64ReturnValue(returnValue),
    }));
  }

  /**
   * Execute a committed transfer (`reveal_fund`) after the minimum delay. The
   * contract recomputes the commitment hash from these values and refuses any
   * mismatch.
   *
   * @param options - The commitment ID and the original funding values and nonce.
   * @param sourceKeypair - Signs the transaction as the source account.
   * @returns The submission result; errors are returned as `status: 'failed'`.
   */
  async revealFund(
    options: RevealFundOptions,
    sourceKeypair: Keypair,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'revealFund',
      { commitmentId: options.commitmentId, source: options.source, target: options.target, asset: options.asset, amount: options.amount },
      async () => {
        try {
          assertAccountAddress(options.source, 'source');
          assertContractAddress(options.target, 'target');
          assertContractAddress(options.asset, 'asset');

          const sourceAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: options.source },
            () => this.provider.getAccount(options.source),
          );

          const tx = new TransactionBuilder(sourceAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'reveal_fund',
                nativeToScVal(BigInt(options.commitmentId), { type: 'u64' }),
                new Address(options.source).toScVal(),
                new Address(options.target).toScVal(),
                new Address(options.asset).toScVal(),
                nativeToScVal(BigInt(options.amount), { type: 'i128' }),
                nativeToScVal(BigInt(options.nonce), { type: 'u64' }),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'reveal_fund' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(sourceKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'reveal_fund' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Cancel an unrevealed commitment and remove its persistent entry.
   *
   * Calls `cancel_commitment(commitment_id: u64)`. Only the commitment's
   * `source` can cancel (the contract calls `source.require_auth()`), so
   * `sourceKeypair` must be that account. Cancelling is allowed after the
   * reveal deadline, which is how an expired (`CommitmentExpired`) commitment
   * gets cleaned up.
   *
   * Contract errors: `CommitmentNotFound` (#30) if the id does not exist,
   * `CommitmentAlreadyRevealed` (#31) if it was already revealed.
   *
   * @param commitmentId  - ID returned by {@link commitFundAndWait}.
   * @param sourceKeypair - Keypair of the account that created the commitment.
   */
  async cancelCommitment(
    commitmentId: string | number | bigint,
    sourceKeypair: Keypair,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'cancelCommitment',
      { commitmentId },
      async () => {
        try {
          const id = BigInt(commitmentId);
          if (id < 0n || id > MAX_U64) throw new Error('commitmentId must fit a u64');

          const sourceAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: sourceKeypair.publicKey() },
            () => this.provider.getAccount(sourceKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(sourceAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'cancel_commitment',
                nativeToScVal(id, { type: 'u64' }),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'cancel_commitment' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(sourceKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'cancel_commitment' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Create a timelocked funding entry for a C-address.
   *
   * Transfers `options.amount` of `options.asset` from `source` into the bridge
   * contract immediately. The `target` can later call {@link claimTimelocked}
   * once `releaseTime` has passed.
   */
  async fundCAddressTimelocked(
    options: FundCTimelockedOptions,
    sourceKeypair: Keypair,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'fundCAddressTimelocked',
      {
        source: options.source,
        target: options.target,
        asset: options.asset,
        amount: options.amount,
        releaseTime: options.releaseTime,
        cliffTime: options.cliffTime ?? 0,
        nonce: options.nonce,
        deadline: options.deadline,
      },
      async () => {
        try {
          assertAccountAddress(options.source, 'source');
          assertContractAddress(options.target, 'target');
          assertContractAddress(options.asset, 'asset');

          const sourceAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: options.source },
            () => this.provider.getAccount(options.source),
          );

          const nonceScVal = options.nonce === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(BigInt(options.nonce), { type: 'u64' });
          const deadlineScVal = options.deadline === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(BigInt(options.deadline), { type: 'u64' });

          const tx = new TransactionBuilder(sourceAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'fund_c_address_timelocked',
                new Address(options.source).toScVal(),
                new Address(options.target).toScVal(),
                new Address(options.asset).toScVal(),
                nativeToScVal(BigInt(options.amount), { type: 'i128' }),
                nativeToScVal(BigInt(options.releaseTime), { type: 'u64' }),
                nativeToScVal(BigInt(options.cliffTime ?? 0), { type: 'u64' }),
                nonceScVal,
                deadlineScVal,
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'fund_c_address_timelocked' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(sourceKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'fund_c_address_timelocked' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Submit timelocked funding and wait for confirmation.
   *
   * Unlike {@link fundCAddressTimelocked}, this method returns the timelock ID
   * decoded from the confirmed transaction's return value.
   */
  async fundCAddressTimelockedAndWait(
    options: FundCTimelockedOptions,
    sourceKeypair: Keypair,
    waitOptions: WaitOptions = {},
  ): Promise<ConfirmedTransactionResult<{ timelockId: bigint }>> {
    const sdk = this.forWait(waitOptions);
    if (sdk !== this) return sdk.fundCAddressTimelockedAndWait(options, sourceKeypair);
    const result = await this.fundCAddressTimelocked(options, sourceKeypair);
    return this.waitForContractReturnValue(result, 'fundCAddressTimelocked', (returnValue) => ({
      timelockId: this.decodeU64ReturnValue(returnValue),
    }));
  }

  /**
   * Claim a matured timelocked funding entry.
   * Smart-contract targets must provide `authorizeTarget`, which signs the
   * Soroban authorization entries added during transaction preparation.
   */
  async claimTimelocked(
    id: string | number | bigint,
    transactionSourceKeypair: Keypair,
    authorizeTarget?: (preparedTransaction: any) => Promise<void>,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'claimTimelocked',
      { id },
      async () => {
        try {
          const targetAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: transactionSourceKeypair.publicKey() },
            () => this.provider.getAccount(transactionSourceKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(targetAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'claim_timelocked',
                nativeToScVal(BigInt(id), { type: 'u64' }),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'claim_timelocked' },
            () => this.provider.prepareTransaction(tx),
          );
          if (!authorizeTarget) {
            throw new Error('authorizeTarget is required for the C-address timelock target');
          }
          await authorizeTarget(preparedTx);
          preparedTx.sign(transactionSourceKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'claim_timelocked' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Query a timelocked funding entry by ID.
   */
  async queryTimelocked(id: string | number | bigint): Promise<TimelockEntry | null> {
    const tx = this.buildSimulationTxWithScVals('query_timelocked', [
      nativeToScVal(BigInt(id), { type: 'u64' }),
    ]);

    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_timelocked' },
      () => this.provider.simulateTransaction(tx),
    );

    if ('error' in result && result.error) {
      if (/Error\(Contract,\s*#?19\)/.test(result.error)) {
        return null;
      }
      throw new Error(`Failed to query timelocked entry: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    if (!scVal) return null;

    const native = scValToNative(scVal) as any;
    return {
      source: native.source?.toString?.() ?? String(native.source),
      target: native.target?.toString?.() ?? String(native.target),
      asset: native.asset?.toString?.() ?? String(native.asset),
      amount: native.amount?.toString?.() ?? String(native.amount),
      releaseTime: Number(native.release_time ?? native.releaseTime),
      cliffTime: Number(native.cliff_time ?? native.cliffTime),
      claimed: Boolean(native.claimed),
    };
  }

  /**
   * Fund a C-address by swapping the source asset into a different target asset first.
   *
   * Calls `fund_c_address_with_swap` on the bridge contract which:
   * 1. Pulls `sourceAmount` of `sourceAsset` from `source`.
   * 2. Swaps it through the single DEX pool in `swapRoute`. The contract only
   *    supports single-hop swaps: `swapRoute` must contain exactly one
   *    whitelisted pool, and any other length is rejected here, before any RPC
   *    call, instead of failing on-chain with `MultiHopNotSupported` (#43).
   * 3. Deducts the fee in `targetAsset` and forwards the net to `target`.
   * 4. Reverts with `SlippageExceeded` if that post-fee net amount is below
   *    `minTargetAmount`.
   *
   * @example
   * ```ts
   * const result = await sdk.fundCAddressWithSwap(
   *   {
   *     source: keypair.publicKey(),
   *     target: 'CC...',
   *     sourceAsset: USDC_CONTRACT,
   *     targetAsset: XLM_CONTRACT,
   *     sourceAmount: '10000000', // 1 USDC
   *     minTargetAmount: '9000000', // 0.9 XLM (10% max slippage)
   *     swapRoute: [USDC_XLM_POOL],
   *   },
   *   keypair,
   * );
   * ```
   */
  async fundCAddressWithSwap(
    options: FundCAddressWithSwapOptions,
    sourceKeypair: Keypair,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'fundCAddressWithSwap',
      {
        source: options.source,
        target: options.target,
        sourceAsset: options.sourceAsset,
        targetAsset: options.targetAsset,
        sourceAmount: options.sourceAmount,
        minTargetAmount: options.minTargetAmount,
        nonce: options.nonce,
        deadline: options.deadline,
      },
      async () => {
        try {
          assertAccountAddress(options.source, 'source');
          assertContractAddress(options.target, 'target');
          assertContractAddress(options.sourceAsset, 'sourceAsset');
          assertContractAddress(options.targetAsset, 'targetAsset');
          assertSingleHopSwapRoute(options.swapRoute);
          options.swapRoute.forEach((p, i) => assertContractAddress(p, `swapRoute[${i}]`));

          const sourceAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: options.source },
            () => this.provider.getAccount(options.source),
          );

          const nonceScVal = options.nonce === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(BigInt(options.nonce), { type: 'u64' });
          const deadlineScVal = options.deadline === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(BigInt(options.deadline), { type: 'u64' });

          const tx = new TransactionBuilder(sourceAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'fund_c_address_with_swap',
                ...toScVals([
                  new Address(options.source),
                  new Address(options.target),
                  new Address(options.sourceAsset),
                  new Address(options.targetAsset),
                  { value: BigInt(options.sourceAmount), type: 'i128' },
                  { value: BigInt(options.minTargetAmount), type: 'i128' },
                  options.swapRoute.map((address) => new Address(address)),
                ]),
                nonceScVal,
                deadlineScVal,
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'fund_c_address_with_swap' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(sourceKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'fund_c_address_with_swap' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Fund multiple C-addresses from a single source account, automatically
   * splitting large batches across multiple transactions.
   *
   * When the number of `options.targets` exceeds {@link BATCH_TX_LIMIT}, the
   * list is split into chunks of at most `BATCH_TX_LIMIT` entries and one
   * on-chain `batch_fund_c_address` transaction is submitted per chunk.  This
   * means a single call to `batchFundCAddresses` may submit **multiple**
   * transactions and returns an array of {@link TransactionResult} — one entry
   * per submitted transaction, in order.
   *
   * Within each chunk the contract pulls the sum of that chunk's amounts from
   * `source` upfront.  For targets that fail access control the corresponding
   * amount is refunded to `source` and a `BatchTransferFailed` event is emitted.
   * A `BatchCompleted` event is emitted at the end of each on-chain transaction.
   *
   * `options.targets` and `options.amounts` must be the same length.
   *
   * @param options       - Batch transfer parameters: source, targets, amounts, asset.
   * @param sourceKeypair - Keypair of the source account used to sign every transaction.
   * @param onProgress    - Optional callback invoked after each transaction is
   *                        submitted.  Receives the cumulative count of recipients
   *                        processed, the total recipient count, and the tx hash
   *                        (or `undefined` if submission failed before a hash was
   *                        returned).
   *
   * @returns An array of {@link TransactionResult}, one per submitted transaction.
   *          If the entire batch fits in a single transaction the array has one
   *          element.  On a per-chunk submission error the corresponding element
   *          has `status: 'failed'`; processing continues with the remaining chunks.
   *
   * @throws Never — errors are returned as `status: 'failed'` in the results array.
   *
   * @example
   * ```ts
   * // Small batch — fits in one tx
   * const [result] = await sdk.batchFundCAddresses(
   *   {
   *     source:  keypair.publicKey(),
   *     targets: ['CC...1', 'CC...2', 'CC...3'],
   *     amounts: ['5000000', '3000000', '2000000'],
   *     asset:   'CD...usdc',
   *   },
   *   keypair,
   * );
   *
   * // Large batch — auto-split with progress reporting
   * const results = await sdk.batchFundCAddresses(
   *   { source: keypair.publicKey(), targets: largeTargetList, amounts: largeAmountList, asset: 'CD...' },
   *   keypair,
   *   (completed, total, txHash) => {
   *     console.log(`Processed ${completed}/${total} recipients — tx: ${txHash}`);
   *   },
   * );
   * ```
   */
  async batchFundCAddresses(
    options: BatchFundCOptions,
    sourceKeypair: Keypair,
    onProgress?: BatchProgressCallback,
  ): Promise<TransactionResult[]> {
    return withTransactionHooks(
      this.hooks,
      'batchFundCAddresses',
      { source: options.source, targetCount: options.targets.length, asset: options.asset, nonce: options.nonce, deadline: options.deadline },
      async () => {
        // Validate inputs before splitting so we fail fast on bad input.
        try {
          assertAccountAddress(options.source, 'source');
          if (options.targets.length !== options.amounts.length) {
            throw new Error(
              `targets and amounts must have the same length (got ${options.targets.length} targets vs ${options.amounts.length} amounts)`,
            );
          }
          options.targets.forEach((t, i) => assertContractAddress(t, `targets[${i}]`));
          assertContractAddress(options.asset, 'asset');
        } catch (error: any) {
          return [{ hash: '', status: 'failed', error: error.message || 'Unknown error', ...errorResultFields(error) }];
        }

        const total = options.targets.length;
        const results: TransactionResult[] = [];
        let completed = 0;

        const baseNonce = options.nonce === undefined ? undefined : BigInt(options.nonce);
        const deadlineScVal = options.deadline === undefined
          ? xdr.ScVal.scvVoid()
          : nativeToScVal(BigInt(options.deadline), { type: 'u64' });

        // One Account object is reused for every chunk. TransactionBuilder.build()
        // increments its sequence number, so chunk N+1 gets the next sequence
        // even though chunk N has not landed in the ledger yet. Re-reading the
        // account per chunk would return the same on-ledger sequence for every
        // chunk and Core would reject chunks 2..N with txBAD_SEQ (#1123).
        let sourceAccount: Account | undefined;

        // Split targets/amounts into chunks of at most BATCH_TX_LIMIT.
        for (let offset = 0; offset < total; offset += BATCH_TX_LIMIT) {
          const chunkTargets = options.targets.slice(offset, offset + BATCH_TX_LIMIT);
          const chunkAmounts = options.amounts.slice(offset, offset + BATCH_TX_LIMIT);
          const nonceScVal = baseNonce === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(
                baseNonce + BigInt(offset / BATCH_TX_LIMIT),
                { type: 'u64' },
              );

          let result: TransactionResult;
          try {
            if (!sourceAccount) {
              sourceAccount = await withRpcHook(
                this.hooks,
                'getAccount',
                { address: options.source },
                () => this.provider.getAccount(options.source),
              );
            }

            const tx = new TransactionBuilder(sourceAccount, {
              fee: BASE_FEE,
              networkPassphrase: this.networkPassphrase,
            })
              .addOperation(
                this.contract.call(
                  'batch_fund_c_address',
                  ...toScVals([
                    new Address(options.source),
                    chunkTargets.map((address) => new Address(address)),
                    chunkAmounts.map((amount) => ({ value: BigInt(amount), type: 'i128' })),
                    new Address(options.asset),
                  ]),
                  nonceScVal,
                  deadlineScVal,
                ),
              )
              .setTimeout(this.config.timeout ?? 30)
              .build();

            const preparedTx = await withRpcHook(
              this.hooks,
              'prepareTransaction',
              { contractMethod: 'batch_fund_c_address', chunkSize: chunkTargets.length },
              () => this.provider.prepareTransaction(tx),
            );
            preparedTx.sign(sourceKeypair);

            const response = await withRpcHook(
              this.hooks,
              'sendTransaction',
              { contractMethod: 'batch_fund_c_address', chunkSize: chunkTargets.length },
              () => this.provider.sendTransaction(preparedTx),
            );

            result = {
              hash: response.hash,
              status: response.status === 'PENDING' ? 'pending' : 'failed',
            };
          } catch (error: any) {
            result = {
              hash: '',
              status: 'failed',
              error: error.message || 'Unknown error',
              ...errorResultFields(error),
            };
          }

          // A chunk that was not accepted did not consume its sequence number;
          // re-read the account so the next chunk starts from the ledger value.
          if (result.status === 'failed') sourceAccount = undefined;

          results.push(result);
          completed += chunkTargets.length;

          if (onProgress) {
            onProgress(
              completed,
              total,
              result.hash || undefined,
              batchChunkProgress(results, offset, chunkTargets, chunkAmounts, total, BATCH_TX_LIMIT),
            );
          }

          if (baseNonce !== undefined && offset + BATCH_TX_LIMIT < total) {
            if (result.status === 'failed') {
              results.push(...Array.from(
                { length: Math.ceil((total - offset - chunkTargets.length) / BATCH_TX_LIMIT) },
                (): TransactionResult => ({
                  hash: '',
                  status: 'failed',
                  error: 'Not submitted because an earlier nonce transaction failed',
                }),
              ));
              return results;
            }

            try {
              const confirmation = await this.pollTransaction(result.hash, 'batch_fund_c_addresses');

              if (confirmation.status === 'FAILED') {
                results[results.length - 1] = {
                  ...result,
                  status: 'failed',
                  error: 'Transaction failed on-chain',
                };
                results.push(...Array.from(
                  { length: Math.ceil((total - offset - chunkTargets.length) / BATCH_TX_LIMIT) },
                  (): TransactionResult => ({
                    hash: '',
                    status: 'failed',
                    error: 'Not submitted because an earlier nonce transaction failed',
                  }),
                ));
                return results;
              }
            } catch (error: any) {
              results[results.length - 1] = {
                ...result,
                status: 'failed',
                error: error.message || 'Unable to confirm nonce transaction',
              };
              results.push(...Array.from(
                { length: Math.ceil((total - offset - chunkTargets.length) / BATCH_TX_LIMIT) },
                (): TransactionResult => ({
                  hash: '',
                  status: 'failed',
                  error: 'Not submitted because an earlier nonce transaction could not be confirmed',
                }),
              ));
              return results;
            }
          }
        }

        return results;
      },
    );
  }

  /**
   * Withdraw accumulated protocol fees from the bridge contract.
   *
   * Only the configured fee-collector address may call this method.  Fees
   * accumulate in the contract after every successful `fund_c_address` or
   * `batch_fund_c_address` call.
   *
   * @param options            - Asset and amount to withdraw.
   * @param feeCollectorKeypair - Keypair of the fee-collector account.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   *
   * @example
   * ```ts
   * const balance = await sdk.getFeeBalance('CD...usdc');
   * const maxPerTx = await sdk.queryMaxWithdrawPerTx();
   * const amount  = maxPerTx !== '0' && BigInt(balance) > BigInt(maxPerTx)
   *   ? maxPerTx : balance;
   * const result  = await sdk.withdrawFees(
   *   { asset: 'CD...usdc', amount },
   *   feeCollectorKeypair,
   * );
   * ```
   */
  async withdrawFees(
    options: WithdrawFeesOptions,
    feeCollectorKeypair: Keypair,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'withdrawFees',
      { asset: options.asset, amount: options.amount },
      async () => {
        try {
          assertContractAddress(options.asset, 'asset');
          const feeCollectorAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: feeCollectorKeypair.publicKey() },
            () => this.provider.getAccount(feeCollectorKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(feeCollectorAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'withdraw_fees',
                ...toScVals([
                  new Address(options.asset),
                  { value: BigInt(options.amount), type: 'i128' },
                ]),
                options.nonce === undefined ? xdr.ScVal.scvVoid() : nativeToScVal(BigInt(options.nonce), { type: 'u64' }),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'withdraw_fees' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(feeCollectorKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'withdraw_fees' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Reclaim tokens accidentally sent directly to the bridge contract address.
   *
   * Admin only.  This is an emergency recovery tool — it moves the contract's
   * reclaimable token balance to `options.to`. The reclaimable amount is the
   * contract's raw token balance minus accrued fees for that asset, minus any
   * funds locked in active timelocks, and minus the cross-chain reserve.
   *
   * @param options     - Asset, amount, and destination address.
   * @param adminKeypair - Keypair of the admin account.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   *
   * @example
   * ```ts
   * await sdk.reclaimTokens(
   *   { asset: 'CD...', amount: '1000000', to: 'G...safeAddress' },
   *   adminKeypair,
   * );
   * ```
   */
  async reclaimTokens(
    options: ReclaimTokensOptions,
    adminKeypair: Keypair,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'reclaimTokens',
      { asset: options.asset, amount: options.amount, to: options.to },
      async () => {
        try {
          assertContractAddress(options.asset, 'asset');
          assertAddress(options.to, 'to');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'reclaim_tokens',
                ...toScVals([
                  new Address(options.asset),
                  { value: BigInt(options.amount), type: 'i128' },
                  new Address(options.to),
                ]),
                options.nonce === undefined ? xdr.ScVal.scvVoid() : nativeToScVal(BigInt(options.nonce), { type: 'u64' }),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'reclaim_tokens' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'reclaim_tokens' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Get the current protocol fee in basis points (bps).
   *
   * 1 bps = 0.01%, so `50` means a 0.5% fee is deducted from each transfer.
   * The maximum allowed value is 1000 (10%).
   *
   * @returns The fee in basis points as a `number`.
   *
   * @throws {Error} On RPC failure or contract error.
   *
   * @example
   * ```ts
   * const feeBps = await sdk.getFee();
   * console.log(`Current fee: ${feeBps / 100}%`);
   * ```
   */
  async getFee(): Promise<number> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_fee_bps' },
      () => this.provider.simulateTransaction(this.buildSimulationTx('query_fee_bps', [])),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get fee: ${result.error}`);
    }

    const scVal = this.requireRetval(result, 'query_fee_bps');
    return Number(scValToNative(scVal));
  }

  /**
   * Get the next sequential nonce for `address`.
   *
   * The returned value is the exact nonce that must be passed to succeed when
   * the caller opts into nonce checking. Addresses that never used a nonce
   * return `0`.
   *
   * @param address - The G- or C-address whose nonce is queried.
   * @returns The current nonce as a `number`.
   *
   * @throws {Error} On invalid address, RPC failure or contract error.
   */
  async getNonce(address: string): Promise<number> {
    assertAddress(address, 'address');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_next_nonce' },
      () =>
        this.provider.simulateTransaction(
          this.buildSimulationTx('query_next_nonce', [new Address(address)]),
        ),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get next nonce: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    return scVal ? Number(scValToNative(scVal)) : 0;
  }

  /**
   * Simulate the fee and net amount for `amount` at the current global fee
   * rate (ignores per-asset caps and volume tiers).
   *
   * @param amount - The hypothetical gross transfer amount.
   * @returns `{ fee, net }` decoded from the contract's `(i128, i128)` tuple.
   *
   * @throws {Error} On RPC failure or contract error.
   */
  async calculateFee(amount: string | number | bigint): Promise<CalculatedFee> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_calculate_fee' },
      () =>
        this.provider.simulateTransaction(
          this.buildSimulationTxWithScVals('query_calculate_fee', [
            nativeToScVal(BigInt(amount), { type: 'i128' }),
          ]),
        ),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to calculate fee: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    const [fee, net] = scVal ? (scValToNative(scVal) as [bigint, bigint]) : [0n, 0n];
    return { fee: BigInt(fee), net: BigInt(net) };
  }

  /**
   * Resolve the real effective fee for a `(source, asset, amount)` combination,
   * applying the global rate, volume tiers and the per-asset fee cap.
   *
   * @returns `{ effectiveFeeBps, fee, net }` decoded from the contract's
   * `(u32, i128, i128)` tuple.
   *
   * @throws {Error} On invalid address, RPC failure or contract error.
   */
  async getEffectiveFee(
    source: string,
    asset: string,
    amount: string | number | bigint,
  ): Promise<EffectiveFee> {
    assertAddress(source, 'source');
    assertContractAddress(asset, 'asset');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_effective_fee' },
      () =>
        this.provider.simulateTransaction(
          this.buildSimulationTxWithScVals('query_effective_fee', [
            new Address(source).toScVal(),
            new Address(asset).toScVal(),
            nativeToScVal(BigInt(amount), { type: 'i128' }),
          ]),
        ),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get effective fee: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    const [bps, fee, net] = scVal
      ? (scValToNative(scVal) as [number, bigint, bigint])
      : [0, 0n, 0n];
    return {
      effectiveFeeBps: Number(bps),
      fee: BigInt(fee),
      net: BigInt(net),
    };
  }

  /**
   * Get the cumulative net amount of `asset` delivered to recipients.
   *
   * @param asset - The token contract address.
   * @returns The total bridged amount as a `bigint`.
   *
   * @throws {Error} On invalid address, RPC failure or contract error.
   */
  async getTotalBridged(asset: string): Promise<bigint> {
    return this.queryAssetTotal('query_total_bridged', asset, 'total bridged');
  }

  /**
   * Get the cumulative gross fees collected for `asset` since deployment.
   *
   * @param asset - The token contract address.
   * @returns The total fees collected as a `bigint`.
   *
   * @throws {Error} On invalid address, RPC failure or contract error.
   */
  async getTotalFeesCollected(asset: string): Promise<bigint> {
    return this.queryAssetTotal(
      'query_total_fees_collected',
      asset,
      'total fees collected',
    );
  }

  /**
   * Get the configured minimum transfer amount.
   *
   * @returns The minimum amount as a `bigint` (`0` when no minimum is set).
   *
   * @throws {Error} On RPC failure or contract error.
   */
  async getMinimumAmount(): Promise<bigint> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_minimum_amount' },
      () =>
        this.provider.simulateTransaction(
          this.buildSimulationTx('query_minimum_amount', []),
        ),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get minimum amount: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    return scVal ? BigInt(scValToNative(scVal)) : 0n;
  }

  /** Shared single-`i128` asset query used by the totals wrappers. */
  private async queryAssetTotal(
    method: string,
    asset: string,
    label: string,
  ): Promise<bigint> {
    assertContractAddress(asset, 'asset');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: method },
      () =>
        this.provider.simulateTransaction(
          this.buildSimulationTx(method, [new Address(asset)]),
        ),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get ${label}: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    return scVal ? BigInt(scValToNative(scVal)) : 0n;
  }

  /**
   * The referral share of the protocol fee, in basis points (`query_referral_rate`).
   * `0` when no rate has been set.
   *
   * @throws {Error} On RPC or contract error.
   */
  async queryReferralRate(): Promise<number> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_referral_rate' },
      () => this.provider.simulateTransaction(this.buildSimulationTx('query_referral_rate', [])),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get referral rate: ${result.error}`);
    }

    const scVal = this.requireRetval(result, 'query_referral_rate');
    return Number(scValToNative(scVal));
  }

  /**
   * Get the current fee-collector G-address.
   *
   * The fee collector is the only account authorised to call `withdrawFees`.
   *
   * @returns The fee-collector G-address as a string.
   *
   * @throws {Error} On RPC failure or contract error.
   *
   * @example
   * ```ts
   * const collector = await sdk.getFeeCollector();
   * console.log('Fee collector:', collector);
   * ```
   */
  async getFeeCollector(): Promise<string> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_fee_collector' },
      () => this.provider.simulateTransaction(this.buildSimulationTx('query_fee_collector', [])),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get fee collector: ${result.error}`);
    }

    const scVal = this.requireRetval(result, 'query_fee_collector');
    return scValToNative(scVal).toString();
  }

  /**
   * Get the current admin G-address.
   *
   * The admin account is authorised to update fee rates, fee collector, admin
   * address, asset whitelist, access control lists, and to upgrade the contract.
   *
   * @returns The admin G-address as a string.
   *
   * @throws {Error} On RPC failure or contract error.
   *
   * @example
   * ```ts
   * const admin = await sdk.getAdmin();
   * console.log('Admin:', admin);
   * ```
   */
  async getAdmin(): Promise<string> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_admin' },
      () => this.provider.simulateTransaction(this.buildSimulationTx('query_admin', [])),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get admin: ${result.error}`);
    }

    const scVal = this.requireRetval(result, 'query_admin');
    return scValToNative(scVal).toString();
  }

  /**
   * Query the token balance of any address (G-address or C-address) for a
   * given asset, using the bridge contract's `query_balance` view function.
   *
   * @param cAddress - The address to query (G-address or C-address).
   * @param asset    - Token contract address to check the balance for.
   *
   * @returns The balance in the token's smallest unit as a decimal string.
   *
   * @throws {Error} If either address is invalid or on RPC failure.
   *
   * @example
   * ```ts
   * const balance = await sdk.getCAddressBalance('CC...', 'CD...usdc');
   * console.log('Balance:', balance); // e.g. '10000000' = 1 USDC
   * ```
   */
  async getCAddressBalance(
    cAddress: string,
    asset: string,
  ): Promise<string> {
    assertAddress(cAddress, 'cAddress');
    assertContractAddress(asset, 'asset');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_balance' },
      () => this.provider.simulateTransaction(this.buildSimulationTx('query_balance', [new Address(cAddress), new Address(asset)])),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get balance: ${result.error}`);
    }

    const scVal = this.requireRetval(result, 'query_balance');
    return scValToNative(scVal).toString();
  }

  /**
   * A funding commitment by ID (`query_commitment`).
   *
   * @param id - Commitment ID returned by `commit_fund`.
   * @returns The entry, or `null` if no commitment has that ID.
   * @throws {Error} On RPC or other contract errors.
   */
  async queryCommitment(id: string | number | bigint): Promise<CommitmentEntry | null> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_commitment' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTxWithScVals(
          'query_commitment',
          [nativeToScVal(BigInt(id), { type: 'u64' })],
        ),
      ),
    );

    if ('error' in result && result.error) {
      if (/Error\(Contract,\s*#?30\)/.test(result.error)) {
        return null;
      }
      throw new Error(`Failed to get commitment: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    return scVal ? scValToNative(scVal) as CommitmentEntry : null;
  }

  /**
   * The configured loyalty token and its reward (`query_loyalty_token`).
   *
   * @returns The token configuration, or `null` when none is set.
   * @throws {Error} On RPC or other contract errors.
   */
  async queryLoyaltyToken(): Promise<LoyaltyToken | null> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_loyalty_token' },
      () => this.provider.simulateTransaction(this.buildSimulationTx('query_loyalty_token', [])),
    );

    if ('error' in result && result.error) {
      const parsed = parseContractError(result.error);
      if (parsed?.code === BridgeErrorCode.LoyaltyTokenNotSet) {
        return null;
      }
      throw new Error(`Failed to get loyalty token: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    if (!scVal) return null;

    const [token, amount] = scValToNative(scVal) as [string, bigint | number | string];
    return { token, amount_per_fund: amount.toString() };
  }

  /**
   * Returns `true` once the contract has been emergency-migrated and is
   * therefore deactivated.
   */
  async queryIsDeactivated(): Promise<boolean> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_is_deactivated' },
      () => this.provider.simulateTransaction(this.buildSimulationTx('query_is_deactivated', [])),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get deactivated state: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    return scVal ? Boolean(scValToNative(scVal)) : false;
  }

  /**
   * Returns the address the contract was emergency-migrated to, if any.
   */
  async queryMigratedTo(): Promise<string | null> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_migrated_to' },
      () => this.provider.simulateTransaction(this.buildSimulationTx('query_migrated_to', [])),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get migrated-to address: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    if (!scVal) return null;
    const native = scValToNative(scVal);
    return native ? native.toString() : null;
  }

  /**
   * The volume-based fee tiers (`query_fee_tiers`). With no tiers configured,
   * the contract returns one tier covering all volume at the global fee rate.
   *
   * @throws {Error} On RPC or contract error.
   */
  async queryFeeTiers(): Promise<FeeTier[]> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_fee_tiers' },
      () => this.provider.simulateTransaction(this.buildSimulationTx('query_fee_tiers', [])),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get fee tiers: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    return scVal ? scValToNative(scVal) as FeeTier[] : [];
  }

  /**
   * The fee tier that applies to `source` for `asset`, from its cumulative
   * bridged volume (`query_current_tier`).
   *
   * @param source - The funding G-address.
   * @param asset - The asset's contract address.
   * @throws {Error} If an address is invalid, or on RPC or contract error.
   */
  async queryCurrentTier(source: string, asset: string): Promise<FeeTier | null> {
    assertAccountAddress(source, 'source');
    assertContractAddress(asset, 'asset');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_current_tier' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_current_tier', [new Address(source), new Address(asset)]),
      ),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get current tier: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    return scVal ? scValToNative(scVal) as FeeTier : null;
  }

  /**
   * Get the accumulated (uncollected) fee balance for a specific asset.
   *
   * Use this before calling `withdrawFees` to know the exact withdrawable amount.
   *
   * @param asset - Token contract address.
   *
   * @returns The accrued fee balance in the token's smallest unit as a string.
   *
   * @throws {Error} If `asset` is not a valid contract address or on RPC failure.
   *
   * @example
   * ```ts
   * const fees = await sdk.getFeeBalance('CD...usdc');
   * console.log('Uncollected fees:', fees);
   * ```
   */
  async getFeeBalance(asset: string): Promise<string> {
    assertContractAddress(asset, 'asset');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_accrued_fees' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_accrued_fees', [new Address(asset)]),
      ),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get fee balance: ${result.error}`);
    }

    const scVal = this.requireRetval(result, 'query_accrued_fees');
    return scValToNative(scVal).toString();
  }

  /** Return the read-only TVL buckets tracked for an asset. */
  async queryTvl(asset: string): Promise<{ timelocked: string; commitments: string; crosschainReserve: string; accruedFees: string; total: string }> {
    assertContractAddress(asset, 'asset');
    const result = await withRpcHook(this.hooks, 'simulateTransaction', { contractMethod: 'query_tvl' }, () =>
      this.provider.simulateTransaction(this.buildSimulationTx('query_tvl', [new Address(asset)])),
    );
    if ('error' in result && result.error) throw new Error(`Failed to query TVL: ${result.error}`);
    const native = scValToNative(this.requireRetval(result, 'query_tvl')) as any;
    return {
      timelocked: String(native.timelocked), commitments: String(native.commitments),
      crosschainReserve: String(native.crosschain_reserve ?? native.crosschainReserve),
      accruedFees: String(native.accrued_fees ?? native.accruedFees), total: String(native.total),
    };
  }

  /**
   * Get the contract's raw token balance for an asset.
   *
   * This includes accrued fees, timelocked funds, loyalty reserves, and any
   * other tokens held by the contract.
   */
  async getContractBalance(asset: string): Promise<string> {
    assertContractAddress(asset, 'asset');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_contract_balance' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_contract_balance', [new Address(asset)]),
      ),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get contract balance: ${result.error}`);
    }

    const scVal = this.requireRetval(result, 'query_contract_balance');
    return scValToNative(scVal).toString();
  }

  /**
   * Get the contract's token balances for multiple assets in a single RPC call.
   *
   * Returns a plain object mapping each asset contract address to its balance
   * string.  Useful for dashboard or monitoring use-cases.
   *
   * @param assets - Array of token contract addresses to query.
   *
   * @returns A `Record<assetAddress, balanceString>`.
   *          Assets with a zero balance are included with value `'0'`.
   *
   * @throws {Error} If any address in `assets` is invalid or on RPC failure.
   *
   * @example
   * ```ts
   * const balances = await sdk.getAllBalances(['CD...usdc', 'CD...xlm']);
   * // { 'CD...usdc': '1200000', 'CD...xlm': '500000000' }
   * ```
   */
  async getAllBalances(assets: string[]): Promise<Record<string, string>> {
    assets.forEach((a, i) => assertContractAddress(a, `assets[${i}]`));
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_all_balances' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_all_balances', [assets.map((asset) => new Address(asset))]),
      ),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get all balances: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    if (!scVal) return {};

    const native = scValToNative(scVal) as Record<string, bigint> | Map<string, bigint>;
    const out: Record<string, string> = {};
    const entries = native instanceof Map ? native.entries() : Object.entries(native);
    for (const [key, value] of entries) {
      out[key] = value.toString();
    }
    return out;
  }

  /**
   * Check whether the bridge contract has been initialized.
   *
   * The contract must be initialized (via `initialize`) before any funding
   * operations are permitted.  Use this after deployment to verify the contract
   * is ready for use.
   *
   * @returns `true` if the contract has been initialized, `false` otherwise.
   *
   * @throws {Error} On RPC failure.
   *
   * @example
   * ```ts
   * const ready = await sdk.isInitialized();
   * if (!ready) throw new Error('Contract not initialized yet');
   * ```
   */
  async isInitialized(): Promise<boolean> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_is_initialized' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_is_initialized', []),
      ),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to check initialization: ${result.error}`);
    }

    const scVal = this.requireRetval(result, 'query_is_initialized');
    return Boolean(scValToNative(scVal));
  }

  /**
   * Update the protocol fee rate (admin only).
   *
   * The new fee takes effect on the next `fund_c_address` call.
   * Maximum allowed value is 1000 bps (10%).
   *
   * @param newFeeBps   - New fee in basis points (0–1000).
   * @param adminKeypair - Keypair of the admin account.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   *
   * @example
   * ```ts
   * await sdk.setFee(75, adminKeypair); // set to 0.75%
   * ```
   */
  async setFee(
    newFeeBps: number,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'setFee',
      { newFeeBps, nonce },
      async () => {
        try {
          if (newFeeBps < 0 || newFeeBps > 1000) {
            return {
              hash: '',
              status: 'failed',
              error: 'Fee basis points must be between 0 and 1000',
            };
          }
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const nonceScVal = nonce === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(BigInt(nonce), { type: 'u64' });

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'set_fee_bps',
                nativeToScVal(newFeeBps, { type: 'u32' }),
                nonceScVal,
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'set_fee_bps' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'set_fee_bps' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Set the referral share of the protocol fee (`set_referral_rate`). Admin only.
   * A referrer receives `fee × bps / 10_000`.
   *
   * @param bps - Referral share in basis points of the fee (0–10 000).
   * @param adminKeypair - Signs as the contract admin.
   * @param nonce - Optional sequential admin nonce.
   * @returns The submission result; errors are returned as `status: 'failed'`.
   */
  async setReferralRate(
    bps: number,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'setReferralRate',
      { bps, nonce },
      async () => {
        try {
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'set_referral_rate',
                nativeToScVal(bps, { type: 'u32' }),
                nonce === undefined ? xdr.ScVal.scvVoid() : nativeToScVal(BigInt(nonce), { type: 'u64' }),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'set_referral_rate' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'set_referral_rate' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Configure the loyalty token rewarded on each successful funding call
   * (`set_loyalty_token`). Admin only.
   *
   * @param token - The loyalty token's contract address.
   * @param amountPerFund - Reward setting passed to the contract.
   * @param adminKeypair - Signs as the contract admin.
   * @param nonce - Optional sequential admin nonce.
   * @returns The submission result; errors are returned as `status: 'failed'`.
   */
  async setLoyaltyToken(
    token: string,
    amountPerFund: string | number | bigint,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'setLoyaltyToken',
      { token, amountPerFund, nonce },
      async () => {
        try {
          assertContractAddress(token, 'token');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'set_loyalty_token',
                new Address(token).toScVal(),
                nativeToScVal(BigInt(amountPerFund), { type: 'i128' }),
                this.optionalNonceToScVal(nonce),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'set_loyalty_token' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'set_loyalty_token' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Replace the volume-based fee tiers (`set_fee_tiers`). Admin only. The fee
   * for a funding call then follows the source's cumulative bridged volume.
   *
   * @param tiers - Tiers with inclusive `[min_volume, max_volume]` ranges and `fee_bps`.
   * @param adminKeypair - Signs as the contract admin.
   * @param nonce - Optional sequential admin nonce.
   * @returns The submission result; errors are returned as `status: 'failed'`.
   */
  async setFeeTiers(
    tiers: FeeTier[],
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'setFeeTiers',
      { tierCount: tiers.length, nonce },
      async () => {
        try {
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'set_fee_tiers',
                xdr.ScVal.scvVec(tiers.map((tier) => this.feeTierToScVal(tier))),
                this.optionalNonceToScVal(nonce),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'set_fee_tiers' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'set_fee_tiers' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Rotate the fee-collector address (admin only).
   *
   * The new fee collector immediately gains the right to call `withdrawFees`.
   * The old fee collector loses it.
   *
   * @param newFeeCollector - G-address of the new fee collector.
   * @param adminKeypair    - Keypair of the admin account.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   *
   * @example
   * ```ts
   * await sdk.setFeeCollector('G...newCollector', adminKeypair);
   * ```
   */
  async setFeeCollector(
    newFeeCollector: string,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'setFeeCollector',
      { newFeeCollector, nonce },
      async () => {
        try {
          assertAccountAddress(newFeeCollector, 'newFeeCollector');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const nonceScVal = nonce === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(BigInt(nonce), { type: 'u64' });

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'set_fee_collector',
                new Address(newFeeCollector).toScVal(),
                nonceScVal,
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'set_fee_collector' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'set_fee_collector' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Transfer the admin role to a new G-address (admin only).
   *
   * After this call the old admin loses all privileged access.  Ensure the new
   * admin keypair is accessible before calling this — there is no recovery path
   * if the new admin key is lost.
   *
   * @param newAdmin     - G-address of the new admin.
   * @param adminKeypair - Keypair of the current admin account.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   *
   * @example
   * ```ts
   * await sdk.setAdmin('G...newAdmin', adminKeypair);
   * ```
   */
  async setAdmin(
    newAdmin: string,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'setAdmin',
      { newAdmin, nonce },
      async () => {
        try {
          assertAccountAddress(newAdmin, 'newAdmin');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const nonceScVal = nonce === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(BigInt(nonce), { type: 'u64' });

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'set_admin',
                new Address(newAdmin).toScVal(),
                nonceScVal,
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'set_admin' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'set_admin' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Propose an admin handover to a new G-address (admin only).
   *
   * This two-step path is preferred over `setAdmin` for normal operations
   * because it proves the proposed admin controls the key (via
   * {@link acceptAdmin}) before the role is moved — `setAdmin` transfers
   * control immediately and unrecoverably if the new key is unusable.
   *
   * Until it is accepted, the proposal can be withdrawn with
   * {@link clearPendingAdmin}, for example after proposing a mistyped or
   * compromised address.
   *
   * @param newAdmin     - G-address of the proposed admin.
   * @param adminKeypair - Keypair of the current admin account.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   *
   * @example
   * ```ts
   * await sdk.proposeNewAdmin('G...newAdmin', adminKeypair);
   * // newAdmin then calls:
   * await sdk.acceptAdmin(newAdminKeypair);
   * ```
   */
  async proposeNewAdmin(
    newAdmin: string,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'proposeNewAdmin',
      { newAdmin, nonce },
      async () => {
        try {
          assertAccountAddress(newAdmin, 'newAdmin');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const nonceScVal = nonce === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(BigInt(nonce), { type: 'u64' });

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'propose_new_admin',
                new Address(newAdmin).toScVal(),
                nonceScVal,
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'propose_new_admin' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'propose_new_admin' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Accept a pending admin handover (must be signed by the proposed admin).
   *
   * Completes the handover started by {@link proposeNewAdmin}. Fails if there
   * is no pending admin, or if `pendingAdminKeypair` does not match the
   * address that was proposed.
   *
   * @param pendingAdminKeypair - Keypair of the proposed (pending) admin.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   *
   * @example
   * ```ts
   * await sdk.acceptAdmin(newAdminKeypair);
   * ```
   */
  async acceptAdmin(pendingAdminKeypair: Keypair): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'acceptAdmin',
      {},
      async () => {
        try {
          const pendingAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: pendingAdminKeypair.publicKey() },
            () => this.provider.getAccount(pendingAdminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(pendingAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(this.contract.call('accept_admin'))
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'accept_admin' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(pendingAdminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'accept_admin' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Get the pending admin G-address, if an admin handover is in progress.
   *
   * @returns The pending admin's G-address, or `null` if there is no pending
   *          handover.
   *
   * @throws {Error} On RPC failure.
   */
  async getPendingAdmin(): Promise<string | null> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_pending_admin' },
      () => this.provider.simulateTransaction(this.buildSimulationTx('query_pending_admin', [])),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get pending admin: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    if (!scVal) return null;
    const native = scValToNative(scVal);
    if (!native) return null;
    // The contract stores `{ address, expires_after_ledger }`; older
    // deployments returned the bare address.
    const address = native.address ?? native;
    return address ? address.toString() : null;
  }

  /**
   * Propose a fee-collector handover to a new G-address (admin only).
   *
   * This two-step path is preferred over `setFeeCollector` for normal
   * operations because it proves the proposed collector controls the key
   * (via {@link acceptFeeCollector}) before the role is moved.
   *
   * Until it is accepted, the proposal can be withdrawn with
   * {@link clearPendingFeeCollector}.
   *
   * @param newCollector - G-address of the proposed fee collector.
   * @param adminKeypair - Keypair of the admin account.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   *
   * @example
   * ```ts
   * await sdk.proposeNewFeeCollector('G...newCollector', adminKeypair);
   * // newCollector then calls:
   * await sdk.acceptFeeCollector(newCollectorKeypair);
   * ```
   */
  async proposeNewFeeCollector(
    newCollector: string,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'proposeNewFeeCollector',
      { newCollector, nonce },
      async () => {
        try {
          assertAccountAddress(newCollector, 'newCollector');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const nonceScVal = nonce === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(BigInt(nonce), { type: 'u64' });

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'propose_new_fee_collector',
                new Address(newCollector).toScVal(),
                nonceScVal,
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'propose_new_fee_collector' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'propose_new_fee_collector' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Accept a pending fee-collector handover (must be signed by the proposed
   * fee collector).
   *
   * Completes the handover started by {@link proposeNewFeeCollector}. Fails
   * if there is no pending fee collector, or if `pendingCollectorKeypair`
   * does not match the address that was proposed.
   *
   * @param pendingCollectorKeypair - Keypair of the proposed (pending) fee collector.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   *
   * @example
   * ```ts
   * await sdk.acceptFeeCollector(newCollectorKeypair);
   * ```
   */
  async acceptFeeCollector(pendingCollectorKeypair: Keypair): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'acceptFeeCollector',
      {},
      async () => {
        try {
          const pendingAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: pendingCollectorKeypair.publicKey() },
            () => this.provider.getAccount(pendingCollectorKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(pendingAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(this.contract.call('accept_fee_collector'))
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'accept_fee_collector' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(pendingCollectorKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'accept_fee_collector' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Get the pending fee-collector G-address, if a handover is in progress.
   *
   * @returns The pending fee collector's G-address, or `null` if there is no
   *          pending handover.
   *
   * @throws {Error} On RPC failure.
   */
  async getPendingFeeCollector(): Promise<string | null> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_pending_fee_collector' },
      () => this.provider.simulateTransaction(this.buildSimulationTx('query_pending_fee_collector', [])),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get pending fee collector: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    if (!scVal) return null;
    const native = scValToNative(scVal);
    if (!native) return null;
    // The contract stores `{ address, expires_after_ledger }`; older
    // deployments returned the bare address.
    const address = native.address ?? native;
    return address ? address.toString() : null;
  }

  /**
   * Get the pending fee-collector proposal, including its expiry ledger.
   *
   * @returns The pending collector's G-address and the ledger sequence after
   *          which the proposal can no longer be accepted, or `null` if there
   *          is no pending handover.
   *
   * @throws {Error} On RPC failure.
   */
  async getPendingFeeCollectorProposal(): Promise<PendingTransfer | null> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_pending_fee_collector' },
      () => this.provider.simulateTransaction(this.buildSimulationTx('query_pending_fee_collector', [])),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get pending fee collector proposal: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    if (!scVal) return null;
    const native = scValToNative(scVal) as any;
    if (!native) return null;
    // The contract stores `{ address, expires_after_ledger }`; older
    // deployments returned the bare address with no expiry.
    const address = native.address ?? native;
    const expiresAfterLedger =
      native.expires_after_ledger ?? native.expiresAfterLedger;
    if (!address) return null;
    return {
      address: address.toString(),
      expiresAfterLedger: Number(expiresAfterLedger ?? 0),
    };
  }

  /**
   * Cancel a pending admin handover (`clear_pending_admin`). Admin only.
   *
   * Use this when {@link proposeNewAdmin} named the wrong address: until it
   * is cleared, the proposed address can still call `accept_admin`.
   *
   * @param adminKeypair - Keypair of the current admin.
   * @param nonce        - Optional sequential admin nonce (`void` when omitted).
   */
  async clearPendingAdmin(
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return this.submitAdminCall('clearPendingAdmin', 'clear_pending_admin', adminKeypair, { nonce }, () => [
      this.optionalNonceToScVal(nonce),
    ]);
  }

  /**
   * Cancel a pending fee-collector handover (`clear_pending_fee_collector`).
   * Admin only.
   *
   * @param adminKeypair - Keypair of the current admin.
   * @param nonce        - Optional sequential admin nonce (`void` when omitted).
   */
  async clearPendingFeeCollector(
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return this.submitAdminCall(
      'clearPendingFeeCollector',
      'clear_pending_fee_collector',
      adminKeypair,
      { nonce },
      () => [this.optionalNonceToScVal(nonce)],
    );
  }

  /**
   * Upgrade the contract to a new wasm implementation (admin only).
   * The new_wasm_hash must reference wasm already uploaded to the network.
   * Preserves all instance storage (admin, fee settings, etc.).
   */
  async upgrade(
    options: UpgradeOptions,
    adminKeypair: Keypair,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'upgrade',
      { newWasmHash: options.newWasmHash },
      async () => {
        try {
          if (!/^[0-9a-f]{64}$/i.test(options.newWasmHash)) {
            throw new Error('newWasmHash must be a 64-character hex string (32 bytes)');
          }

          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const wasmHashBytes = Buffer.from(options.newWasmHash, 'hex');
          const wasmHashScVal = xdr.ScVal.scvBytes(wasmHashBytes);
          const nonceScVal = options.nonce === undefined
            ? xdr.ScVal.scvVoid()
            : nativeToScVal(BigInt(options.nonce), { type: 'u64' });

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call('upgrade', wasmHashScVal, nonceScVal),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'upgrade' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'upgrade' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Schedule a WASM upgrade (`schedule_upgrade`). Admin only. It becomes
   * executable after a timelock of about 24 hours and stays executable for one
   * more timelock window; only one upgrade can be pending.
   *
   * @param options - The new WASM hash and optional admin nonce.
   * @param adminKeypair - Signs as the contract admin.
   * @returns The submission result. Use {@link OnboardingBridgeSDK.scheduleUpgradeAndWait}
   *   for the executable ledger.
   */
  async scheduleUpgrade(
    options: ScheduleUpgradeOptions,
    adminKeypair: Keypair,
  ): Promise<TransactionResult> {
    return this.submitAdminWasmHashMutation(
      'scheduleUpgrade',
      'schedule_upgrade',
      options.newWasmHash,
      adminKeypair,
      options.nonce,
    );
  }

  /**
   * Schedule an upgrade and wait for confirmation.
   *
   * Unlike {@link scheduleUpgrade}, this method returns the executable ledger
   * decoded from the confirmed transaction's return value.
   */
  async scheduleUpgradeAndWait(
    options: ScheduleUpgradeOptions,
    adminKeypair: Keypair,
    waitOptions: WaitOptions = {},
  ): Promise<ConfirmedTransactionResult<{ executableAfterLedger: number }>> {
    const sdk = this.forWait(waitOptions);
    if (sdk !== this) return sdk.scheduleUpgradeAndWait(options, adminKeypair);
    const result = await this.scheduleUpgrade(options, adminKeypair);
    return this.waitForContractReturnValue(result, 'scheduleUpgrade', (returnValue) => ({
      executableAfterLedger: this.decodeU32ReturnValue(returnValue),
    }));
  }

  /**
   * Apply the scheduled upgrade once its timelock has passed (`execute_upgrade`).
   * Admin only. `options.expectedHash` must equal the scheduled hash.
   *
   * @param options - The expected WASM hash and optional admin nonce.
   * @param adminKeypair - Signs as the contract admin.
   * @returns The submission result; errors are returned as `status: 'failed'`.
   */
  async executeUpgrade(
    options: ExecuteUpgradeOptions,
    adminKeypair: Keypair,
  ): Promise<TransactionResult> {
    return this.submitAdminWasmHashMutation(
      'executeUpgrade',
      'execute_upgrade',
      options.expectedHash,
      adminKeypair,
      options.nonce,
    );
  }

  /**
   * Cancel the pending upgrade (`cancel_upgrade`). Admin only.
   *
   * @param options - Optional admin nonce.
   * @param adminKeypair - Signs as the contract admin.
   * @returns The submission result; errors are returned as `status: 'failed'`.
   */
  async cancelUpgrade(
    options: CancelUpgradeOptions,
    adminKeypair: Keypair,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'cancelUpgrade',
      { nonce: options.nonce },
      async () => {
        try {
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'cancel_upgrade',
                this.optionalNonceToScVal(options.nonce),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'cancel_upgrade' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'cancel_upgrade' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * The scheduled upgrade, if any (`query_pending_upgrade`).
   *
   * @returns The pending upgrade, or `null` when none is scheduled.
   * @throws {Error} On RPC or contract error.
   */
  async queryPendingUpgrade(): Promise<PendingUpgrade | null> {
    const tx = this.buildSimulationTx('query_pending_upgrade', []);
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_pending_upgrade' },
      () => this.provider.simulateTransaction(tx),
    );
    if ('error' in result && result.error) {
      throw new Error(`Failed to query pending upgrade: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    if (!scVal) return null;

    const pending = scValToNative(scVal) as any;
    if (!pending) return null;

    const wasmHash = pending.new_wasm_hash ?? pending.newWasmHash;
    const executableAfterLedger =
      pending.executable_after_ledger ?? pending.executableAfterLedger;
    const expiresAfterLedger =
      pending.expires_after_ledger ?? pending.expiresAfterLedger;

    return {
      newWasmHash: this.bytesToHex(wasmHash),
      executableAfterLedger: Number(executableAfterLedger),
      expiresAfterLedger: Number(expiresAfterLedger),
    };
  }

  /**
   * Submit a user-signed meta-fund as a relayer.
   *
   * The call only succeeds once these hold:
   * 1. **Registered signer**: `options.pubkey` is the key `params.source`
   *    bound with {@link registerMetaSigner}. Otherwise the contract returns
   *    `MetaTxPubkeySourceMismatch` (#49).
   * 2. **Allowance**: `params.source` has approved the bridge contract on
   *    `params.asset` for at least `params.amount` (token `approve(source,
   *    bridgeContractId, amount, expirationLedger)`). The bridge pulls funds with
   *    `transfer_from`, so the relayer's transaction carries no auth from the
   *    source.
   * 3. **Signature**: `options.signature` signs the payload from
   *    {@link computeMetaFundPayload}. {@link signMetaFund} produces
   *    `pubkey` and `signature` together.
   * 4. `params.nonce` is unused ({@link isMetaTxNonceUsed}),
   *    `params.deadline` is in the future, and `params.networkId` matches the
   *    ledger's network id.
   */
  async executeMetaFund(
    options: ExecuteMetaFundOptions,
    relayerKeypair: Keypair,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'executeMetaFund',
      { source: options.params.source, target: options.params.target, asset: options.params.asset, amount: options.params.amount },
      async () => {
        try {
          assertAccountAddress(options.params.source, 'params.source');
          assertContractAddress(options.params.target, 'params.target');
          assertContractAddress(options.params.asset, 'params.asset');

          const relayerAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: relayerKeypair.publicKey() },
            () => this.provider.getAccount(relayerKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(relayerAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'execute_meta_fund',
                this.metaFundParamsToScVal(options.params),
                this.hexBytesToScVal(options.pubkey, 32, 'pubkey'),
                this.hexBytesToScVal(options.signature, 64, 'signature'),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'execute_meta_fund' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(relayerKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'execute_meta_fund' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Bind an Ed25519 public key to `source` for meta-transactions.
   *
   * `execute_meta_fund` rejects every call with `MetaTxPubkeySourceMismatch`
   * unless the signing key was first registered here. Requires `source` auth,
   * so `sourceKeypair` must be the `source` account.
   *
   * @param source        - G-address the key may sign for.
   * @param pubkeyHex     - 32-byte Ed25519 public key as hex.
   * @param sourceKeypair - Keypair of `source`.
   */
  async registerMetaSigner(
    source: string,
    pubkeyHex: string,
    sourceKeypair: Keypair,
  ): Promise<TransactionResult> {
    return this.submitSourceCall(
      'registerMetaSigner',
      'register_meta_signer',
      source,
      sourceKeypair,
      () => [
        new Address(source).toScVal(),
        this.hexBytesToScVal(pubkeyHex, 32, 'pubkeyHex'),
      ],
    );
  }

  /**
   * Remove the meta-transaction key bound to `source`. Later meta-funds for
   * `source` fail until a new key is registered. Requires `source` auth.
   */
  async unregisterMetaSigner(
    source: string,
    sourceKeypair: Keypair,
  ): Promise<TransactionResult> {
    return this.submitSourceCall(
      'unregisterMetaSigner',
      'unregister_meta_signer',
      source,
      sourceKeypair,
      () => [new Address(source).toScVal()],
    );
  }

  /**
   * Return the Ed25519 key registered for `source` as hex, or `null` when
   * none is registered.
   */
  async queryMetaSigner(source: string): Promise<string | null> {
    assertAccountAddress(source, 'source');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_meta_signer' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTxWithScVals('query_meta_signer', [new Address(source).toScVal()]),
      ),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to query meta signer: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    if (!scVal) return null;
    const native = scValToNative(scVal);
    if (native === null || native === undefined) return null;
    const hex = this.bytesToHex(native);
    return hex || null;
  }

  /** Return `true` if `nonce` has already been consumed for `source`. */
  async isMetaTxNonceUsed(source: string, nonce: string | number | bigint): Promise<boolean> {
    assertAccountAddress(source, 'source');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_meta_tx_nonce_used' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTxWithScVals('query_meta_tx_nonce_used', [
          new Address(source).toScVal(),
          nativeToScVal(BigInt(nonce), { type: 'u64' }),
        ]),
      ),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to query meta-tx nonce: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    return scVal ? Boolean(scValToNative(scVal)) : false;
  }

  /**
   * Shared write path for calls authorised by the `source` account itself.
   * Follows the same hooks / timeout / `status: 'failed'` pattern as the
   * other mutating methods.
   */
  private async submitSourceCall(
    sdkMethod: string,
    contractMethod: string,
    source: string,
    sourceKeypair: Keypair,
    buildArgs: () => xdr.ScVal[],
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      sdkMethod,
      { source },
      async () => {
        try {
          assertAccountAddress(source, 'source');
          const args = buildArgs();

          const sourceAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: source },
            () => this.provider.getAccount(source),
          );

          const tx = new TransactionBuilder(sourceAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(this.contract.call(contractMethod, ...args))
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(sourceKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  // --- Cross-chain methods ---

  /**
   * Fund a C-address from a cross-chain event (called by the relayer service).
   * Requires at least `threshold` valid relayer signatures over the canonical payload hash.
   *
   * The payout comes from the contract's cross-chain liquidity reserve for
   * `asset`, not from accrued fees. If the reserve is smaller than the payout
   * the contract rejects it with `InsufficientCrossChainReserve`. Check it with
   * {@link getCrosschainReserve} and top it up with {@link fundCrosschainReserve}.
   */
  async fundCrosschain(
    options: CrossChainFundOptions,
    relayerKeypair: Keypair,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'fundCrosschain',
      { chainId: options.chainId, txHash: options.txHash, target: options.target, asset: options.asset, amount: options.amount },
      async () => {
        try {
          options.sigs.forEach((s, i) => {
            if (!/^[0-9a-f]{64}$/i.test(s.pubkey)) {
              throw new Error(`sigs[${i}].pubkey must be a 64-character hex string (32 bytes), got "${s.pubkey}"`);
            }
            if (!/^[0-9a-f]{128}$/i.test(s.signature)) {
              throw new Error(`sigs[${i}].signature must be a 128-character hex string (64 bytes), got "${s.signature}"`);
            }
          });

          const relayerAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: relayerKeypair.publicKey() },
            () => this.provider.getAccount(relayerKeypair.publicKey()),
          );

          const sigsScVal = xdr.ScVal.scvVec(
            options.sigs.map((s) => {
              const pubkeyBytes = Buffer.from(s.pubkey, 'hex');
              const sigBytes = Buffer.from(s.signature, 'hex');
              return xdr.ScVal.scvMap([
                new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('pubkey'), val: xdr.ScVal.scvBytes(pubkeyBytes) }),
                new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('signature'), val: xdr.ScVal.scvBytes(sigBytes) }),
              ]);
            }),
          );

          const txHashBytes = Buffer.from(options.txHash.replace('0x', ''), 'hex');

          const tx = new TransactionBuilder(relayerAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'fund_c_address_crosschain',
                nativeToScVal(options.chainId, { type: 'u32' }),
                xdr.ScVal.scvBytes(txHashBytes),
                new Address(options.target).toScVal(),
                new Address(options.asset).toScVal(),
                nativeToScVal(BigInt(options.amount), { type: 'i128' }),
                sigsScVal,
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'fund_c_address_crosschain' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(relayerKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'fund_c_address_crosschain' },
            () => this.provider.sendTransaction(preparedTx),
          );

          // `sendTransaction` returning anything other than PENDING (e.g. an
          // ERROR status from a sequence-number collision) carries no thrown
          // exception and no message by default — see issue #1155. Surface
          // at least the raw status so this doesn't collapse into an
          // information-free "unknown contract error" downstream.
          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
            ...(response.status !== 'PENDING' ? { error: `sendTransaction returned ${response.status}` } : {}),
          };
        } catch (error: any) {
          return { hash: '', status: 'failed', error: error.message || 'Unknown error', ...errorResultFields(error) };
        }
      },
    );
  }

  /**
   * Poll an already-submitted transaction until it reaches real ledger
   * finality. `fundCrosschain` (and every other mutating method) returns
   * `'pending'` as soon as Soroban RPC accepts the transaction into its
   * submission queue — that is NOT the same as the transaction having
   * actually applied (see issue #1153). It can still fail once applied (a
   * drained reserve, a sequence collision, exceeded resource/fee limits) or
   * expire without ever being included.
   *
   * Callers that must know the real outcome before treating an action as
   * done — for example, the relayer deciding whether it is safe to mark a
   * cross-chain nonce as processed — should call this with the `hash` from
   * a `'pending'` result and only treat `'success'` as final.
   *
   * @param hash - The transaction hash returned by the original submission.
   * @param contractMethod - Optional label passed through to observability hooks.
   */
  async confirmTransaction(hash: string, contractMethod?: string): Promise<ConfirmedTransactionResult<{}>> {
    try {
      const response = await this.pollTransaction(hash, contractMethod);
      if (response.status === 'FAILED') {
        return { hash, status: 'failed', error: `Transaction ${hash} failed on chain` };
      }
      return { hash, status: 'success' };
    } catch (error: any) {
      return { hash, status: 'failed', error: error.message || 'Failed while waiting for transaction confirmation' };
    }
  }

  /**
   * Deposit `amount` of `asset` from the admin into the cross-chain liquidity
   * reserve (`fund_crosschain_reserve(asset, amount)`). Admin only.
   *
   * Takes exactly two contract arguments and **no nonce**, unlike most admin
   * setters.
   */
  async fundCrosschainReserve(
    options: CrosschainReserveOptions,
    adminKeypair: Keypair,
  ): Promise<TransactionResult> {
    return this.submitAdminCall(
      'fundCrosschainReserve',
      'fund_crosschain_reserve',
      adminKeypair,
      { asset: options.asset, amount: options.amount },
      () => this.crosschainReserveArgs(options),
    );
  }

  /**
   * Withdraw unused liquidity from the cross-chain reserve back to the admin
   * (`withdraw_crosschain_reserve(asset, amount)`). Admin only, no nonce.
   * Fails with `InsufficientCrossChainReserve` if `amount` exceeds the reserve.
   */
  async withdrawCrosschainReserve(
    options: CrosschainReserveOptions,
    adminKeypair: Keypair,
  ): Promise<TransactionResult> {
    return this.submitAdminCall(
      'withdrawCrosschainReserve',
      'withdraw_crosschain_reserve',
      adminKeypair,
      { asset: options.asset, amount: options.amount },
      () => this.crosschainReserveArgs(options),
    );
  }

  /**
   * Current cross-chain reserve balance for `asset`
   * (`query_crosschain_reserve`), as a decimal string in the asset's
   * smallest unit.
   *
   * @throws {Error} On RPC or contract error.
   */
  async getCrosschainReserve(asset: string): Promise<string> {
    assertContractAddress(asset, 'asset');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_crosschain_reserve' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTxWithScVals('query_crosschain_reserve', [new Address(asset).toScVal()]),
      ),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to get cross-chain reserve: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    if (!scVal) throw new Error('Failed to get cross-chain reserve: no return value');
    return scValToNative(scVal).toString();
  }

  private crosschainReserveArgs(options: CrosschainReserveOptions): xdr.ScVal[] {
    assertContractAddress(options.asset, 'asset');
    const amount = BigInt(options.amount);
    if (amount <= 0n || amount > (1n << 127n) - 1n) {
      throw new Error('amount must be a positive i128');
    }
    return [new Address(options.asset).toScVal(), nativeToScVal(amount, { type: 'i128' })];
  }

  /**
   * Shared write path for admin calls added for #1134/#1135. Same hooks /
   * `config.timeout` / `status: 'failed'` pattern as the other mutating methods.
   */
  private async submitAdminCall(
    sdkMethod: string,
    contractMethod: string,
    adminKeypair: Keypair,
    params: Record<string, unknown>,
    buildArgs: () => xdr.ScVal[],
  ): Promise<TransactionResult> {
    return withTransactionHooks(this.hooks, sdkMethod, params, async () => {
      try {
        const args = buildArgs();
        const adminAccount = await withRpcHook(
          this.hooks,
          'getAccount',
          { address: adminKeypair.publicKey() },
          () => this.provider.getAccount(adminKeypair.publicKey()),
        );

        const tx = new TransactionBuilder(adminAccount, {
          fee: BASE_FEE,
          networkPassphrase: this.networkPassphrase,
        })
          .addOperation(this.contract.call(contractMethod, ...args))
          .setTimeout(this.config.timeout ?? 30)
          .build();

        const preparedTx = await withRpcHook(
          this.hooks,
          'prepareTransaction',
          { contractMethod },
          () => this.provider.prepareTransaction(tx),
        );
        preparedTx.sign(adminKeypair);

        const response = await withRpcHook(
          this.hooks,
          'sendTransaction',
          { contractMethod },
          () => this.provider.sendTransaction(preparedTx),
        );

        return {
          hash: response.hash,
          status: response.status === 'PENDING' ? 'pending' : 'failed',
        };
      } catch (error: any) {
        return { hash: '', status: 'failed', error: error.message || 'Unknown error', ...errorResultFields(error) };
      }
    });
  }

  /** 
   * Register an Ed25519 relayer public key on the contract (admin only).
   *
   * Registered relayers are authorised to submit attestation signatures for
   * cross-chain events via `fundCrosschain`.  After adding, update the threshold
   * with `setRelayerThreshold` if needed.
   *
   * @param options      - Contains the pubkey and optional admin nonce.
   * @param adminKeypair - Keypair of the admin account.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   */
  async addRelayer(options: RelayerManagementOptions, adminKeypair: Keypair): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'addRelayer',
      { pubkey: options.pubkey },
      async () => {
        try {
          assertRelayerPubkey(options.pubkey, 'pubkey');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );
          const tx = new TransactionBuilder(adminAccount, { fee: BASE_FEE, networkPassphrase: this.networkPassphrase })
            .addOperation(this.contract.call(
              'add_relayer',
              xdr.ScVal.scvBytes(Buffer.from(options.pubkey, 'hex')),
              this.optionalNonceToScVal(options.nonce),
            ))
            .setTimeout(this.config.timeout ?? 30)
            .build();
          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'add_relayer' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);
          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'add_relayer' },
            () => this.provider.sendTransaction(preparedTx),
          );
          return { hash: response.hash, status: response.status === 'PENDING' ? 'pending' : 'failed' };
        } catch (error: any) {
          return { hash: '', status: 'failed', error: error.message || 'Unknown error', ...errorResultFields(error) };
        }
      },
    );
  }

  /**
   * Remove a previously registered Ed25519 relayer public key (admin only).
   *
   * The removed key can no longer contribute valid signatures for cross-chain
   * attestations.  Ensure the remaining relayer set still meets the threshold
   * or lower the threshold first.
   *
   * @param options      - Contains the 32-byte Ed25519 pubkey as a hex string.
   * @param adminKeypair - Keypair of the admin account.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   */
  async removeRelayer(options: RelayerManagementOptions, adminKeypair: Keypair): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'removeRelayer',
      { pubkey: options.pubkey },
      async () => {
        try {
          assertRelayerPubkey(options.pubkey, 'pubkey');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );
          const tx = new TransactionBuilder(adminAccount, { fee: BASE_FEE, networkPassphrase: this.networkPassphrase })
            .addOperation(this.contract.call(
              'remove_relayer',
              xdr.ScVal.scvBytes(Buffer.from(options.pubkey, 'hex')),
              this.optionalNonceToScVal(options.nonce),
            ))
            .setTimeout(this.config.timeout ?? 30)
            .build();
          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'remove_relayer' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);
          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'remove_relayer' },
            () => this.provider.sendTransaction(preparedTx),
          );
          return { hash: response.hash, status: response.status === 'PENDING' ? 'pending' : 'failed' };
        } catch (error: any) {
          return { hash: '', status: 'failed', error: error.message || 'Unknown error', ...errorResultFields(error) };
        }
      },
    );
  }

  /**
   * Set the M-of-N relayer threshold (admin only).
   *
   * Cross-chain attestations require at least `threshold` valid signatures from
   * registered relayers.  Must not exceed the total number of registered relayers.
   *
   * @param threshold    - Minimum number of valid relayer signatures required.
   * @param adminKeypair - Keypair of the admin account.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   *
   * @example
   * ```ts
   * // Require 2-of-3 relayers
   * await sdk.setRelayerThreshold(2, adminKeypair);
   * ```
   */
  async setRelayerThreshold(
    threshold: number,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'setRelayerThreshold',
      { threshold, nonce },
      async () => {
        try {
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );
          const tx = new TransactionBuilder(adminAccount, { fee: BASE_FEE, networkPassphrase: this.networkPassphrase })
            .addOperation(this.contract.call(
              'set_relayer_threshold',
              nativeToScVal(threshold, { type: 'u32' }),
              this.optionalNonceToScVal(nonce),
            ))
            .setTimeout(this.config.timeout ?? 30)
            .build();
          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'set_relayer_threshold' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);
          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'set_relayer_threshold' },
            () => this.provider.sendTransaction(preparedTx),
          );
          return { hash: response.hash, status: response.status === 'PENDING' ? 'pending' : 'failed' };
        } catch (error: any) {
          return { hash: '', status: 'failed', error: error.message || 'Unknown error', ...errorResultFields(error) };
        }
      },
    );
  }

  /**
   * Query the current M-of-N relayer threshold.
   *
   * @returns The threshold as a `number` (M in M-of-N).
   *
   * @throws {Error} On RPC failure.
   */
  async queryRelayerThreshold(): Promise<number> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_relayer_threshold' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_relayer_threshold', []),
      ),
    );
    if ('error' in result && result.error) {
      throw new Error(`Failed to query relayer threshold: ${result.error}`);
    }
    const scVal = this.requireRetval(result, 'query_relayer_threshold');
    return Number(scValToNative(scVal));
  }

  /**
   * Check whether a given Ed25519 public key is a registered relayer.
   *
   * @param pubkeyHex - 32-byte Ed25519 public key as a lowercase hex string.
   *
   * @returns `true` if the pubkey is registered, `false` otherwise.
   *
   * @throws {Error} On RPC failure.
   */
  async queryIsRelayer(pubkeyHex: string): Promise<boolean> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_is_relayer' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_is_relayer', [Buffer.from(pubkeyHex, 'hex')]),
      ),
    );
    if ('error' in result && result.error) {
      throw new Error(`Failed to query relayer: ${result.error}`);
    }
    const scVal = this.requireRetval(result, 'query_is_relayer');
    return Boolean(scValToNative(scVal));
  }

  /**
   * Add a token contract address to the asset whitelist (admin only).
   *
   * Only whitelisted assets can be used in `fundCAddress` and batch calls.
   * Adding an asset that is already whitelisted is idempotent.
   *
   * @param asset        - Token contract C-address to whitelist.
   * @param adminKeypair - Keypair of the admin account.
   * @param nonce        - Optional sequential nonce to prevent replay.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   */
  async addAsset(
    asset: string,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'addAsset',
      { asset, nonce },
      async () => {
        try {
          assertContractAddress(asset, 'asset');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'add_asset',
                ...toScVals([new Address(asset)]),
                this.optionalNonceToScVal(nonce),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'add_asset' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'add_asset' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Remove a token contract address from the asset whitelist (admin only).
   *
   * After removal, funding calls that reference this asset return
   * `AssetNotWhitelisted`. Existing fee counters for the asset are retained.
   *
   * @param asset        - Token contract C-address to remove.
   * @param adminKeypair - Keypair of the admin account.
   * @param nonce        - Optional sequential nonce to prevent replay.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   */
  async removeAsset(
    asset: string,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'removeAsset',
      { asset, nonce },
      async () => {
        try {
          assertContractAddress(asset, 'asset');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'remove_asset',
                ...toScVals([new Address(asset)]),
                this.optionalNonceToScVal(nonce),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'remove_asset' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'remove_asset' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Add a DEX pool contract address to the swap-pool whitelist (admin only).
   *
   * Only whitelisted pools may appear in the `swap_route` passed to
   * `fundCAddressWithSwap`. Adding a pool that is already whitelisted is
   * idempotent.
   *
   * @param pool         - DEX pool contract C-address to whitelist.
   * @param adminKeypair - Keypair of the admin account.
   * @param nonce        - Optional sequential nonce to prevent replay.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   */
  async addSwapPool(
    pool: string,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'addSwapPool',
      { pool, nonce },
      async () => {
        try {
          assertContractAddress(pool, 'pool');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'add_swap_pool',
                ...toScVals([new Address(pool)]),
                this.optionalNonceToScVal(nonce),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'add_swap_pool' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'add_swap_pool' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Remove a DEX pool contract address from the swap-pool whitelist (admin only).
   *
   * After removal, `fundCAddressWithSwap` calls whose `swap_route` references
   * this pool return `PoolNotWhitelisted`.
   *
   * @param pool         - DEX pool contract C-address to remove.
   * @param adminKeypair - Keypair of the admin account.
   * @param nonce        - Optional sequential nonce to prevent replay.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   */
  async removeSwapPool(
    pool: string,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'removeSwapPool',
      { pool, nonce },
      async () => {
        try {
          assertContractAddress(pool, 'pool');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'remove_swap_pool',
                ...toScVals([new Address(pool)]),
                this.optionalNonceToScVal(nonce),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'remove_swap_pool' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'remove_swap_pool' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Set the daily transfer limit for a (source, asset) pair (admin only).
   *
   * A limit of `0` means transfers are unrestricted for that pair.
   * `fundCAddress` returns `DailyLimitExceeded` when the source's
   * cumulative daily volume for that asset exceeds the limit.
   *
   * @param source        - G-address of the source account.
   * @param asset         - Token contract C-address.
   * @param limitAmount   - Daily limit in the token's smallest unit (≥ 0).
   * @param adminKeypair  - Keypair of the admin account.
   * @param nonce         - Optional sequential nonce to prevent replay.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   */
  async setSourceDailyLimit(
    source: string,
    asset: string,
    limitAmount: string | number | bigint,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'setSourceDailyLimit',
      { source, asset, limitAmount, nonce },
      async () => {
        try {
          assertAccountAddress(source, 'source');
          assertContractAddress(asset, 'asset');
          const amount = BigInt(limitAmount);
          if (amount < 0n) throw new Error('limitAmount must be a non-negative i128');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'set_source_daily_limit',
                new Address(source).toScVal(),
                new Address(asset).toScVal(),
                nativeToScVal(amount, { type: 'i128' }),
                this.optionalNonceToScVal(nonce),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'set_source_daily_limit' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'set_source_daily_limit' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Set a per-asset fee cap in basis points (admin only).
   *
   * The effective fee for `asset` is `min(global_fee_bps, cap)`.
   * Useful for stablecoins or high-value assets where the global rate
   * would otherwise be too aggressive.
   *
   * @param asset        - Token contract C-address to cap.
   * @param maxFeeBps    - Cap in basis points (0–1000).
   * @param adminKeypair - Keypair of the admin account.
   * @param nonce        - Optional sequential nonce to prevent replay.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   */
  async setAssetFeeCap(
    asset: string,
    maxFeeBps: number,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'setAssetFeeCap',
      { asset, maxFeeBps, nonce },
      async () => {
        try {
          assertContractAddress(asset, 'asset');
          if (!Number.isInteger(maxFeeBps) || maxFeeBps < 0 || maxFeeBps > 1000) {
            throw new Error('maxFeeBps must be an integer between 0 and 1000');
          }
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'set_asset_fee_cap',
                new Address(asset).toScVal(),
                nativeToScVal(maxFeeBps, { type: 'u32' }),
                this.optionalNonceToScVal(nonce),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'set_asset_fee_cap' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'set_asset_fee_cap' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Set the global minimum transfer amount (admin only).
   *
   * `fundCAddress` rejects amounts below this value with `InvalidAmount`.
   * A value of `0` disables the minimum.
   *
   * @param amount       - Minimum amount in the token's smallest unit (≥ 0).
   * @param adminKeypair - Keypair of the admin account.
   * @param nonce        - Optional sequential nonce to prevent replay.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   */
  async setMinimumAmount(
    amount: string | number | bigint,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'setMinimumAmount',
      { amount, nonce },
      async () => {
        try {
          const amt = BigInt(amount);
          if (amt < 0n) throw new Error('amount must be a non-negative i128');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'set_minimum_amount',
                nativeToScVal(amt, { type: 'i128' }),
                this.optionalNonceToScVal(nonce),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'set_minimum_amount' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'set_minimum_amount' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  /**
   * Set the maximum withdrawable amount per `withdrawFees` transaction (admin only).
   *
   * `withdrawFees` returns `WithdrawExceedsLimit` when `amount` exceeds this
   * value. A value of `0` disables the limit.
   *
   * @param amount       - Max withdraw per tx in the token's smallest unit (≥ 0).
   * @param adminKeypair - Keypair of the admin account.
   * @param nonce        - Optional sequential nonce to prevent replay.
   *
   * @returns A {@link TransactionResult}.
   *
   * @throws Never — errors are returned as `status: 'failed'`.
   */
  async setMaxWithdrawPerTx(
    amount: string | number | bigint,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      'setMaxWithdrawPerTx',
      { amount, nonce },
      async () => {
        try {
          const amt = BigInt(amount);
          if (amt < 0n) throw new Error('amount must be a non-negative i128');
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                'set_max_withdraw_per_tx',
                nativeToScVal(amt, { type: 'i128' }),
                this.optionalNonceToScVal(nonce),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod: 'set_max_withdraw_per_tx' },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod: 'set_max_withdraw_per_tx' },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  // ---------------------------------------------------------------------------
  // Pagination helpers
  // ---------------------------------------------------------------------------

  /**
   * Encode a numeric offset as an opaque base64 cursor token.
   * @internal
   */
  private encodeCursor(offset: number): string {
    return Buffer.from(String(offset)).toString('base64');
  }

  /**
   * Decode a base64 cursor back to a numeric offset.
   * Returns 0 for an undefined/invalid cursor.
   * @internal
   */
  private decodeCursor(cursor?: string): number {
    if (!cursor) return 0;
    const n = parseInt(Buffer.from(cursor, 'base64').toString('utf8'), 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }

  /**
   * Return a paginated list of whitelisted asset contract addresses.
   *
   * Only whitelisted assets can be used in `fundCAddress` and batch calls.
   * Pagination happens on-chain: the cursor encodes the offset, and the
   * contract only returns up to `limit` entries starting at that offset.
   *
   * @param cursor - Opaque cursor from a previous call.  Omit to start from page 1.
   * @param limit  - Maximum items per page.  Defaults to 20.
   *
   * @returns A {@link PaginatedResult} containing asset C-addresses for this page.
   *
   * @throws {Error} On RPC failure.
   *
   * @example
   * ```ts
   * let page = await sdk.getWhitelistedAssets();
   * while (page.hasMore) {
   *   page = await sdk.getWhitelistedAssets(page.cursor);
   * }
   * ```
   */
  async getWhitelistedAssets(
    cursor?: string,
    limit = 20,
  ): Promise<PaginatedResult<string>> {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer');
    const effectiveLimit = Math.min(limit, 100);
    const offset = this.decodeCursor(cursor);
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_whitelisted_assets' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_whitelisted_assets', [
          nativeToScVal(offset, { type: 'u32' }),
          nativeToScVal(effectiveLimit, { type: 'u32' }),
        ]),
      ),
    );
    if ('error' in result && result.error) {
      throw new Error(`Failed to query whitelisted assets: ${result.error}`);
    }
    const scVal = (result as any).results?.[0]?.retval;
    const page: string[] = scVal
      ? (scValToNative(scVal) as Address[]).map((a) => a.toString())
      : [];
    const nextOffset = offset + page.length;
    return {
      items: page,
      cursor: page.length === effectiveLimit ? this.encodeCursor(nextOffset) : undefined,
      hasMore: page.length === effectiveLimit,
    };
  }

  /**
   * Check whether an address is on the blocklist.
   *
   * Blocklisted addresses cannot receive funds via `fundCAddress` or batch calls.
   * Transfers to them are silently skipped (in batch) or rejected (single).
   *
   * There is no contract call that lists the full blocklist — only a
   * per-address membership check (`query_is_blocked`) — so this replaces the
   * previous (non-functional) `getBlocklistedAddresses` listing method. Build
   * a full listing from indexer events instead, once blocklist events exist.
   *
   * @param address - The address to check.
   *
   * @returns `true` if `address` is blocklisted.
   *
   * @throws {Error} On RPC failure.
   */
  async isBlocked(address: string): Promise<boolean> {
    assertAddress(address, 'address');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_is_blocked' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_is_blocked', [new Address(address)]),
      ),
    );
    if ('error' in result && result.error) {
      throw new Error(`Failed to query blocklist status: ${result.error}`);
    }
    const scVal = this.requireRetval(result, 'query_is_blocked');
    return Boolean(scValToNative(scVal));
  }

  /**
   * Check whether an address is on the allowlist.
   *
   * When the contract is in allowlist mode, only allowlisted addresses can
   * receive funds.  Non-allowlisted targets in batch calls are skipped and
   * their amounts refunded to the source.
   *
   * There is no contract call that lists the full allowlist — only a
   * per-address membership check (`query_is_allowlisted`) — so this replaces
   * the previous (non-functional) `getAllowlistedAddresses` listing method.
   * Build a full listing from indexer events instead, once allowlist events
   * exist.
   *
   * @param address - The address to check.
   *
   * @returns `true` if `address` is allowlisted.
   *
   * @throws {Error} On RPC failure.
   */
  async isAllowlisted(address: string): Promise<boolean> {
    assertAddress(address, 'address');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_is_allowlisted' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_is_allowlisted', [new Address(address)]),
      ),
    );
    if ('error' in result && result.error) {
      throw new Error(`Failed to query allowlist status: ${result.error}`);
    }
    const scVal = this.requireRetval(result, 'query_is_allowlisted');
    return Boolean(scValToNative(scVal));
  }

  /**
   * Check whether a token contract address is on the asset whitelist.
   *
   * Only whitelisted assets can be used in `fundCAddress` and batch calls.
   *
   * @param asset - Token contract C-address to check.
   *
   * @returns `true` if `asset` is whitelisted.
   *
   * @throws {Error} On RPC failure.
   */
  async isAssetWhitelisted(asset: string): Promise<boolean> {
    assertContractAddress(asset, 'asset');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_is_asset_whitelisted' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_is_asset_whitelisted', [new Address(asset)]),
      ),
    );
    if ('error' in result && result.error) {
      throw new Error(`Failed to query asset whitelist status: ${result.error}`);
    }
    const scVal = (result as any).results?.[0]?.retval;
    return scVal ? Boolean(scValToNative(scVal)) : false;
  }

  /**
   * Check whether a DEX pool contract address is on the swap-pool whitelist.
   *
   * Only whitelisted pools may appear in the `swap_route` passed to
   * `fundCAddressWithSwap`.
   *
   * @param pool - DEX pool contract C-address to check.
   *
   * @returns `true` if `pool` is whitelisted.
   *
   * @throws {Error} On RPC failure.
   */
  async isPoolWhitelisted(pool: string): Promise<boolean> {
    assertContractAddress(pool, 'pool');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_is_pool_whitelisted' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_is_pool_whitelisted', [new Address(pool)]),
      ),
    );
    if ('error' in result && result.error) {
      throw new Error(`Failed to query pool whitelist status: ${result.error}`);
    }
    const scVal = (result as any).results?.[0]?.retval;
    return scVal ? Boolean(scValToNative(scVal)) : false;
  }

  /**
   * Query the daily transfer limit for a (source, asset) pair.
   *
   * Returns `'0'` if no limit has been configured, meaning transfers are
   * unrestricted for that pair.
   *
   * @param source - G-address of the source account.
   * @param asset  - Token contract C-address.
   *
   * @returns The daily limit in the token's smallest unit as a decimal string.
   *
   * @throws {Error} On RPC failure.
   */
  async querySourceDailyLimit(source: string, asset: string): Promise<string> {
    assertAccountAddress(source, 'source');
    assertContractAddress(asset, 'asset');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_source_daily_limit' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_source_daily_limit', [new Address(source), new Address(asset)]),
      ),
    );
    if ('error' in result && result.error) {
      throw new Error(`Failed to query source daily limit: ${result.error}`);
    }
    const scVal = (result as any).results?.[0]?.retval;
    return scVal ? scValToNative(scVal).toString() : '0';
  }

  /**
   * Query the per-asset fee cap in basis points.
   *
   * Returns `1000` (the contract-wide maximum) if no cap has been set,
   * meaning the global rate applies uncapped.
   *
   * @param asset - Token contract C-address.
   *
   * @returns The fee cap in basis points as a `number`.
   *
   * @throws {Error} On RPC failure.
   */
  async queryAssetFeeCap(asset: string): Promise<number> {
    assertContractAddress(asset, 'asset');
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_asset_fee_cap' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_asset_fee_cap', [new Address(asset)]),
      ),
    );
    if ('error' in result && result.error) {
      throw new Error(`Failed to query asset fee cap: ${result.error}`);
    }
    const scVal = (result as any).results?.[0]?.retval;
    return scVal ? Number(scValToNative(scVal)) : 0;
  }

  /**
   * Query the maximum withdrawable amount per `withdrawFees` transaction.
   *
   * Returns `'0'` if no limit has been configured, meaning there is no
   * per-transaction cap.
   *
   * @returns The max withdraw per tx as a decimal string.
   *
   * @throws {Error} On RPC failure.
   */
  async queryMaxWithdrawPerTx(): Promise<string> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_max_withdraw_per_tx' },
      () => this.provider.simulateTransaction(
        this.buildSimulationTx('query_max_withdraw_per_tx', []),
      ),
    );
    if ('error' in result && result.error) {
      throw new Error(`Failed to query max withdraw per tx: ${result.error}`);
    }
    const scVal = (result as any).results?.[0]?.retval;
    return scVal ? scValToNative(scVal).toString() : '0';
  }

  /**
   * Estimate the transaction cost for a `fundCAddress` call without submitting
   * it to the network.
   *
   * Runs `simulateTransaction` under the hood and extracts the Soroban resource
   * fee, the base inclusion fee, and the minimum account balance required.
   *
   * @param options - The `fundCAddress` call to price.
   * @returns The estimated fees plus the source account's minimum balance.
   *
   * @example
   * ```ts
   * const estimate = await sdk.estimateCost({
   *   source: keypair.publicKey(),
   *   target: 'CC...',
   *   asset: 'CD...',
   *   amount: '10000000',
   * });
   * console.log('Resource fee:', estimate.resourceFee, 'stroops');
   * console.log('Total fee:   ', estimate.fee, 'stroops');
   * console.log('Min balance: ', estimate.minBalance, 'stroops');
   * ```
   */
  async estimateCost(options: FundCOptions): Promise<CostEstimate> {
    assertAccountAddress(options.source, 'source');
    assertContractAddress(options.target, 'target');
    assertContractAddress(options.asset, 'asset');

    const start = Date.now();

    // Build a simulation transaction from a well-known zero-sequence account
    // so we don't need the caller to have an on-chain account just to estimate.
    const dummySource = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
    const dummyAccount = new Account(dummySource, '0');

    const nonceScVal = options.nonce === undefined
      ? xdr.ScVal.scvVoid()
      : nativeToScVal(BigInt(options.nonce), { type: 'u64' });
    const deadlineScVal = options.deadline === undefined
      ? xdr.ScVal.scvVoid()
      : nativeToScVal(BigInt(options.deadline), { type: 'u64' });

    const tx = new TransactionBuilder(dummyAccount, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(
        this.contract.call(
          'fund_c_address',
          ...toScVals([
            new Address(options.source),
            new Address(options.target),
            new Address(options.asset),
            { value: BigInt(options.amount), type: 'i128' },
          ]),
          nonceScVal,
          deadlineScVal,
        ),
      )
      .setTimeout(this.config.timeout ?? 30)
      .build();

    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'fund_c_address' },
      () => this.provider.simulateTransaction(tx),
    );
    const executionTimeMs = Date.now() - start;

    if ('error' in result && result.error) {
      throw new Error(`Cost estimation failed: ${result.error}`);
    }

    // Extract fees from simulation result
    // rpc.Api.SimulateTransactionSuccessResponse shape:
    //   minResourceFee: string   (resource fee in stroops)
    //   cost: { cpuInsns, memBytes }
    const simResult = result as any;

    const resourceFee: string =
      simResult.minResourceFee != null
        ? String(simResult.minResourceFee)
        : '0';

    const feeStats = await withRpcHook(
      this.hooks,
      'getFeeStats',
      { contractMethod: 'estimate_cost' },
      () => this.provider.getFeeStats(),
    );
    const inclusionFee = String(feeStats.sorobanInclusionFee?.p50 ?? BASE_FEE);

    // Total fee = inclusion + resource
    const totalFee = String(
      BigInt(inclusionFee) + BigInt(resourceFee),
    );

    // Minimum balance = (2 + numSubentries) * baseReserve. The two fixed
    // reserves cover the account entry itself; every trustline, offer, data
    // entry, or extra signer on the source account adds another one.
    const subentryCount = await this.getSubentryCount(options.source);
    const baseReserve = BigInt(this.config.baseReserveStroops ?? BASE_RESERVE_STROOPS);
    const minBalance = String(BigInt(2 + subentryCount) * baseReserve);

    return {
      fee: inclusionFee,
      inclusionFee,
      totalFee,
      minBalance,
      resourceFee,
      executionTimeMs,
    };
  }

  /**
   * Read the number of subentries held by an account.
   *
   * Reads the raw `AccountEntry` because Soroban RPC's `getAccount` only
   * surfaces the account ID and sequence number. An account that does not exist
   * on-chain yet has no subentries, so it reports 0.
   *
   * @internal
   */
  private async getSubentryCount(address: string): Promise<number> {
    const ledgerKey = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({
        accountId: Keypair.fromPublicKey(address).xdrAccountId(),
      }),
    );

    const response = await withRpcHook(
      this.hooks,
      'getLedgerEntries',
      { address },
      () => this.provider.getLedgerEntries(ledgerKey),
    );

    const entry = response.entries?.[0];
    if (!entry) return 0;
    return entry.val.account().numSubEntries();
  }

  /**
   * Convert JavaScript values to Soroban SCVals.
   */
  /** Returns the simulation retval or throws if the RPC response carried none. */
  private requireRetval(result: unknown, method: string): any {
    const scVal = (result as any)?.results?.[0]?.retval;
    if (!scVal) {
      throw new Error(`${method} returned no value`);
    }
    return scVal;
  }

  private buildSimulationTx(method: string, args: any[]) {
    return buildSharedSimTx(this.contract, method, args, this.networkPassphrase, this.config.timeout ?? 30);
  }

  private buildSimulationTxWithScVals(method: string, args: xdr.ScVal[]) {
    const source = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
    const account = new Account(source, '0');
    return new TransactionBuilder(account, {
      fee: '100',
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(this.config.timeout ?? 30)
      .build();
  }

  /**
   * A view of this SDK whose every network and polling call is cancelled by
   * `signal` (#1287). Calls made through it reject with an {@link AbortError}
   * once the signal fires, including calls already in flight; retry backoff
   * and confirmation polling timers are cleared.
   *
   * The view shares this instance's configuration; create one per operation
   * (for example per mounted UI component).
   *
   * @example
   * ```ts
   * const controller = new AbortController();
   * const pending = sdk.withSignal(controller.signal).queryTimelocked(id);
   * controller.abort(); // pending rejects with AbortError
   * ```
   */
  withSignal(signal: AbortSignal): OnboardingBridgeSDK {
    return this.scoped({ signal });
  }

  /**
   * Resolve `*AndWait` options to the instance that should run the call:
   * `this` when there is nothing to apply (or this view already applies it).
   */
  private forWait(options: WaitOptions): OnboardingBridgeSDK {
    const { signal, sponsor } = options ?? {};
    throwIfAborted(signal);
    if ((!signal || signal === this.abortSignal) && !sponsor) return this;
    return this.scoped({ signal: signal ?? this.abortSignal, sponsor });
  }

  /** A view with its provider bound to `signal` and/or paying fees through `sponsor`. */
  private scoped(options: WaitOptions): OnboardingBridgeSDK {
    const { signal, sponsor } = options;
    let provider = this.provider;
    if (signal) provider = abortableProvider(rewrapRpcRetry(provider, { signal }), signal);
    if (sponsor) provider = sponsoringProvider(provider, toSponsor(sponsor));
    return scopedView(this, { provider, abortSignal: signal }, signal);
  }

  /**
   * Polls getTransaction until the transaction leaves NOT_FOUND. Gives up after
   * the transaction time bound (config.timeout) plus slack, since an expired or
   * dropped transaction will never be found.
   */
  private async pollTransaction(hash: string, contractMethod?: string): Promise<any> {
    const intervalMs = 1000;
    const timeoutSeconds = this.config.timeout ?? 30;
    const maxSeconds = timeoutSeconds + 10;
    const maxAttempts = Math.max(1, Math.ceil((maxSeconds * 1000) / intervalMs));
    const fetchOnce = () =>
      withRpcHook(
        this.hooks,
        'getTransaction',
        { hash, ...(contractMethod ? { contractMethod } : {}) },
        () => this.provider.getTransaction(hash),
      );

    let response = await fetchOnce();
    for (let attempt = 0; response.status === 'NOT_FOUND' && attempt < maxAttempts; attempt++) {
      // Cleared at once on abort, so a cancelled wait leaves no timer behind (#1287).
      await abortableDelay(intervalMs, this.abortSignal);
      response = await fetchOnce();
    }
    if (response.status === 'NOT_FOUND') {
      throw new Error(`Transaction ${hash} not found after ${maxSeconds}s (expired or dropped)`);
    }
    return response;
  }

  private async waitForContractReturnValue<T>(
    submitted: TransactionResult,
    method: string,
    decode: (returnValue: xdr.ScVal) => T,
  ): Promise<ConfirmedTransactionResult<T>> {
    if (submitted.status === 'failed') {
      return { hash: submitted.hash, status: 'failed', error: submitted.error };
    }

    try {
      const response = await this.pollTransaction(submitted.hash, method);

      if (response.status === 'FAILED') {
        // Known limitation: unlike the pre-submission errors handled by
        // errorResultFields() (which parse an `Error(Contract, #N)` string
        // thrown synchronously from simulate/prepare), the contract's panic
        // code for an on-chain-failed transaction is not in a plain string
        // here — Soroban RPC's getTransaction only exposes it via decoding
        // diagnostic events / resultMetaXdr, which this SDK does not parse
        // anywhere today. So no errorCode/errorName can be attached to this
        // branch without adding real XDR diagnostic-event decoding.
        return {
          hash: submitted.hash,
          status: 'failed',
          error: `Transaction ${submitted.hash} failed on chain`,
        };
      }

      if (!response.returnValue) {
        throw new Error(`Confirmed ${method} transaction did not include a return value`);
      }

      return {
        hash: submitted.hash,
        status: 'success',
        ...decode(response.returnValue),
      };
    } catch (error: any) {
      return {
        hash: submitted.hash,
        status: 'failed',
        error: error.message || 'Failed while waiting for transaction confirmation',
        ...errorResultFields(error),
      };
    }
  }

  private decodeU64ReturnValue(returnValue: xdr.ScVal): bigint {
    const value = scValToNative(returnValue);
    if (typeof value !== 'bigint' && typeof value !== 'number' && typeof value !== 'string') {
      throw new Error('Expected a u64 transaction return value');
    }
    const decoded = BigInt(value);
    if (decoded < 0n || decoded > 0xffff_ffff_ffff_ffffn) {
      throw new Error('Transaction return value is outside the u64 range');
    }
    return decoded;
  }

  private decodeU32ReturnValue(returnValue: xdr.ScVal): number {
    const value = this.decodeU64ReturnValue(returnValue);
    if (value > 0xffff_ffffn) {
      throw new Error('Transaction return value is outside the u32 range');
    }
    return Number(value);
  }

  private async submitAdminWasmHashMutation(
    hookName: string,
    contractMethod: string,
    wasmHash: string,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return withTransactionHooks(
      this.hooks,
      hookName,
      { wasmHash, nonce },
      async () => {
        try {
          const adminAccount = await withRpcHook(
            this.hooks,
            'getAccount',
            { address: adminKeypair.publicKey() },
            () => this.provider.getAccount(adminKeypair.publicKey()),
          );

          const tx = new TransactionBuilder(adminAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .addOperation(
              this.contract.call(
                contractMethod,
                this.hexBytesToScVal(wasmHash, 32, 'wasmHash'),
                this.optionalNonceToScVal(nonce),
              ),
            )
            .setTimeout(this.config.timeout ?? 30)
            .build();

          const preparedTx = await withRpcHook(
            this.hooks,
            'prepareTransaction',
            { contractMethod },
            () => this.provider.prepareTransaction(tx),
          );
          preparedTx.sign(adminKeypair);

          const response = await withRpcHook(
            this.hooks,
            'sendTransaction',
            { contractMethod },
            () => this.provider.sendTransaction(preparedTx),
          );

          return {
            hash: response.hash,
            status: response.status === 'PENDING' ? 'pending' : 'failed',
          };
        } catch (error: any) {
          return {
            hash: '',
            status: 'failed',
            error: error.message || 'Unknown error',
            ...errorResultFields(error),
          };
        }
      },
    );
  }

  // --- TTL maintenance ---

  /**
   * Extend the contract's instance-storage TTL (`extend_instance_ttl`). Admin only.
   *
   * @param ttl          - Target TTL in ledgers (`u32`), capped by the configured max.
   * @param adminKeypair - Admin keypair.
   * @param nonce        - Optional sequential admin nonce (`void` when omitted).
   */
  async extendInstanceTtl(
    ttl: number,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return this.submitTtlCall('extendInstanceTtl', 'extend_instance_ttl', adminKeypair, { ttl, nonce }, () => [
      this.u32ToScVal(ttl, 'ttl'),
      this.optionalNonceToScVal(nonce),
    ]);
  }

  /**
   * Extend the TTL of the persistent entries keyed by `keyAsset`
   * (`extend_persistent_ttl`). Admin only.
   */
  async extendPersistentTtl(
    keyAsset: string,
    ttl: number,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return this.submitTtlCall('extendPersistentTtl', 'extend_persistent_ttl', adminKeypair, { keyAsset, ttl, nonce }, () => {
      assertContractAddress(keyAsset, 'keyAsset');
      return [new Address(keyAsset).toScVal(), this.u32ToScVal(ttl, 'ttl'), this.optionalNonceToScVal(nonce)];
    });
  }

  /**
   * Extend the TTL of the per-source persistent entries for `(source, asset)`
   * (`extend_source_persistent_ttl`). Admin only.
   */
  async extendSourcePersistentTtl(
    source: string,
    asset: string,
    ttl: number,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return this.submitTtlCall(
      'extendSourcePersistentTtl',
      'extend_source_persistent_ttl',
      adminKeypair,
      { source, asset, ttl, nonce },
      () => {
        assertAddress(source, 'source');
        assertContractAddress(asset, 'asset');
        return [
          new Address(source).toScVal(),
          new Address(asset).toScVal(),
          this.u32ToScVal(ttl, 'ttl'),
          this.optionalNonceToScVal(nonce),
        ];
      },
    );
  }

  /**
   * Extend the TTL of a timelock entry (`extend_timelock_ttl`). Takes no nonce
   * and needs no admin auth: any account can pay to keep a timelock with a
   * distant `release_time` from being archived before it is claimable.
   */
  async extendTimelockTtl(
    id: string | number | bigint,
    ttl: number,
    signerKeypair: Keypair,
  ): Promise<TransactionResult> {
    return this.submitTtlCall('extendTimelockTtl', 'extend_timelock_ttl', signerKeypair, { id, ttl }, () => [
      this.u64ToScVal(id, 'id'),
      this.u32ToScVal(ttl, 'ttl'),
    ]);
  }

  /**
   * Extend the TTL of a commit-reveal commitment (`extend_commitment_ttl`).
   * No nonce, no admin auth.
   */
  async extendCommitmentTtl(
    id: string | number | bigint,
    ttl: number,
    signerKeypair: Keypair,
  ): Promise<TransactionResult> {
    return this.submitTtlCall('extendCommitmentTtl', 'extend_commitment_ttl', signerKeypair, { id, ttl }, () => [
      this.u64ToScVal(id, 'id'),
      this.u32ToScVal(ttl, 'ttl'),
    ]);
  }

  /**
   * Extend the TTL of a relayer registration (`extend_relayer_ttl`).
   * No nonce, no admin auth.
   *
   * @param pubkeyHex - The relayer's 32-byte Ed25519 key as 64 lowercase hex chars.
   */
  async extendRelayerTtl(
    pubkeyHex: string,
    ttl: number,
    signerKeypair: Keypair,
  ): Promise<TransactionResult> {
    return this.submitTtlCall('extendRelayerTtl', 'extend_relayer_ttl', signerKeypair, { pubkey: pubkeyHex, ttl }, () => {
      assertRelayerPubkey(pubkeyHex, 'pubkeyHex');
      return [xdr.ScVal.scvBytes(Buffer.from(pubkeyHex, 'hex')), this.u32ToScVal(ttl, 'ttl')];
    });
  }

  /** Set the maximum instance-storage TTL (`set_max_instance_ttl`). Admin only. */
  async setMaxInstanceTtl(
    ttl: number,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return this.submitTtlCall('setMaxInstanceTtl', 'set_max_instance_ttl', adminKeypair, { ttl, nonce }, () => [
      this.u32ToScVal(ttl, 'ttl'),
      this.optionalNonceToScVal(nonce),
    ]);
  }

  /** Set the maximum persistent-storage TTL (`set_max_persistent_ttl`). Admin only. */
  async setMaxPersistentTtl(
    ttl: number,
    adminKeypair: Keypair,
    nonce?: string | number | bigint,
  ): Promise<TransactionResult> {
    return this.submitTtlCall('setMaxPersistentTtl', 'set_max_persistent_ttl', adminKeypair, { ttl, nonce }, () => [
      this.u32ToScVal(ttl, 'ttl'),
      this.optionalNonceToScVal(nonce),
    ]);
  }

  /**
   * Read the TTL configuration (`query_ttl_config`).
   *
   * @returns `maxInstanceTtl` and `maxPersistentTtl` (the configurable caps),
   *   `hardCeiling` (`MAX_ALLOWED_TTL`) and `criticalThreshold`
   *   (`CRITICAL_ENTRY_TTL_THRESHOLD`), all in ledgers.
   */
  async queryTtlConfig(): Promise<TtlConfig> {
    const result = await withRpcHook(
      this.hooks,
      'simulateTransaction',
      { contractMethod: 'query_ttl_config' },
      () => this.provider.simulateTransaction(this.buildSimulationTx('query_ttl_config', [])),
    );

    if ('error' in result && result.error) {
      throw new Error(`Failed to query TTL config: ${result.error}`);
    }

    const scVal = (result as any).results?.[0]?.retval;
    if (!scVal) throw new Error('Failed to query TTL config: no return value');
    const [maxInstanceTtl, maxPersistentTtl, hardCeiling, criticalThreshold] =
      scValToNative(scVal) as Array<number | bigint>;
    return {
      maxInstanceTtl: Number(maxInstanceTtl),
      maxPersistentTtl: Number(maxPersistentTtl),
      hardCeiling: Number(hardCeiling),
      criticalThreshold: Number(criticalThreshold),
    };
  }

  private u32ToScVal(value: number, field: string): xdr.ScVal {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new Error(`${field} must be a u32 integer`);
    }
    return nativeToScVal(value, { type: 'u32' });
  }

  private u64ToScVal(value: string | number | bigint, field: string): xdr.ScVal {
    const big = BigInt(value);
    if (big < 0n || big > (1n << 64n) - 1n) throw new Error(`${field} must fit a u64`);
    return nativeToScVal(big, { type: 'u64' });
  }

  /**
   * Shared write path for the TTL wrappers: validates and encodes the
   * arguments, then follows the usual hooks / `config.timeout` /
   * `status: 'failed'` pattern.
   */
  private async submitTtlCall(
    sdkMethod: string,
    contractMethod: string,
    signerKeypair: Keypair,
    params: Record<string, unknown>,
    buildArgs: () => xdr.ScVal[],
  ): Promise<TransactionResult> {
    return withTransactionHooks(this.hooks, sdkMethod, params, async () => {
      try {
        const args = buildArgs();
        const signerAccount = await withRpcHook(
          this.hooks,
          'getAccount',
          { address: signerKeypair.publicKey() },
          () => this.provider.getAccount(signerKeypair.publicKey()),
        );

        const tx = new TransactionBuilder(signerAccount, {
          fee: BASE_FEE,
          networkPassphrase: this.networkPassphrase,
        })
          .addOperation(this.contract.call(contractMethod, ...args))
          .setTimeout(this.config.timeout ?? 30)
          .build();

        const preparedTx = await withRpcHook(
          this.hooks,
          'prepareTransaction',
          { contractMethod },
          () => this.provider.prepareTransaction(tx),
        );
        preparedTx.sign(signerKeypair);

        const response = await withRpcHook(
          this.hooks,
          'sendTransaction',
          { contractMethod },
          () => this.provider.sendTransaction(preparedTx),
        );

        return {
          hash: response.hash,
          status: response.status === 'PENDING' ? 'pending' : 'failed',
        };
      } catch (error: any) {
        return { hash: '', status: 'failed', error: error.message || 'Unknown error', ...errorResultFields(error) };
      }
    });
  }

  private hexBytesToScVal(hex: string, expectedBytes: number, fieldName: string): xdr.ScVal {
    if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== expectedBytes * 2) {
      throw new Error(`${fieldName} must be a ${expectedBytes}-byte hex string`);
    }
    return xdr.ScVal.scvBytes(Buffer.from(hex, 'hex'));
  }

  private optionalNonceToScVal(nonce?: string | number | bigint): xdr.ScVal {
    return nonce === undefined
      ? xdr.ScVal.scvVoid()
      : nativeToScVal(BigInt(nonce), { type: 'u64' });
  }

  private metaFundParamsToScVal(params: MetaFundParams): xdr.ScVal {
    // Soroban `ScMap` entries must be sorted by key (canonical XDR encoding);
    // the host rejects maps whose keys are out of order. Build the entries
    // via `scMapEntry` and sort them rather than relying on declaration order.
    return this.sortedScMap([
      this.scMapEntry('network_id', this.hexBytesToScVal(params.networkId, 32, 'networkId')),
      this.scMapEntry('source', new Address(params.source).toScVal()),
      this.scMapEntry('target', new Address(params.target).toScVal()),
      this.scMapEntry('asset', new Address(params.asset).toScVal()),
      this.scMapEntry('amount', nativeToScVal(BigInt(params.amount), { type: 'i128' })),
      this.scMapEntry('nonce', nativeToScVal(BigInt(params.nonce), { type: 'u64' })),
      this.scMapEntry('deadline', nativeToScVal(BigInt(params.deadline), { type: 'u64' })),
    ]);
  }

  private scMapEntry(key: string, val: xdr.ScVal): xdr.ScMapEntry {
    return new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol(key),
      val,
    });
  }

  /**
   * Sorts `ScMapEntry` values by their (symbol) key and wraps them in an
   * `ScVal` map. Soroban's canonical XDR encoding requires map keys to be
   * sorted; the host rejects maps whose keys are out of order. Use this
   * (instead of `xdr.ScVal.scvMap` directly) for every struct encoder that
   * builds an `ScMap` from field entries.
   */
  private sortedScMap(entries: xdr.ScMapEntry[]): xdr.ScVal {
    const sorted = [...entries].sort((a, b) => {
      const aKey = a.key().sym().toString();
      const bKey = b.key().sym().toString();
      return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
    });
    return xdr.ScVal.scvMap(sorted);
  }

  private bytesToHex(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value instanceof Uint8Array) return Buffer.from(value).toString('hex');
    if (Buffer.isBuffer(value)) return value.toString('hex');
    if (value && typeof (value as any).toString === 'function') {
      return (value as any).toString('hex');
    }
    return '';
  }

  private feeTierToScVal(tier: FeeTier): xdr.ScVal {
    return this.sortedScMap([
      this.scMapEntry('fee_bps', nativeToScVal(tier.fee_bps, { type: 'u32' })),
      this.scMapEntry('max_volume', nativeToScVal(BigInt(tier.max_volume), { type: 'i128' })),
      this.scMapEntry('min_volume', nativeToScVal(BigInt(tier.min_volume), { type: 'i128' })),
    ]);
  }
}
