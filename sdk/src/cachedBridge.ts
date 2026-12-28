/**
 * Cached SDK wrapper for the OnboardingBridge contract.
 *
 * This wrapper caches a small set of expensive read-only view methods and
 * invalidates them automatically when any state-changing transaction succeeds.
 */
import {
  BridgeConfig,
  TransactionResult,
} from './types';
import { assertAccountAddress, assertContractAddress, assertSingleHopSwapRoute } from './validate';
import { withRpcRetry } from './retry';
import {
  rpc,
  Contract,
  xdr,
  Address,
  Keypair,
  nativeToScVal,
  scValToNative,
  TransactionBuilder,
  BASE_FEE,
} from '@stellar/stellar-sdk';
import { Buffer } from 'buffer';
import { ICacheProvider, InMemoryCache } from './cache';
import { toScVals, buildSimulationTx as buildSharedSimTx } from './encoding';

/** The read-only calls {@link CachedContractClient} caches. */
export type CacheKey =
  | 'getFee'
  | 'getFeeCollector'
  | 'getAdmin'
  | 'isInitialized';

/** Options for {@link CachedContractClient}: the cache backend (in memory by default) and per-call TTLs in milliseconds. */
export interface CacheOptions {
  provider?: ICacheProvider;
  ttlMs?: Partial<Record<CacheKey, number>>;
}

const DEFAULT_TTL_MS: Record<CacheKey, number> = {
  getFee: 5 * 60 * 1000,
  getFeeCollector: 24 * 60 * 60 * 1000,
  getAdmin: 24 * 60 * 60 * 1000,
  isInitialized: 5 * 60 * 1000,
};

const CACHE_KEYS: CacheKey[] = [
  'getFee',
  'getFeeCollector',
  'getAdmin',
  'isInitialized',
];

/**
 * Build the per-client cache namespace so two clients sharing one
 * {@link ICacheProvider} (e.g. a single Redis instance backing both a
 * testnet and a mainnet deployment) cannot read or overwrite each other's
 * entries.
 *
 * The prefix is derived from the wire identity of the deployment: the
 * network passphrase plus the contract id. Two clients that target the
 * same network + contract legitimately share a cache; any other
 * combination is isolated.
 */
function cacheKeyPrefix(config: BridgeConfig): string {
  return `${config.networkPassphrase}:${config.contractId}:`;
}

/**
 * CachedContractClient caches a small set of view methods while delegating
 * all transaction logic to the underlying OnboardingBridge SDK implementation.
 */
export class CachedContractClient {
  private sdk: any;
  private cache: ICacheProvider;
  private ttls: Record<CacheKey, number>;
  private cachePrefix: string;

  constructor(config: BridgeConfig, options: CacheOptions = {}) {
    this.cache = options.provider ?? new InMemoryCache();
    this.ttls = { ...DEFAULT_TTL_MS, ...(options.ttlMs ?? {}) };
    this.cachePrefix = cacheKeyPrefix(config);

    this.sdk = new ContractClient(config, this.cache, this.ttls);
  }

  /**
   * Cached wrappers for the supported read-only SDK methods.
   */
  async getFee(): Promise<number> {
    return this.sdk.getFee();
  }

  /** The fee collector address, cached (default TTL 24 hours). */
  async getFeeCollector(): Promise<string> {
    return this.sdk.getFeeCollector();
  }

  /** The admin address, cached (default TTL 24 hours). */
  async getAdmin(): Promise<string> {
    return this.sdk.getAdmin();
  }

  /** Whether the contract is initialised, cached (default TTL 5 minutes). */
  async isInitialized(): Promise<boolean> {
    return this.sdk.isInitialized();
  }

  /**
   * Returns the wrapped ContractClient with a curated subset of transaction
   * methods: fundCAddress, fundCAddressWithSwap, withdrawFees, setFee,
   * setFeeCollector, setAdmin, and upgrade.
   *
   * For the full set of SDK methods (batch operations, cross-chain, relayers,
   * paginated queries, etc.), use
   * {@link OnboardingBridgeSDK} directly.
   */
  get client() {
    return this.sdk;
  }

  /**
   * Invalidate cached values by key.
   *
   * Deletes only the entries owned by this client (i.e. those written under
   * this deployment's `${networkPassphrase}:${contractId}` prefix). It never
   * calls `provider.clear()`, so an `invalidateCache()` on a shared backend
   * cannot wipe another client's entries.
   */
  async invalidateCache(keys?: CacheKey | CacheKey[]): Promise<void> {
    const keysToDelete: CacheKey[] = keys
      ? Array.isArray(keys)
        ? keys
        : [keys]
      : [...CACHE_KEYS];

    await Promise.all(
      keysToDelete.map((key) => this.cache.delete(`${this.cachePrefix}${key}`)),
    );
  }
}

class ContractClient {
  private config: BridgeConfig;
  private cache: ICacheProvider;
  private ttls: Record<CacheKey, number>;
  private sdk: any;
  private contract: Contract;
  private provider: rpc.Server;
  private networkPassphrase: string;
  private cachePrefix: string;
  /**
   * In-flight reads keyed by physical cache key. Concurrent identical reads
   * share one promise so parallel callers hit the RPC only once. Entries are
   * removed as soon as the read settles, so errors are never cached and a
   * caller that abandons its await cannot cancel the shared request.
   */
  private inFlight = new Map<string, Promise<unknown>>();

  constructor(config: BridgeConfig, cache: ICacheProvider, ttls: Record<CacheKey, number>) {
    assertContractAddress(config.contractId, 'contractId');
    this.config = config;
    this.cache = cache;
    this.ttls = ttls;
    this.contract = new Contract(config.contractId);
    this.provider = withRpcRetry(
      new rpc.Server(config.rpcUrl, { ...config.rpcOptions, allowHttp: config.allowHttp ?? config.rpcOptions?.allowHttp }),
      config.retry,
    );
    this.networkPassphrase = config.networkPassphrase;
    this.cachePrefix = cacheKeyPrefix(config);
  }

  /** Return the physical cache key for a logical cache slot. */
  private scopeKey(key: CacheKey): string {
    return `${this.cachePrefix}${key}`;
  }

  /**
   * Deduplicate concurrent identical reads: while a read for `storageKey` is
   * in flight, later callers await the same promise instead of issuing another
   * RPC call. The entry is dropped once the read settles (success or failure),
   * so failures are never cached and a cancelled caller cannot abort the
   * request other callers are awaiting.
   */
  private dedupe<T>(storageKey: string, read: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(storageKey);
    if (existing) {
      return existing as Promise<T>;
    }

    const pending = (async () => {
      try {
        return await read();
      } finally {
        this.inFlight.delete(storageKey);
      }
    })();

    this.inFlight.set(storageKey, pending);
    return pending;
  }

  async getFee(): Promise<number> {
    const cacheKey: CacheKey = 'getFee';
    const storageKey = this.scopeKey(cacheKey);
    return this.dedupe(storageKey, async () => {
      const cached = await this.cache.get<number>(storageKey);
      if (cached !== undefined) {
        return cached;
      }

      const result = await this.provider.simulateTransaction(
        this.buildSimulationTx('query_fee_bps', []),
      );
      if ('error' in result && result.error) {
        throw new Error(`Failed to get fee: ${result.error}`);
      }

      const scVal = (result as any).results?.[0]?.retval;
      if (!scVal) throw new Error('query_fee_bps returned no value');
      const fee = Number(scValToNative(scVal));
      await this.cache.set(storageKey, fee, this.ttls[cacheKey]);
      return fee;
    });
  }

  async getFeeCollector(): Promise<string> {
    const cacheKey: CacheKey = 'getFeeCollector';
    const storageKey = this.scopeKey(cacheKey);
    return this.dedupe(storageKey, async () => {
      const cached = await this.cache.get<string>(storageKey);
      if (cached !== undefined) {
        return cached;
      }

      const result = await this.provider.simulateTransaction(
        this.buildSimulationTx('query_fee_collector', []),
      );
      if ('error' in result && result.error) {
        throw new Error(`Failed to get fee collector: ${result.error}`);
      }

      const scVal = (result as any).results?.[0]?.retval;
      if (!scVal) throw new Error('query_fee_collector returned no value');
      const feeCollector = scValToNative(scVal).toString();
      await this.cache.set(storageKey, feeCollector, this.ttls[cacheKey]);
      return feeCollector;
    });
  }

  async getAdmin(): Promise<string> {
    const cacheKey: CacheKey = 'getAdmin';
    const storageKey = this.scopeKey(cacheKey);
    return this.dedupe(storageKey, async () => {
      const cached = await this.cache.get<string>(storageKey);
      if (cached !== undefined) {
        return cached;
      }

      const result = await this.provider.simulateTransaction(
        this.buildSimulationTx('query_admin', []),
      );
      if ('error' in result && result.error) {
        throw new Error(`Failed to get admin: ${result.error}`);
      }

      const scVal = (result as any).results?.[0]?.retval;
      if (!scVal) throw new Error('query_admin returned no value');
      const admin = scValToNative(scVal).toString();
      await this.cache.set(storageKey, admin, this.ttls[cacheKey]);
      return admin;
    });
  }

  async isInitialized(): Promise<boolean> {
    const cacheKey: CacheKey = 'isInitialized';
    const storageKey = this.scopeKey(cacheKey);
    return this.dedupe(storageKey, async () => {
      const cached = await this.cache.get<boolean>(storageKey);
      if (cached !== undefined) {
        return cached;
      }

      const result = await this.provider.simulateTransaction(
        this.buildSimulationTx('query_is_initialized', []),
      );
      if ('error' in result && result.error) {
        throw new Error(`Failed to check initialization: ${result.error}`);
      }

      const scVal = (result as any).results?.[0]?.retval;
      if (!scVal) throw new Error('query_is_initialized returned no value');
      const initialized = Boolean(scValToNative(scVal));
      await this.cache.set(storageKey, initialized, this.ttls[cacheKey]);
      return initialized;
    });
  }

  private async submitMutation(
    method: string,
    transactionBuilder: TransactionBuilder,
    signer: Keypair,
  ): Promise<TransactionResult> {
    const account = await this.provider.getAccount(signer.publicKey());
    const tx = transactionBuilder
      .setTimeout(this.config.timeout ?? 30)
      .build();
    const preparedTx = await this.provider.prepareTransaction(tx);
    preparedTx.sign(signer);
    const response = await this.provider.sendTransaction(preparedTx);

    if (response.status === 'PENDING') {
      await Promise.all(CACHE_KEYS.map((key) => this.cache.delete(this.scopeKey(key))));
      void this.invalidateAfterConfirmation(response.hash);
    }

    return {
      hash: response.hash,
      status: response.status === 'PENDING' ? 'pending' : 'failed',
    };
  }

  private async invalidateAfterConfirmation(hash: string): Promise<void> {
    try {
      let result = await this.provider.getTransaction(hash);
      const maxAttempts = Math.max(1, (this.config.timeout ?? 30) * 2);
      let attempts = 0;
      while (result.status === 'NOT_FOUND' && attempts < maxAttempts) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          if (typeof timer.unref === 'function') timer.unref();
        });
        attempts += 1;
        result = await this.provider.getTransaction(hash);
      }
      if (result.status === 'NOT_FOUND') return;
      await Promise.all(CACHE_KEYS.map((key) => this.cache.delete(this.scopeKey(key))));
    } catch {
      // Cache was already invalidated on submission; confirmation invalidation
      // is best-effort and must not surface as an unhandled background error.
    }
  }

  async fundCAddress(options: any, sourceKeypair: Keypair): Promise<TransactionResult> {
    assertAccountAddress(options.source, 'source');
    assertContractAddress(options.target, 'target');
    assertContractAddress(options.asset, 'asset');

    const sourceAccount = await this.provider.getAccount(options.source);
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
          options.nonce === undefined ? xdr.ScVal.scvVoid() : nativeToScVal(BigInt(options.nonce), { type: 'u64' }),
          options.deadline === undefined ? xdr.ScVal.scvVoid() : nativeToScVal(BigInt(options.deadline), { type: 'u64' }),
        ),
      );

    return this.submitMutation('fundCAddress', tx, sourceKeypair);
  }

  async fundCAddressWithSwap(options: any, sourceKeypair: Keypair): Promise<TransactionResult> {
    // The contract only supports single-hop swaps; reject other route lengths
    // before any RPC call instead of failing on-chain with MultiHopNotSupported.
    try {
      assertSingleHopSwapRoute(options.swapRoute);
    } catch (error: any) {
      return { hash: '', status: 'failed', error: error.message };
    }
    assertAccountAddress(options.source, 'source');
    assertContractAddress(options.target, 'target');
    assertContractAddress(options.sourceAsset, 'sourceAsset');
    assertContractAddress(options.targetAsset, 'targetAsset');
    options.swapRoute.forEach((p: string, i: number) => assertContractAddress(p, `swapRoute[${i}]`));

    const sourceAccount = await this.provider.getAccount(options.source);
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
            options.swapRoute.map((address: string) => new Address(address)),
          ]),
          options.nonce === undefined ? xdr.ScVal.scvVoid() : nativeToScVal(BigInt(options.nonce), { type: 'u64' }),
          options.deadline === undefined ? xdr.ScVal.scvVoid() : nativeToScVal(BigInt(options.deadline), { type: 'u64' }),
        ),
      );

    return this.submitMutation('fundCAddressWithSwap', tx, sourceKeypair);
  }

  async withdrawFees(options: any, sourceKeypair: Keypair): Promise<TransactionResult> {
    assertContractAddress(options.asset, 'asset');
    const sourceAccount = await this.provider.getAccount(sourceKeypair.publicKey());

    const tx = new TransactionBuilder(sourceAccount, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(
        this.contract.call('withdraw_fees', ...toScVals([
          new Address(options.asset),
          { value: BigInt(options.amount), type: 'i128' },
        ]),
          options.nonce === undefined ? xdr.ScVal.scvVoid() : nativeToScVal(BigInt(options.nonce), { type: 'u64' })),
      );

    return this.submitMutation('withdrawFees', tx, sourceKeypair);
  }

  async setFee(newFeeBps: number, adminKeypair: Keypair): Promise<TransactionResult> {
    const adminAccount = await this.provider.getAccount(adminKeypair.publicKey());
    const tx = new TransactionBuilder(adminAccount, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(
        this.contract.call('set_fee_bps', nativeToScVal(newFeeBps, { type: 'u32' }), xdr.ScVal.scvVoid()),
      );

    return this.submitMutation('setFee', tx, adminKeypair);
  }

  async setFeeCollector(newFeeCollector: string, adminKeypair: Keypair): Promise<TransactionResult> {
    assertAccountAddress(newFeeCollector, 'newFeeCollector');
    const adminAccount = await this.provider.getAccount(adminKeypair.publicKey());
    const tx = new TransactionBuilder(adminAccount, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(
        this.contract.call('set_fee_collector', ...toScVals([new Address(newFeeCollector)]), xdr.ScVal.scvVoid()),
      );

    return this.submitMutation('setFeeCollector', tx, adminKeypair);
  }

  async setAdmin(newAdmin: string, adminKeypair: Keypair): Promise<TransactionResult> {
    assertAccountAddress(newAdmin, 'newAdmin');
    const adminAccount = await this.provider.getAccount(adminKeypair.publicKey());
    const tx = new TransactionBuilder(adminAccount, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(
        this.contract.call('set_admin', ...toScVals([new Address(newAdmin)]), xdr.ScVal.scvVoid()),
      );

    return this.submitMutation('setAdmin', tx, adminKeypair);
  }

  async upgrade(options: any, adminKeypair: Keypair): Promise<TransactionResult> {
    if (!/^[0-9a-f]{64}$/i.test(options.newWasmHash)) {
      throw new Error('newWasmHash must be a 64-character hex string (32 bytes)');
    }
    const adminAccount = await this.provider.getAccount(adminKeypair.publicKey());
    const wasmHashBytes = Buffer.from(options.newWasmHash, 'hex');
    const wasmHashScVal = xdr.ScVal.scvBytes(wasmHashBytes);
    const nonceScVal = options.nonce === undefined
      ? xdr.ScVal.scvVoid()
      : nativeToScVal(BigInt(options.nonce), { type: 'u64' });

    const tx = new TransactionBuilder(adminAccount, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call('upgrade', wasmHashScVal, nonceScVal));

    return this.submitMutation('upgrade', tx, adminKeypair);
  }

  private buildSimulationTx(method: string, args: any[]) {
    return buildSharedSimTx(this.contract, method, args, this.networkPassphrase, this.config.timeout ?? 30);
  }
}
