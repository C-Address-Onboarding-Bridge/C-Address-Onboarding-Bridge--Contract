/**
 * Cross-chain relayer service for the C-Address Onboarding Bridge.
 *
 * Flow:
 *   1. Watch a source chain (Ethereum, Solana, …) for a "BridgeFund" event.
 *   2. Sign the canonical payload hash with each relayer's Ed25519 key.
 *   3. When enough relayers have signed (≥ threshold), call
 *      `fund_c_address_crosschain` on the Soroban contract via the SDK.
 *
 * Only stdlib + @stellar/stellar-sdk (already in sdk/package.json) are used here.
 * EVM / Solana transport are injected via ChainListener so they can be replaced
 * with ethers.js, viem, @solana/web3.js, etc. without changing this file.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { Keypair } from '@stellar/stellar-sdk';
import {
  OnboardingBridgeSDK,
  CrossChainFundOptions,
  RelayerSig,
} from '@stellar/c-address-onboarding-bridge-sdk';
import {
  type BridgeEvent,
  validateBridgeEvent,
  computeNonce,
  computePayloadHash,
} from './payload';

export type { BridgeEvent };
export { validateBridgeEvent };

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Pluggable chain event source. Implement for Ethereum, Solana, etc. */
export interface ChainListener {
  /** Start watching and emit events via the callback. */
  start(onEvent: (event: BridgeEvent) => Promise<void>): void;
  stop(): void;
}

/**
 * Config for one relayer node/signer.
 *
 * Two shapes are supported:
 *
 * - `{ signerUrl, expectedPubkey, authToken }` (recommended): the key never enters this
 *   process. The relayer POSTs the payload hash to an independent signer service — run by
 *   the operator that owns that key, on its own host/process — and receives
 *   back a signature. `authToken` must match that service's own `SIGNER_AUTH_TOKEN`
 *   (see `relayer/signer-service.ts`) or every call is rejected with 401. See
 *   `adr/ADR-007-signer-key-isolation.md`.
 * - `{ privateKey }` (legacy/dev only): the key is loaded directly into this
 *   process. Kept for local development and backwards compatibility, but
 *   using it for more than one node defeats the multi-sig threshold, since
 *   compromising this one process then yields every key. A deprecation
 *   warning is logged whenever it's used with more than one configured node.
 */
export type RelayerNodeConfig =
  | { privateKey: string; signerUrl?: undefined }
  | { signerUrl: string; expectedPubkey: string; authToken: string; privateKey?: undefined };

/** Timeout for a remote signer HTTP call, in ms. */
const SIGNER_REQUEST_TIMEOUT_MS = 5_000;

/**
 * Request a signature from an independent per-operator signer service that
 * holds exactly one key. The relayer process never sees that key's material.
 *
 * Sends the structured event fields (chainId, txHash, target, asset,
 * amount), never a pre-computed hash — see issue #1152. A signer that only
 * ever received a bare hash had no way to tell a legitimate payload from one
 * an attacker fabricated; sending the raw fields lets the signer recompute
 * the hash itself and apply its own sanity checks before signing.
 */
async function requestRemoteSignature(
  signerUrl: string,
  expectedPubkey: string,
  event: BridgeEvent,
): Promise<RelayerSig> {
  if (!/^[0-9a-f]{64}$/i.test(expectedPubkey)) {
    throw new Error(`signer at ${signerUrl} has an invalid expectedPubkey configuration`);
  }
  if (!authToken) {
    throw new Error(`signer at ${signerUrl} has no authToken configured`);
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SIGNER_REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${signerUrl.replace(/\/$/, '')}/sign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chainId: event.chainId,
        txHash: event.txHash,
        target: event.target,
        asset: event.asset,
        amount: event.amount,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`signer at ${signerUrl} responded ${res.status}${body ? `: ${body}` : ''}`);
    }
    const json: unknown = await res.json();
    if (
      json === null ||
      typeof json !== 'object' ||
      !('pubkey' in json) ||
      !('signature' in json) ||
      typeof json.pubkey !== 'string' ||
      typeof json.signature !== 'string'
    ) {
      throw new Error(`signer at ${signerUrl} returned a malformed response`);
    }
    if (json.pubkey.toLowerCase() !== expectedPubkey.toLowerCase()) {
      throw new Error(`signer at ${signerUrl} returned an unexpected public key`);
    }
    return { pubkey: json.pubkey, signature: json.signature };
  } finally {
    clearTimeout(timeout);
  }
}

/** Sign the event with a single node, using whichever custody mode it's configured for. */
async function signWithNode(node: RelayerNodeConfig, event: BridgeEvent, payloadHash: Buffer): Promise<RelayerSig> {
  if (node.signerUrl !== undefined) {
    return requestRemoteSignature(node.signerUrl, node.expectedPubkey, event);
  }
  return signPayload(node.privateKey!, payloadHash);
}

function verifyRelayerSignature(sig: RelayerSig, payloadHash: Buffer): boolean {
  if (!/^[0-9a-f]{64}$/i.test(sig.pubkey) || !/^[0-9a-f]{128}$/i.test(sig.signature)) {
    return false;
  }
  try {
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const publicKey = crypto.createPublicKey({
      key: Buffer.concat([spkiPrefix, Buffer.from(sig.pubkey, 'hex')]),
      format: 'der',
      type: 'spki',
    });
    return crypto.verify(null, payloadHash, publicKey, Buffer.from(sig.signature, 'hex'));
  } catch {
    return false;
  }
}

export interface RelayerServiceConfig {
  /** Soroban contract id */
  contractId: string;
  rpcUrl: string;
  networkPassphrase: string;
  /** Stellar keypair used to submit the Soroban transaction (pays fees). */
  submitterSecretKey: string;
  /** All relayer nodes participating in this service instance. */
  nodes: RelayerNodeConfig[];
  /** Minimum signatures needed (should match on-chain threshold). */
  threshold: number;
  /** Chain listeners to watch. */
  listeners: ChainListener[];
  /**
   * How often to retry dead-lettered events, in ms. Set to 0 to disable the
   * automatic retry timer (the DLQ can still be drained manually via
   * `retryDeadLetters()`). Defaults to `DEFAULT_DLQ_RETRY_INTERVAL_MS`.
   */
  dlqRetryIntervalMs?: number;
  /**
   * After how many failed attempts a dead-lettered entry is marked terminal
   * with a "retry budget exhausted" reason. Defaults to
   * `DEFAULT_DLQ_MAX_ATTEMPTS`, which yields roughly 24 hours of retries once
   * the back-off reaches its 1-hour cap, so an ordinary signer or Soroban RPC
   * outage no longer strands deposits permanently.
   */
  dlqMaxAttempts?: number;
  /**
   * Ceiling for the exponential dead-letter retry back-off, in ms. Defaults to
   * `DEFAULT_DLQ_MAX_BACKOFF_MS` (1 hour).
   */
  dlqMaxBackoffMs?: number;
  /** Path for persistent dead-lettered events. Defaults to `.relayer-dlq.json`. */
  deadLetterQueuePath?: string;
  /** Path for persistent submitted-event nonces. Defaults to `.relayer-nonces.json`. */
  nonceStorePath?: string;
  /**
   * Hard deadline, in ms, for a graceful shutdown drain (issue #1308). On
   * SIGTERM/SIGINT the service stops accepting new events, waits up to this
   * long for in-flight work to settle, then persists state and exits.
   * Defaults to `DEFAULT_SHUTDOWN_DEADLINE_MS`.
   */
  shutdownDeadlineMs?: number;
}

/** Default hard deadline for the graceful shutdown drain (30 seconds). */
export const DEFAULT_SHUTDOWN_DEADLINE_MS = 30_000;

/** Default DLQ retry sweep interval (1 minute). */
export const DEFAULT_DLQ_RETRY_INTERVAL_MS = 60_000;
/** Default DLQ back-off ceiling (1 hour). */
export const DEFAULT_DLQ_MAX_BACKOFF_MS = 3_600_000;
/**
 * Default DLQ attempt budget. Back-off doubles per attempt and is capped at
 * `DEFAULT_DLQ_MAX_BACKOFF_MS` from the 7th attempt on, so 30 attempts cover
 * roughly 24 hours of retries before an entry is marked terminal.
 */
export const DEFAULT_DLQ_MAX_ATTEMPTS = 30;
/** Default file name for the persisted processed-nonce store. */
export const DEFAULT_NONCE_STORE_FILE = '.relayer-nonces.json';
/** Default file name for the persisted dead-letter queue. */
export const DEFAULT_DEAD_LETTER_STORE_FILE = '.relayer-dlq.json';

/** Configurable retry policy for the dead-letter queue. */
export interface DlqRetryPolicy {
  maxAttempts: number;
  maxBackoffMs: number;
}

function readJsonFile<T>(filePath: string): T | null {
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (err: any) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return JSON.parse(content) as T;
}

function writeJsonFileAtomic(filePath: string, value: unknown): void {
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new TypeError('Value cannot be serialized as JSON');
  }
  const dir = path.dirname(filePath);
  if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* no temporary file to clean up */ }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Dead-letter queue — retains events that failed the threshold check
// ---------------------------------------------------------------------------

/** A BridgeEvent that could not be submitted due to insufficient signers. */
export interface DeadLetterEntry {
  event: BridgeEvent;
  /** ISO timestamp when the entry was added. */
  enqueuedAt: string;
  /** How many signers were available vs how many were required. */
  availableSigners: number;
  requiredSigners: number;
  /** Human-readable reason the event could not be submitted. */
  reason: string;
  attempts: number;
  nextRetryAt: string;
  /** Set when the entry must never be retried automatically again. */
  terminal?: boolean;
  /** Why a terminal entry was retired ('invalid event' / 'retry budget exhausted'). */
  terminalReason?: string;
}

/** Reason recorded on entries that exhausted their retry budget. */
export const DLQ_EXHAUSTED_REASON = 'retry budget exhausted';


/**
 * Stores under-threshold events and failed submissions. Service instances
 * use an on-disk path by default so advancing a source cursor cannot lose them.
 */
export class DeadLetterQueue {
  private entries: DeadLetterEntry[] = [];
  private readonly filePath: string | null;
  private readonly retryPolicy: DlqRetryPolicy;

  constructor(filePath?: string, retryPolicy?: Partial<DlqRetryPolicy>) {
    this.filePath = filePath ?? null;
    this.retryPolicy = {
      maxAttempts: retryPolicy?.maxAttempts ?? DEFAULT_DLQ_MAX_ATTEMPTS,
      maxBackoffMs: retryPolicy?.maxBackoffMs ?? DEFAULT_DLQ_MAX_BACKOFF_MS,
    };
    if (this.filePath) {
      const loaded = readJsonFile<DeadLetterEntry[]>(this.filePath);
      if (Array.isArray(loaded)) this.entries = loaded;
    }
  }

  private persist(): void {
    if (this.filePath) writeJsonFileAtomic(this.filePath, this.entries);
  }

  enqueue(event: BridgeEvent, available: number, required: number, reason: string, terminal = false): void {
    // Replace any stale entry for the same event so retries don't pile up
    // duplicate rows for the same tx.
    const previous = this.entries.find(
      (entry) => entry.event.chainId === event.chainId && entry.event.txHash === event.txHash,
    );
    const attempts = (previous?.attempts ?? 0) + 1;
    // An entry that keeps failing eventually runs out of its attempt budget.
    // Marking it terminal (with a machine-readable reason) rather than letting
    // it linger keeps /health honest and tells operators which entries need a
    // manual requeue instead of silent waiting.
    const exhausted = !terminal && attempts > this.retryPolicy.maxAttempts;
    const backoffMs = Math.min(60_000 * 2 ** (attempts - 1), this.retryPolicy.maxBackoffMs);
    this.remove(event.chainId, event.txHash);
    this.entries.push({
      event,
      enqueuedAt: new Date().toISOString(),
      availableSigners: available,
      requiredSigners: required,
      reason: exhausted ? `${DLQ_EXHAUSTED_REASON} (${this.retryPolicy.maxAttempts} attempts): ${reason}` : reason,
      attempts,
      nextRetryAt: new Date(Date.now() + backoffMs).toISOString(),
      terminal: terminal || exhausted,
      terminalReason: exhausted ? DLQ_EXHAUSTED_REASON : terminal ? reason : undefined,
    });
    this.persist();
    console.warn(
      `[relayer] dead-letter: chain=${event.chainId} tx=${event.txHash} ` +
        `signers=${available}/${required} reason="${reason}" — stored for retry`,
    );
  }

  /** Return all queued entries (for inspection / retry). */
  all(): DeadLetterEntry[] {
    return [...this.entries];
  }

  /**
   * Reset a (typically terminal) entry so it is immediately due for retry:
   * attempts go back to zero and the terminal flag/reason are cleared.
   * Returns false when no entry matches the `(chainId, txHash)` pair.
   */
  requeue(chainId: number, txHash: string): boolean {
    const entry = this.entries.find(
      (e) => e.event.chainId === chainId && e.event.txHash === txHash,
    );
    if (!entry) return false;
    entry.attempts = 0;
    entry.terminal = false;
    entry.terminalReason = undefined;
    entry.reason = `requeued by admin: ${entry.reason}`;
    entry.nextRetryAt = new Date().toISOString();
    this.persist();
    return true;
  }

  /** Pending entries are everything that is still retryable. */
  counts(): { pending: number; terminal: number; exhausted: number } {
    let pending = 0;
    let terminal = 0;
    let exhausted = 0;
    for (const entry of this.entries) {
      if (entry.terminal) {
        terminal += 1;
        if (entry.terminalReason === DLQ_EXHAUSTED_REASON) exhausted += 1;
      } else {
        pending += 1;
      }
    }
    return { pending, terminal, exhausted };
  }

  /** Remove a specific entry by tx-hash + chainId after a successful retry. */
  remove(chainId: number, txHash: string): void {
    this.entries = this.entries.filter(
      (e) => !(e.event.chainId === chainId && e.event.txHash === txHash),
    );
    this.persist();
  }

  size(): number {
    return this.entries.length;
  }
}

/**
 * Snapshot of relayer readiness reported by GET /ready (issue #1309).
 *
 * `ready` is false — and the endpoint answers 503 — when the processed-ledger
 * lag exceeds the configured threshold or any remote signer service cannot be
 * reached. Never carries secrets: only counts, booleans and the lag number.
 */
export interface ReadinessStatus {
  ready: boolean;
  /** Highest ledger sequence the relayer has processed, or null if none yet. */
  processed_ledger: number | null;
  /** Latest ledger sequence reported by the Soroban RPC, or null if unknown. */
  latest_ledger: number | null;
  /** `latest_ledger - processed_ledger`, or null when either is unknown. */
  ledger_lag: number | null;
  /** Configured maximum tolerated lag before the node reports not-ready. */
  max_ledger_lag: number;
  /** Remote signer services that answered their health probe. */
  signers_reachable: number;
  /** Remote signer services configured on this node. */
  signers_configured: number;
  /** Machine-readable reasons the node is not ready (empty when ready). */
  reasons: string[];
}

/** Snapshot of relayer liveness reported by GET /health. */
export interface HealthStatus {
  status: 'ok' | 'degraded';
  uptime_seconds: number;
  threshold: number;
  node_count: number;
  /** Last successfully submitted event per chain (chainId → ISO timestamp). */
  last_event_per_chain: Record<string, string>;
  dead_letter_queue_size: number;
  /** Entries still retryable. */
  dead_letter_pending_count: number;
  /** Entries that will never be retried automatically (invalid or requeued-only). */
  dead_letter_terminal_count: number;
  /** Terminal entries that exhausted their retry budget. */
  dead_letter_exhausted_count: number;
}

// ---------------------------------------------------------------------------
// Payload hashing — see ./payload.ts. `computeNonce`/`encodeAddress`/
// `computePayloadHash`/`validateBridgeEvent` moved there (issue #1152) so
// `relayer/signer-service.ts` can share this exact logic without depending
// on the rest of this file.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Contract error classification (issue #1155) — `fundCrosschain` surfaces the
// contract's rejection as a raw RPC error message, never a `BridgeError`
// variant name. A failed-simulation message looks like
// `HostError: Error(Contract, #15)`, carrying only the numeric discriminant.
// These values mirror `contracts/onboarding-bridge/src/lib.rs`'s
// `BridgeError` enum exactly — only the variants this relayer needs to branch
// on are listed; keep this in sync with lib.rs if those change.
// ---------------------------------------------------------------------------

export const BridgeContractError = {
  InvalidAmount: 3,
  AddressBlocked: 7,
  AssetNotWhitelisted: 10,
  ReplayedNonce: 15,
} as const;

/**
 * Extract the numeric `BridgeError` discriminant from an RPC/simulation error
 * message such as `HostError: Error(Contract, #15)`. Returns `null` when the
 * message doesn't carry a contract error code at all — e.g. a transient
 * `sendTransaction` `ERROR` status (no message), a network failure, or a
 * txBadSeq-style submission rejection. Those must stay in the normal
 * transient-retry path, never be matched against a code they don't have.
 */
export function extractContractErrorCode(message: string): number | null {
  const match = /Error\(Contract,\s*#(\d+)\)/.exec(message);
  return match ? Number(match[1]) : null;
}

// ---------------------------------------------------------------------------
// Ed25519 signing (Node built-in crypto, no extra deps)
// ---------------------------------------------------------------------------

function signPayload(privateKeyHex: string, payloadHash: Buffer): RelayerSig {
  const seed = Buffer.from(privateKeyHex, 'hex');
  const keypair = Keypair.fromRawEd25519Seed(seed);
  const pubkey = keypair.rawPublicKey().toString('hex');
  const signature = keypair.sign(payloadHash).toString('hex');

  return { pubkey, signature };
}

// ---------------------------------------------------------------------------
// Nonce deduplication — persisted to a local JSON file (see issue #670) so a
// restart does not forget which (chainId, txHash) pairs were already
// submitted and re-process everything since the last persisted block.
// ---------------------------------------------------------------------------

class NonceStore {
  private seen = new Set<string>();
  private readonly filePath: string | null;

  constructor(filePath?: string) {
    this.filePath = filePath ?? null;
    if (this.filePath) {
      const loaded = readJsonFile<string[]>(this.filePath);
      if (Array.isArray(loaded)) {
        for (const key of loaded) this.seen.add(key);
      }
    }
  }

  private persist(): void {
    if (this.filePath) writeJsonFileAtomic(this.filePath, [...this.seen]);
  }

  has(chainId: number, txHash: string): boolean {
    return this.seen.has(`${chainId}:${txHash}`);
  }

  mark(chainId: number, txHash: string): void {
    this.seen.add(`${chainId}:${txHash}`);
    this.persist();
  }
}

// ---------------------------------------------------------------------------
// Relayer service
// ---------------------------------------------------------------------------

export class RelayerService {
  private sdk: OnboardingBridgeSDK;
  private submitterKeypair: ReturnType<typeof Keypair.fromSecret>;
  private config: RelayerServiceConfig;
  private nonces: NonceStore;
  private inFlight = new Map<string, Promise<void>>();
  /**
   * Serializes every Stellar submission from `submitterKeypair` through one
   * in-process chain (issue #1154). `inFlight` above only dedupes the SAME
   * (chainId, txHash) being processed twice; it does nothing to stop
   * DIFFERENT events — arriving from the Ethereum poll, the Solana delivery
   * queue, the DLQ retry timer, or an overlapping Ethereum poll — from
   * racing each other's `getAccount`/sequence-number read. Routing every
   * submission through this single queue, and only advancing it once the
   * previous submission has reached a confirmed terminal state (not merely
   * `'pending'` — see `submitAndConfirm` and issue #1153), makes that
   * impossible regardless of which of the four paths triggered it.
   */
  private submissionQueue: Promise<unknown> = Promise.resolve();
  private startedAt = Date.now();
  private lastEventPerChain: Map<number, string> = new Map();
  private dlqRetryTimer: ReturnType<typeof setInterval> | null = null;
  private retrySweepRunning = false;
  readonly dlq: DeadLetterQueue;

  constructor(config: RelayerServiceConfig) {
    this.config = config;
    this.nonces = new NonceStore(config.nonceStorePath ?? DEFAULT_NONCE_STORE_FILE);
    this.dlq = new DeadLetterQueue(config.deadLetterQueuePath ?? DEFAULT_DEAD_LETTER_STORE_FILE, {
      maxAttempts: config.dlqMaxAttempts ?? DEFAULT_DLQ_MAX_ATTEMPTS,
      maxBackoffMs: config.dlqMaxBackoffMs ?? DEFAULT_DLQ_MAX_BACKOFF_MS,
    });
    this.sdk = new OnboardingBridgeSDK({
      contractId: config.contractId,
      rpcUrl: config.rpcUrl,
      networkPassphrase: config.networkPassphrase,
    });
    this.submitterKeypair = Keypair.fromSecret(config.submitterSecretKey);

    const inProcessKeyCount = config.nodes.filter((n) => n.privateKey !== undefined).length;
    if (inProcessKeyCount > 1) {
      console.warn(
        `[relayer] WARNING: ${inProcessKeyCount} relayer private keys are loaded directly into ` +
          'this process. This defeats the multi-sig threshold — compromising this one process ' +
          'yields every key. Configure each node with a `signerUrl` pointing at an independent ' +
          'signer service instead (see relayer/signer-service.ts and ' +
          'adr/ADR-007-signer-key-isolation.md). `privateKey` remains only for local dev.',
      );
    }
  }

  start(): void {
    for (const listener of this.config.listeners) {
      // Return the promise so listeners only advance their cursors once the
      // event has been handled; swallow (and log) rejections so a handler
      // failure cannot surface as an unhandled rejection in the listener.
      listener.start((event) => this.handleEvent(event).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[relayer] event handler failed after dead-lettering: ${message}`);
      }));
    }

    const retryIntervalMs = this.config.dlqRetryIntervalMs ?? DEFAULT_DLQ_RETRY_INTERVAL_MS;
    if (retryIntervalMs > 0) {
      this.dlqRetryTimer = setInterval(() => {
        this.retryDeadLetters().catch((err) =>
          console.error(`[relayer] dead-letter retry sweep failed: ${err.message}`),
        );
      }, retryIntervalMs);
    }

    console.log(`[relayer] started with ${this.config.nodes.length} node(s), threshold=${this.config.threshold}`);
  }

  stop(): void {
    for (const listener of this.config.listeners) {
      listener.stop();
    }
    if (this.dlqRetryTimer) {
      clearInterval(this.dlqRetryTimer);
      this.dlqRetryTimer = null;
    }
    console.log('[relayer] stopped');
  }

  /**
   * Re-attempt delivery for every event currently in the dead-letter queue.
   * `handleEvent` re-enqueues (replacing the stale entry) on repeat failure
   * and removes the entry on success, so this simply drains what it can.
   *
   * The attempt budget is `dlqMaxAttempts` (default 30), not a hard-coded 5:
   * with the 1-hour back-off cap that keeps retrying for about a day, which
   * covers realistic signer or Soroban RPC outages instead of giving up after
   * ~15 minutes. Entries past the budget are marked terminal by the queue.
   */
  async retryDeadLetters(): Promise<void> {
    if (this.retrySweepRunning) return;
    this.retrySweepRunning = true;
    try {
      const now = Date.now();
      const maxAttempts = this.config.dlqMaxAttempts ?? DEFAULT_DLQ_MAX_ATTEMPTS;
      const pending = this.dlq.all().filter((entry) =>
        !entry.terminal &&
        (entry.attempts ?? 0) < maxAttempts &&
        Date.parse(entry.nextRetryAt ?? entry.enqueuedAt) <= now,
      );
      if (pending.length === 0) return;
      console.log(`[relayer] retrying ${pending.length} dead-lettered event(s)`);
      for (const entry of pending) await this.handleEvent(entry.event);
    } finally {
      this.retrySweepRunning = false;
    }
  }

  /**
   * Reset one dead-lettered entry so it is immediately due for retry, then run
   * a retry sweep. Admin-only surface for the health server's requeue
   * endpoint; returns false when no entry matches the `(chainId, txHash)` pair.
   */
  async requeueDeadLetter(chainId: number, txHash: string): Promise<boolean> {
    if (!this.dlq.requeue(chainId, txHash)) return false;
    await this.retryDeadLetters();
    return true;
  }

  healthStatus(): HealthStatus {
    const last_event_per_chain: Record<string, string> = {};
    for (const [chainId, ts] of this.lastEventPerChain) {
      last_event_per_chain[String(chainId)] = ts;
    }
    const { pending, terminal, exhausted } = this.dlq.counts();
    return {
      // Any entry that can no longer be retried automatically means funds are
      // parked pending operator action — report it instead of a blind 'ok'.
      status: terminal > 0 || exhausted > 0 ? 'degraded' : 'ok',
      uptime_seconds: Math.floor((Date.now() - this.startedAt) / 1000),
      threshold: this.config.threshold,
      node_count: this.config.nodes.length,
      last_event_per_chain,
      dead_letter_queue_size: this.dlq.size(),
      dead_letter_pending_count: pending,
      dead_letter_terminal_count: terminal,
      dead_letter_exhausted_count: exhausted,
    };
  }

  private async handleEvent(event: BridgeEvent): Promise<void> {
    const key = `${event.chainId}:${event.txHash}`;
    if (this.nonces.has(event.chainId, event.txHash)) {
      console.log(`[relayer] duplicate event ignored: chain=${event.chainId} tx=${event.txHash}`);
      return;
    }
    try {
      validateBridgeEvent(event);
    } catch (error: any) {
      // An event that cannot even be validated can never be delivered, but it
      // still represents a real deposit someone has to reconcile or refund.
      // Record it as a terminal dead-letter entry instead of dropping it with
      // only a log line while the listener cursor advances past it.
      this.dlq.enqueue(
        event,
        0,
        this.config.threshold,
        `invalid event: ${error.message}`,
        true,
      );
      console.error(`[relayer] terminal invalid event: ${error.message}`);
      return;
    }

    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const processing = this.processEvent(event);
    this.inFlight.set(key, processing);
    try {
      await processing;
    } finally {
      if (this.inFlight.get(key) === processing) this.inFlight.delete(key);
    }
  }

  private async processEvent(event: BridgeEvent): Promise<void> {
    const key = `${event.chainId}:${event.txHash}`;
    let sigs: RelayerSig[] = [];

    try {
      console.log(`[relayer] event received: chain=${event.chainId} tx=${event.txHash} target=${event.target} amount=${event.amount}`);
      const payloadHash = computePayloadHash(event);

      // Collect signatures from all configured nodes, then deduplicate by pubkey.
      // A signer that fails, or whose response does not carry a valid Ed25519
      // signature over the payload, is dropped rather than failing the event.
      // The contract does NOT verify that sigs contains distinct pubkeys — the doc
      // comment on fund_c_address_crosschain explicitly delegates deduplication to
      // relayer infrastructure.  A config mistake (two nodes sharing a key) or a
      // malicious injection must not inflate the effective signature count past
      // what distinct keys actually authorize.
      const rawResults = await Promise.all(
        this.config.nodes.map(async (node, index): Promise<RelayerSig | null> => {
          try {
            const sig = await signWithNode(node, event, payloadHash);
            if (!verifyRelayerSignature(sig, payloadHash)) {
              throw new Error('signature failed local Ed25519 verification');
            }
            return sig;
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            console.warn(`[relayer] dropping invalid signer response (signer ${index + 1}): ${message}`);
            return null;
          }
        }),
      );
      const rawSigs = rawResults.filter((sig): sig is RelayerSig => sig !== null);
      const seenPubkeys = new Set<string>();
      sigs = rawSigs.filter((sig) => {
        const pubkey = sig.pubkey.toLowerCase();
        if (seenPubkeys.has(pubkey)) {
          console.warn(`[relayer] duplicate pubkey detected and removed: ${sig.pubkey}`);
          return false;
        }
        seenPubkeys.add(pubkey);
        return true;
      });
      if (sigs.length < this.config.threshold) {
        this.dlq.enqueue(event, sigs.length, this.config.threshold, 'insufficient signers after dedup');
        return;
      }

      const confirmedSigs = sigs.slice(0, this.config.threshold);
      const result = await this.submitSerialized(() => this.submitAndConfirm(event, confirmedSigs));

      if (result.status !== 'success') {
        const message = String(result.error ?? 'unknown contract error');
        console.error(`[relayer] fundCrosschain failed: ${message}`);
        const code = extractContractErrorCode(message);
        if (code === BridgeContractError.ReplayedNonce) {
          // Already applied — by a previous attempt of ours, a restart that
          // lost the nonce file, or another relayer replica. Nothing to
          // retry; record it as done so it stops cycling through the DLQ.
          this.nonces.mark(event.chainId, event.txHash);
          this.dlq.remove(event.chainId, event.txHash);
          return;
        }
        const terminal =
          code === BridgeContractError.InvalidAmount ||
          code === BridgeContractError.AddressBlocked ||
          code === BridgeContractError.AssetNotWhitelisted;
        this.dlq.enqueue(event, sigs.length, this.config.threshold, `submission failed: ${message}`, terminal);
        return;
      }

      this.nonces.mark(event.chainId, event.txHash);
      this.lastEventPerChain.set(event.chainId, new Date().toISOString());
      this.dlq.remove(event.chainId, event.txHash);
      console.log(`[relayer] confirmed tx=${result.hash} for chain=${event.chainId} src-tx=${event.txHash}`);
    } catch (err: any) {
      console.error(`[relayer] event processing failed: ${err.message}`);
      this.dlq.enqueue(event, sigs.length, this.config.threshold, `event processing failed: ${err.message}`);
    }
  }

  /**
   * Submit `fund_c_address_crosschain` and wait for real on-chain finality
   * before telling the caller it's safe to mark the nonce processed (issue
   * #1153). `fundCrosschain` returning `'pending'` only means Soroban RPC
   * accepted the transaction into its queue — not that it applied. Only a
   * confirmed `'success'`/`'failed'` from {@link OnboardingBridgeSDK.confirmTransaction}
   * is treated as final here.
   */
  private async submitAndConfirm(
    event: BridgeEvent,
    sigs: RelayerSig[],
  ): Promise<{ hash: string; status: 'success' | 'failed'; error?: string }> {
    const submitted = await this.sdk.fundCrosschain(
      {
        chainId: event.chainId,
        txHash: event.txHash,
        target: event.target,
        asset: event.asset,
        amount: event.amount,
        sigs,
      },
      this.submitterKeypair,
    );

    if (submitted.status === 'failed') {
      return { hash: submitted.hash, status: 'failed', error: submitted.error };
    }

    return this.sdk.confirmTransaction(submitted.hash, 'fund_c_address_crosschain');
  }

  /**
   * Chain `fn` onto the shared submission queue so it only runs once every
   * previously-queued submission (including its on-chain confirmation) has
   * settled — see the `submissionQueue` field doc and issue #1154. Runs
   * regardless of whether the previous entry resolved or rejected, and never
   * lets a rejection on the shared chain itself go unhandled.
   */
  private submitSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.submissionQueue.then(fn, fn);
    this.submissionQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

// ---------------------------------------------------------------------------
// Ethereum listener (JSON-RPC polling — no ethers.js required)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Block-number persistence — survives process restarts
// ---------------------------------------------------------------------------

/**
 * Persists the last-processed Ethereum block number to a local JSON file so
 * that EthChainListener resumes from where it left off after a restart,
 * preventing missed BridgeFund events during any downtime window.
 *
 * File format: `{ "fromBlock": "0x1a2b3c" }` (hex string, same unit as
 * eth_getLogs fromBlock parameter).
 */
export class BlockStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  /**
   * Load the persisted fromBlock value.
   * Returns `null` when the file does not exist or contains invalid data so
   * that callers can fall back to `'latest'` on a fresh install.
   */
  load(): string | null {
    const parsed = readJsonFile<{ fromBlock?: unknown }>(this.filePath);
    return parsed && typeof parsed.fromBlock === 'string' ? parsed.fromBlock : null;
  }

  /** Atomically persist the current fromBlock value. */
  save(fromBlock: string): void {
    writeJsonFileAtomic(this.filePath, { fromBlock });
  }
}

export interface EthListenerConfig {
  /** HTTP JSON-RPC endpoint */
  rpcUrl: string;
  /** BridgeFund event contract address on Ethereum */
  bridgeContractAddress: string;
  /**
   * keccak256("BridgeFund(uint32,bytes32,string,string,uint256)") topic0.
   * Pre-compute off-chain and supply here.
   */
  eventTopic: string;
  /** Stellar chain id to include in the BridgeEvent (always 1 for mainnet Ethereum) */
  chainId: number;
  /** Poll interval in ms */
  pollIntervalMs?: number;
  /** Maximum number of blocks queried per eth_getLogs request (default: 2,000). */
  maxBlockRange?: number;
  /**
   * Path to a JSON file used to persist the last-processed block number across
   * restarts.  Defaults to `.eth-block-<chainId>.json` in the current working
   * directory when not provided.
   */
  blockStorePath?: string;
  /**
   * Number of blocks to hold back from the chain head before a log is
   * considered final and acted on. A deposit that is later reorged out on
   * Ethereum cannot be reversed once it has been paid out on Stellar, so logs
   * newer than `latest - confirmations` are left for a later poll instead of
   * being queried at all. Defaults to `DEFAULT_ETH_CONFIRMATIONS` (12 blocks,
   * ~ the depth generally considered final on Ethereum mainnet).
   */
  confirmations?: number;
}

/** Default confirmation depth applied when `EthListenerConfig.confirmations` is not set. */
export const DEFAULT_ETH_CONFIRMATIONS = 12;

/**
 * Minimal Ethereum log-polling listener.  Decodes a `BridgeFund` log with
 * ABI: `BridgeFund(string target, string asset, uint256 amount)`. The replay
 * key is derived from the log's own `transactionHash`/`logIndex`, not from
 * event data (see `decode()`).
 *
 * Persists the last-processed block number to a local file so that a restart
 * resumes from the correct position and never skips events emitted during a
 * downtime window.
 *
 * Replace with a WebSocket subscription (eth_subscribe) for lower latency.
 */
export class EthChainListener implements ChainListener {
  private timer: ReturnType<typeof setInterval> | null = null;
  private fromBlock: string;
  private config: EthListenerConfig;
  private blockStore: BlockStore;
  private onEvent: ((event: BridgeEvent) => Promise<void>) | null = null;

  constructor(config: EthListenerConfig) {
    this.config = config;
    const storePath = config.blockStorePath ?? `.eth-block-${config.chainId}.json`;
    this.blockStore = new BlockStore(storePath);
    // Resume from the last persisted block; fall back to 'latest' on first run.
    this.fromBlock = this.blockStore.load() ?? 'latest';
    if (this.fromBlock !== 'latest') {
      console.log(`[eth-listener] resuming from persisted block ${this.fromBlock}`);
    }
  }

  start(onEvent: (event: BridgeEvent) => Promise<void>): void {
    this.onEvent = onEvent;
    this.timer = setInterval(() => { void this.pollOnce(); }, this.config.pollIntervalMs ?? 12_000);
    void this.pollOnce(); // immediate first poll
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Run a single poll cycle. Exposed (not just used from the timer) so tests
   * can drive it deterministically against a fake RPC.
   */
  private async pollOnce(): Promise<void> {
    try {
      if (this.fromBlock === 'latest') {
        // Fresh install: resolve 'latest' to a concrete block number *once*
        // and persist it, instead of re-querying a single sliding block on
        // every poll (which misses anything produced between two polls).
        const current = await this.getBlockNumber();
        this.blockStore.save(current);
        this.fromBlock = current;
        console.log(`[eth-listener] resolved initial block to ${this.fromBlock}`);
        return;
      }

      const latest = await this.getBlockNumber();
      const confirmations = this.config.confirmations ?? DEFAULT_ETH_CONFIRMATIONS;
      const safeToBlockNum = Math.max(parseInt(latest, 16) - confirmations, 0);
      const fromBlockNum = parseInt(this.fromBlock, 16);

      if (safeToBlockNum < fromBlockNum) {
        // Nothing has reached the required confirmation depth yet — wait for
        // a later poll instead of acting on unconfirmed (reorg-able) blocks.
        return;
      }

      const { logs, queriedToBlock } = await this.getLogs(fromBlockNum, safeToBlockNum);
      for (const log of logs) {
        if (log && log.removed === true) {
          console.warn(`[eth-listener] skipping reorged log tx=${log.transactionHash ?? '?'}`);
          continue;
        }
        const event = this.decode(log);
        if (event && this.onEvent) await this.onEvent(event);
      }

      // Always advance fromBlock past the queried range — even when zero
      // logs were returned. Otherwise any block produced between two polls
      // that never contains a matching log is never queried again.
      if (queriedToBlock !== null) {
        this.fromBlock = '0x' + (queriedToBlock + 1).toString(16);
        this.blockStore.save(this.fromBlock);
      }
    } catch (err: any) {
      console.error(`[eth-listener] poll error: ${err.message}`);
    }
  }

  private async getBlockNumber(): Promise<string> {
    const result = await this.rpcCall('eth_blockNumber', []);
    if (typeof result !== 'string') {
      throw new Error('eth_blockNumber returned no result');
    }
    return result;
  }

  private async rpcCall(method: string, params: unknown[]): Promise<any> {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params,
    });
    const res = await fetch(this.config.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    const json: any = await res.json();
    if (json.error) {
      const message = typeof json.error?.message === 'string' ? json.error.message : JSON.stringify(json.error);
      throw new Error(`${method} RPC error: ${message}`);
    }
    if (!('result' in json)) {
      throw new Error(`${method} returned no result`);
    }
    return json.result;
  }

  /**
   * Fetch one bounded log range. The next poll resumes immediately after the
   * returned block, so a large backlog is drained without oversized requests.
   */
  private async getLogs(
    fromBlock: number,
    toBlock: number,
  ): Promise<{ logs: any[]; queriedToBlock: number | null }> {
    if (!Number.isFinite(fromBlock) || !Number.isFinite(toBlock) || fromBlock > toBlock) {
      return { logs: [], queriedToBlock: null };
    }

    const maxRange = this.config.maxBlockRange ?? 2_000;
    if (!Number.isInteger(maxRange) || maxRange < 1) {
      throw new Error('maxBlockRange must be a positive integer');
    }
    const endBlock = Math.min(fromBlock + maxRange - 1, toBlock);

    const result = await this.rpcCall('eth_getLogs', [{
      fromBlock: '0x' + fromBlock.toString(16),
      toBlock: '0x' + endBlock.toString(16),
      address: this.config.bridgeContractAddress,
      topics: [this.config.eventTopic],
    }]);

    return { logs: Array.isArray(result) ? result : [], queriedToBlock: endBlock };
  }


  /**
   * Decode a raw eth log into a BridgeEvent.
   * Expected ABI-encoded topics/data:
   *   topic[0]: event signature hash
   *   data:     abi.encode(string target, string asset, uint256 amount)
   *
   * The replay key (`txHash`) is derived from the log's own
   * `transactionHash` + `logIndex` — fields the RPC node/chain attests to —
   * rather than from any value the emitting contract chose to include in the
   * event data. Otherwise a buggy or malicious emitter controls the replay
   * key, and two BridgeFund logs in the same transaction (same
   * transactionHash) would collide on-chain, where the replay key is
   * `(chain_id, tx_hash)`.
   */
  private decode(log: any): BridgeEvent | null {
    try {
      if (typeof log.transactionHash !== 'string' || !log.transactionHash.startsWith('0x') || log.transactionHash.length !== 66) {
        return null;
      }
      const logIndexRaw = log.logIndex;
      const logIndex =
        typeof logIndexRaw === 'string' ? parseInt(logIndexRaw, 16) : Number(logIndexRaw);
      if (!Number.isFinite(logIndex) || logIndex < 0) return null;

      const txHashBytes = Buffer.from(log.transactionHash.slice(2), 'hex');
      const logIndexBuf = Buffer.alloc(4);
      logIndexBuf.writeUInt32BE(logIndex);
      const txHash = crypto
        .createHash('sha256')
        .update(txHashBytes)
        .update(logIndexBuf)
        .digest('hex');

      // ABI-decode non-indexed data: (string target, string asset, uint256 amount)
      if (typeof log.data !== 'string' || !log.data.startsWith('0x')) return null;
      const data = (log.data as string).slice(2); // strip 0x
      if (data.length < 64 * 3) return null;
      // Each ABI word is 32 bytes = 64 hex chars
      const word = (n: number) => data.slice(n * 64, (n + 1) * 64);

      const targetOffset = parseInt(word(0), 16) * 2; // byte offset → hex offset
      const assetOffset = parseInt(word(1), 16) * 2;
      const amountHex = word(2);
      if (!Number.isFinite(targetOffset) || !Number.isFinite(assetOffset) || amountHex.length !== 64) return null;

      const decodeString = (byteOffset: number) => {
        if (byteOffset < 0 || byteOffset + 64 > data.length) return null;
        const len = parseInt(data.slice(byteOffset, byteOffset + 64), 16);
        if (!Number.isFinite(len)) return null;
        const strHex = data.slice(byteOffset + 64, byteOffset + 64 + len * 2);
        if (strHex.length !== len * 2) return null;
        return Buffer.from(strHex, 'hex').toString('utf8');
      };

      const target = decodeString(targetOffset);
      const asset = decodeString(assetOffset);
      if (target === null || asset === null) return null;
      const amount = BigInt('0x' + amountHex).toString();

      return { chainId: this.config.chainId, txHash, target, asset, amount };
    } catch {
      return null;
    }
  }
}

// ---------------------------------------------------------------------------
// Solana listener (WebSocket log subscription — no @solana/web3.js required)
// ---------------------------------------------------------------------------

// Bitcoin/Solana base58 alphabet (no 0, O, I, l).
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP: Record<string, number> = Object.fromEntries(
  BASE58_ALPHABET.split('').map((c, i) => [c, i]),
);

/**
 * Decode a base58 string (e.g. a Solana signature or pubkey) into raw bytes.
 * Throws on any character outside the base58 alphabet. Only stdlib
 * primitives (BigInt) are used, matching this file's no-extra-deps policy.
 */
function base58Decode(input: string): Buffer {
  if (input.length === 0) throw new Error('empty base58 string');

  let leadingZeros = 0;
  while (leadingZeros < input.length && input[leadingZeros] === '1') leadingZeros++;

  let num = 0n;
  for (const ch of input) {
    const value = BASE58_MAP[ch];
    if (value === undefined) throw new Error(`invalid base58 character: ${ch}`);
    num = num * 58n + BigInt(value);
  }

  const bytes: number[] = [];
  while (num > 0n) {
    bytes.unshift(Number(num & 0xffn));
    num >>= 8n;
  }

  return Buffer.concat([Buffer.alloc(leadingZeros, 0), Buffer.from(bytes)]);
}

export interface SolanaListenerConfig {
  /** Solana WebSocket endpoint (wss://...) */
  wsUrl: string;
  /** Base58 program id of the Solana bridge program */
  programId: string;
  /** Stellar chain id for Solana (e.g. 101) */
  chainId: number;
  /**
   * Initial reconnect delay in ms (doubles on each consecutive failure up to
   * `maxReconnectDelayMs`).  Defaults to 1 000 ms.
   */
  initialReconnectDelayMs?: number;
  /**
   * Maximum reconnect back-off delay in ms.  Defaults to 30 000 ms.
   */
  maxReconnectDelayMs?: number;
  /**
   * Solana JSON-RPC HTTP endpoint (https://...), used to backfill events
   * that were emitted while the WebSocket was disconnected via
   * `getSignaturesForAddress` / `getTransaction`. Required for reconnect
   * backfill to run — without it a reconnect only resumes live delivery.
   */
  httpUrl?: string;
  /**
   * Path to a JSON file used to persist the last-processed transaction
   * signature across restarts and reconnects. Defaults to
   * `.solana-signature-<chainId>.json` in the current working directory.
   */
  signatureStorePath?: string;
}

/**
 * Build the `logsSubscribe` request payload. Extracted as a pure function so
 * the commitment level is unit-testable without opening a real WebSocket —
 * see issue #668 (must use `finalized`, not `confirmed`, since a
 * `confirmed` log can still be rolled back before funds are released).
 */
function buildSolanaSubscribePayload(programId: string): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'logsSubscribe',
    params: [{ mentions: [programId] }, { commitment: 'finalized' }],
  });
}

/**
 * Persists the last-processed Solana transaction signature to a local JSON
 * file, mirroring `BlockStore`'s atomic write pattern, so a restart or
 * reconnect can backfill exactly what was missed instead of losing it.
 */
export class SolanaSignatureStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  load(): string | null {
    const parsed = readJsonFile<{ signature?: unknown }>(this.filePath);
    if (parsed && typeof parsed.signature === 'string') return parsed.signature;
    return null;
  }

  save(signature: string): void {
    writeJsonFileAtomic(this.filePath, { signature });
  }
}

/**
 * Listens to Solana program log notifications over WebSocket.
 * Expects the Solana program to emit a structured log line:
 *   "bridge_fund:<target>:<asset>:<amount>"
 *
 * `logsSubscribe({ mentions: [programId] })` matches any transaction that
 * touches the program, so a `bridge_fund` line is only accepted when the
 * bridge program is the one currently executing (see
 * `extractBridgeFundEvents`), not merely present somewhere in the
 * transaction's log lines.
 *
 * Implements reconnect-with-exponential-backoff so that a transient WebSocket
 * drop (network blip, RPC provider restart) does not permanently halt event
 * delivery.  The listener keeps re-subscribing until `stop()` is called.
 *
 * Replace the log parsing with actual Anchor event decoding if using Anchor.
 */
export class SolanaChainListener implements ChainListener {
  private ws: any = null;
  private config: SolanaListenerConfig;
  private onEvent: ((event: BridgeEvent) => Promise<void>) | null = null;
  private stopped = false;
  private reconnectDelay: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private signatureStore: SolanaSignatureStore;
  private deliveryQueue: Promise<void> = Promise.resolve();
  /** Last transaction signature we know we've processed (persisted). */
  private lastSignature: string | null;

  constructor(config: SolanaListenerConfig) {
    this.config = config;
    this.reconnectDelay = config.initialReconnectDelayMs ?? 1_000;
    this.signatureStore = new SolanaSignatureStore(
      config.signatureStorePath ?? `.solana-signature-${config.chainId}.json`,
    );
    this.lastSignature = this.signatureStore.load();
  }

  start(onEvent: (event: BridgeEvent) => Promise<void>): void {
    this.onEvent = onEvent;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.ws) this.ws.close();
  }

  /** Open (or re-open) the WebSocket and attach handlers. */
  private connect(): void {
    if (this.stopped) return;

    const WebSocketImpl: typeof WebSocket = (globalThis as any).WebSocket ?? WebSocket;
    this.ws = new WebSocketImpl(this.config.wsUrl);

    this.ws.onopen = () => {
      // Reset back-off on a successful connection
      this.reconnectDelay = this.config.initialReconnectDelayMs ?? 1_000;

      this.ws.send(buildSolanaSubscribePayload(this.config.programId));
      console.log('[solana-listener] subscribed to program logs (commitment=finalized)');

      // Replay whatever happened while we were disconnected (or since the
      // last restart) before resuming live delivery — see issue #668.
      // logsSubscribe only delivers *new* notifications, so without this a
      // reconnect silently drops everything emitted during the downtime.
      this.deliveryQueue = Promise.resolve().then(() => this.backfill());
      this.deliveryQueue.catch((err: any) => {
        console.error(`[solana-listener] backfill failed: ${err.message ?? err}`);
        this.ws?.close();
      });
    };

    this.ws.onmessage = (msg: any) => {
      let data: any;
      try {
        data = JSON.parse(typeof msg === 'string' ? msg : msg.data);
      } catch (err: any) {
        console.error(`[solana-listener] malformed WebSocket message: ${err.message ?? err}`);
        return;
      }

      this.deliveryQueue = this.deliveryQueue.then(() => this.processNotification(data));
      this.deliveryQueue.catch((err: any) => {
        console.error(`[solana-listener] notification processing failed: ${err.message ?? err}`);
        this.ws?.close();
      });
    };

    this.ws.onerror = (err: any) => console.error('[solana-listener] ws error:', err.message ?? err);

    this.ws.onclose = () => {
      if (this.stopped) return;

      const delay = this.reconnectDelay;
      const maxDelay = this.config.maxReconnectDelayMs ?? 30_000;
      console.warn(
        `[solana-listener] ws closed — reconnecting in ${delay} ms ` +
        `(next cap: ${Math.min(delay * 2, maxDelay)} ms)`,
      );

      this.reconnectTimer = setTimeout(() => {
        // Exponential back-off: double the delay up to the configured maximum
        this.reconnectDelay = Math.min(delay * 2, maxDelay);
        this.connect();
      }, delay);
    };
  }

  private async rpcCall<T = any>(method: string, params: unknown[]): Promise<T> {
    if (!this.config.httpUrl) throw new Error('Solana HTTP RPC URL is not configured');

    const response = await fetch(this.config.httpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!response.ok) {
      throw new Error(`${method} RPC request failed with HTTP ${response.status}`);
    }

    const json = await response.json() as { result?: T; error?: unknown };
    if (json.error != null) {
      throw new Error(`${method} RPC error: ${JSON.stringify(json.error)}`);
    }
    if (!Object.prototype.hasOwnProperty.call(json, 'result')) {
      throw new Error(`${method} RPC response has no result`);
    }
    return json.result as T;
  }

  /**
   * `logsSubscribe` with `{ mentions: [programId] }` matches every
   * transaction that *touches* the program, including one where a
   * different program (e.g. via CPI) prints its own
   * `Program log: bridge_fund:...` line — that would let anyone forge a
   * deposit event for free. This walks the log lines for one notification,
   * tracking the Solana runtime's own invoke/success/failed frames, and
   * only treats a `bridge_fund` line as genuine when the bridge program
   * itself is the currently-executing program (top of the invoke stack).
   */
  private extractBridgeFundEvents(logs: string[], signature: string): BridgeEvent[] {
    const events: BridgeEvent[] = [];
    const stack: string[] = [];
    const invokeRe = /^Program (\S+) invoke \[\d+\]$/;
    const endRe = /^Program (\S+) (?:success|failed:.*)$/;
    let bridgeFundLineIndex = 0;

    for (const line of logs) {
      const invokeMatch = line.match(invokeRe);
      if (invokeMatch) {
        stack.push(invokeMatch[1]);
        continue;
      }
      const endMatch = line.match(endRe);
      if (endMatch) {
        const idx = stack.lastIndexOf(endMatch[1]);
        if (idx !== -1) stack.splice(idx, 1);
        continue;
      }
      if (!line.startsWith('Program log: bridge_fund:')) continue;
      const lineIndex = bridgeFundLineIndex++;

      const executingProgram = stack[stack.length - 1];
      if (executingProgram !== this.config.programId) {
        this.rejectLine(
          line,
          `emitted while '${executingProgram ?? '<none>'}' was executing, not the bridge program`,
        );
        continue;
      }

      const event = this.decodeLine(line, signature, lineIndex);
      if (event) events.push(event);
    }

    return events;
  }

  private async processNotification(data: any): Promise<void> {
    const value = data?.params?.result?.value;
    const signature: string | undefined = value?.signature;
    if (!signature) return;
    if (value?.err != null) {
      console.warn(
        `[solana-listener] skipping failed transaction ${signature}: ${JSON.stringify(value.err)}`,
      );
      this.recordSignature(signature);
      return;
    }

    const logs: string[] = Array.isArray(value.logs) ? value.logs : [];
    for (const event of this.extractBridgeFundEvents(logs, signature)) {
      if (this.onEvent) await this.onEvent(event);
    }
    this.recordSignature(signature);
  }

  private recordSignature(signature: string): void {
    this.signatureStore.save(signature);
    this.lastSignature = signature;
  }

  private async backfill(): Promise<void> {
    if (!this.lastSignature) return;
    if (!this.config.httpUrl) {
      console.warn('[solana-listener] backfill skipped: HTTP RPC URL is not configured');
      return;
    }

    const pending: Array<{ signature: string; err: unknown }> = [];
    let before: string | undefined;
    let reachedCheckpoint = false;
    while (!reachedCheckpoint) {
      const options: Record<string, unknown> = {
        limit: 1_000,
        commitment: 'finalized',
        until: this.lastSignature,
      };
      if (before) options.before = before;
      const page = await this.rpcCall('getSignaturesForAddress', [this.config.programId, options]);
      if (!Array.isArray(page)) throw new Error('getSignaturesForAddress returned no signature list');
      if (page.length === 0) break;

      const checkpointIndex = page.findIndex((entry: any) => entry.signature === this.lastSignature);
      pending.push(...page.slice(0, checkpointIndex === -1 ? page.length : checkpointIndex));
      if (checkpointIndex !== -1 || page.length < 1_000) {
        reachedCheckpoint = true;
      } else {
        before = page[page.length - 1].signature;
      }
    }

    for (const entry of pending.reverse()) {
      if (typeof entry.signature !== 'string') {
        throw new Error('getSignaturesForAddress returned an entry without a signature');
      }
      if (!entry.err) {
        const transaction = await this.rpcCall('getTransaction', [
          entry.signature,
          { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 },
        ]);
        if (!transaction) throw new Error(`getTransaction returned no transaction for ${entry.signature}`);
        const logs = transaction.meta?.err ? [] : transaction.meta?.logMessages ?? [];
        for (const event of this.extractBridgeFundEvents(logs, entry.signature)) {
          if (this.onEvent) await this.onEvent(event);
        }
      }
      this.recordSignature(entry.signature);
    }
  }

  /**
   * Parse: "Program log: bridge_fund:<target>:<asset>:<amount>"
   *
   * The replay key comes from the transaction signature supplied by the RPC
   * notification plus the position of this bridge_fund line, not from data
   * chosen by the program.
   */
  private decodeLine(line: string, signature: string, lineIndex: number): BridgeEvent | null {
    try {
      const payload = line.replace('Program log: bridge_fund:', '');
      const parts = payload.split(':');
      if (parts.length !== 3) return this.rejectLine(line, 'expected 3 fields');
      const [target, asset, amount] = parts;
      if (!target || !asset || !amount) return this.rejectLine(line, 'missing field');
      if (!/^\d+$/.test(amount)) return this.rejectLine(line, 'amount is not numeric');

      let sigBytes: Buffer;
      try {
        sigBytes = base58Decode(signature);
      } catch {
        return this.rejectLine(line, 'notification signature is not valid base58');
      }
      if (sigBytes.length !== 64) {
        return this.rejectLine(line, `notification signature must decode to 64 bytes, got ${sigBytes.length}`);
      }
      const lineIndexBytes = Buffer.alloc(4);
      lineIndexBytes.writeUInt32BE(lineIndex);
      const txHash = crypto.createHash('sha256')
        .update(sigBytes)
        .update(lineIndexBytes)
        .digest('hex');

      return { chainId: this.config.chainId, txHash, target, asset, amount };
    } catch {
      return this.rejectLine(line, 'malformed line');
    }
  }

  private rejectLine(line: string, reason: string): null {
    console.warn(`[solana-listener] rejected bridge_fund log: ${reason}; line=${line}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// HTTP health server
// ---------------------------------------------------------------------------

/**
 * Start a minimal HTTP server on `port` that exposes:
 *   GET  /health  — liveness + status (200 JSON; `status: "degraded"` when
 *                  dead-lettered entries can no longer be retried)
 *   GET  /health/dead-letters  — dump of the dead-letter queue (200 JSON)
 *   POST /health/dead-letters/requeue — reset one entry to due and retry it.
 *                  Requires `Authorization: Bearer <adminAuthToken>`, where
 *                  the token comes from `ADMIN_AUTH_TOKEN`; the endpoint
 *                  refuses to serve while no token is configured.
 *
 * Returns the server instance so callers can call `.close()` on shutdown.
 */
export function startHealthServer(
  service: RelayerService,
  port: number,
  adminAuthToken: string | undefined = process.env.ADMIN_AUTH_TOKEN,
): http.Server {
  const server = http.createServer((req, res) => {
    if (req.url === '/health/dead-letters/requeue' && req.method === 'POST') {
      if (!adminAuthToken) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'ADMIN_AUTH_TOKEN is not set; admin endpoints are disabled' }));
        return;
      }
      if (req.headers.authorization !== `Bearer ${adminAuthToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 10_000) req.destroy();
      });
      req.on('end', () => {
        let parsed: { chainId?: unknown; txHash?: unknown };
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'request body must be JSON' }));
          return;
        }
        const chainId = Number(parsed.chainId);
        const txHash = typeof parsed.txHash === 'string' ? parsed.txHash : '';
        if (!Number.isSafeInteger(chainId) || txHash === '') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'chainId and txHash are required' }));
          return;
        }
        service
          .requeueDeadLetter(chainId, txHash)
          .then((requeued) => {
            res.writeHead(requeued ? 200 : 404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ requeued }));
          })
          .catch((err: any) => {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message ?? 'requeue failed' }));
          });
      });
      return;
    }

    if (req.method !== 'GET') {
      res.writeHead(405);
      res.end('Method Not Allowed');
      return;
    }

    if (req.url === '/health') {
      const body = JSON.stringify(service.healthStatus());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }

    if (req.url === '/health/dead-letters') {
      const body = JSON.stringify({ entries: service.dlq.all() });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  server.listen(port, () => {
    console.log(`[relayer] health server listening on :${port}`);
  });

  return server;
}

// ---------------------------------------------------------------------------
// Lightweight self-tests (run with: npx ts-node relayer/index.ts --self-test)
// ---------------------------------------------------------------------------

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

// Stable strkeys used by all tests that need valid addresses.
// Using fixed seeds keeps tests deterministic and avoids per-run randomness.
const TEST_TARGET_PUBKEY = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 0xaa)).publicKey();
const TEST_ASSET_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 0xbb));

function makeTestEvent(overrides: Partial<BridgeEvent> = {}): BridgeEvent {
  return {
    chainId: 1,
    txHash: 'ab'.repeat(32),
    // Real, valid-checksum addresses (matching the constants already used in
    // sdk/src/__tests__/*) — not the placeholder 'GDESTINATION'/'CASSET'
    // strings used by the eth/solana log-decoding tests below, which never
    // reach `validateBridgeEvent`. Using a genuinely valid target/asset here
    // means tests that exercise `handleEvent`/`processEvent` (including the
    // #1152-#1155 regression tests) actually reach the submission path
    // instead of silently short-circuiting on a validation error.
    target: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
    asset: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4',
    amount: '1000',
    ...overrides,
  };
}

function makeTestService(params: {
  threshold?: number;
  nodes?: RelayerNodeConfig[];
  fundCrosschain?: (options: CrossChainFundOptions, submitter: any) => Promise<any>;
  /**
   * Mocks `OnboardingBridgeSDK.confirmTransaction` — called whenever
   * `fundCrosschain` returns `'pending'` (see issue #1153). Defaults to an
   * immediate `'success'`, so tests that don't care about confirmation
   * semantics keep the old pending-is-good-enough behavior; tests covering
   * #1153/#1154/#1155 override it explicitly.
   */
  confirmTransaction?: (hash: string, contractMethod?: string) => Promise<any>;
} = {}): RelayerService {
  const service = Object.create(RelayerService.prototype) as RelayerService;
  (service as any).config = {
    contractId: 'C',
    rpcUrl: 'http://localhost',
    networkPassphrase: 'test',
    submitterSecretKey: 'S',
    threshold: params.threshold ?? 1,
    nodes: params.nodes ?? [{ privateKey: '01'.repeat(32) }],
    listeners: [],
  };
  (service as any).sdk = {
    fundCrosschain: params.fundCrosschain ?? (async () => ({ status: 'pending', hash: 'hash' })),
    confirmTransaction: params.confirmTransaction ?? (async (hash: string) => ({ status: 'success', hash })),
  };
  (service as any).submitterKeypair = {};
  (service as any).nonces = new NonceStore(); // no filePath: in-memory only for tests
  (service as any).startedAt = Date.now();
  (service as any).lastEventPerChain = new Map();
  (service as any).inFlight = new Map<string, Promise<void>>();
  (service as any).dlq = new DeadLetterQueue(); // no filePath: in-memory only for tests
  (service as any).submissionQueue = Promise.resolve();
  return service;
}

export async function test_duplicate_event_ignored_via_nonce_store(): Promise<void> {
  let calls = 0;
  const service = makeTestService({
    fundCrosschain: async () => {
      calls += 1;
      return { status: 'pending', hash: 'hash' };
    },
  });
  const event = makeTestEvent();

  await (service as any).handleEvent(event);
  await (service as any).handleEvent(event);

  assertEqual(calls, 1, 'duplicate event should not call SDK twice');
}

/**
 * Issue #669 regression: two concurrent deliveries of the same event (e.g. a
 * reconnect replay racing a live notification) must only submit once, even
 * though neither delivery has awaited far enough to mark the nonce yet.
 */
export async function test_concurrent_duplicate_events_submit_only_once(): Promise<void> {
  let calls = 0;
  let resolveFirst!: () => void;
  const gate = new Promise<void>((resolve) => { resolveFirst = resolve; });
  const service = makeTestService({
    fundCrosschain: async () => {
      calls += 1;
      await gate; // hold the first call open so the second one races it
      return { status: 'pending', hash: 'hash' };
    },
  });
  const event = makeTestEvent();

  // Fire both deliveries "concurrently" (no await between them), then let
  // the first submission complete.
  const p1 = (service as any).handleEvent(event);
  const p2 = (service as any).handleEvent(event);
  resolveFirst();
  await Promise.all([p1, p2]);

  assertEqual(calls, 1, 'concurrent duplicate events must only call the SDK once');
}

export async function test_nonce_marked_only_after_successful_submission(): Promise<void> {
  let calls = 0;
  const service = makeTestService({
    fundCrosschain: async () => {
      calls += 1;
      return calls === 1
        ? { status: 'failed', hash: '', error: 'submission failed' }
        : { status: 'pending', hash: 'hash' };
    },
  });
  const event = makeTestEvent();

  await (service as any).handleEvent(event);
  await (service as any).handleEvent(event);
  await (service as any).handleEvent(event);

  assertEqual(calls, 2, 'failed submission should be retried and successful nonce should dedupe later events');
}

export async function test_below_threshold_short_circuits_before_sdk_call(): Promise<void> {
  let calls = 0;
  const service = makeTestService({
    threshold: 2,
    nodes: [{ privateKey: '01'.repeat(32) }],
    fundCrosschain: async () => {
      calls += 1;
      return { status: 'pending', hash: 'hash' };
    },
  });

  await (service as any).handleEvent(makeTestEvent());

  assertEqual(calls, 0, 'below-threshold event should not call SDK');
}

/**
 * Issue #1 regression: duplicate-pubkey nodes must not inflate the effective
 * signature count.  Three nodes that all share the same key should collapse to
 * 1 unique pubkey, which is below a threshold of 2, so the SDK must NOT be
 * called.
 */
export async function test_duplicate_pubkey_nodes_do_not_inflate_sig_count(): Promise<void> {
  let calls = 0;
  const sharedKey = '02'.repeat(32); // all three nodes share the same seed/pubkey
  const service = makeTestService({
    threshold: 2,
    nodes: [
      { privateKey: sharedKey },
      { privateKey: sharedKey },
      { privateKey: sharedKey },
    ],
    fundCrosschain: async () => {
      calls += 1;
      return { status: 'pending', hash: 'hash' };
    },
  });

  await (service as any).handleEvent(makeTestEvent());

  assertEqual(
    calls,
    0,
    'three nodes sharing one pubkey should collapse to 1 unique sig, below threshold=2, and must not call SDK',
  );
}

/**
 * Issue #1: when nodes share a key for some slots but enough *distinct* keys
 * meet the threshold, submission must still proceed.
 */
export async function test_mixed_duplicate_and_unique_pubkeys_meet_threshold(): Promise<void> {
  let calls = 0;
  let capturedSigCount = 0;
  const sharedKey = '02'.repeat(32);
  const uniqueKey  = '03'.repeat(32);
  const service = makeTestService({
    threshold: 2,
    nodes: [
      { privateKey: sharedKey },
      { privateKey: sharedKey }, // duplicate — must be removed
      { privateKey: uniqueKey },  // distinct — counts as second sig
    ],
    fundCrosschain: async (options: CrossChainFundOptions) => {
      calls += 1;
      capturedSigCount = options.sigs.length;
      return { status: 'pending', hash: 'hash' };
    },
  });

  await (service as any).handleEvent(makeTestEvent());

  assertEqual(calls, 1, 'two distinct pubkeys must meet threshold=2 and call SDK');
  // The SDK receives exactly `threshold` sigs (the slice), not the raw 3.
  assert(capturedSigCount <= 2, 'SDK must receive at most threshold sigs after dedup');
}

// ---------------------------------------------------------------------------
// Issue #660: regression tests — dead-letter queue is actually written to
// ---------------------------------------------------------------------------

export async function test_below_threshold_event_is_enqueued_to_dlq(): Promise<void> {
  const service = makeTestService({ threshold: 2, nodes: [{ privateKey: '01'.repeat(32) }] });
  const event = makeTestEvent();

  await (service as any).handleEvent(event);

  assertEqual(service.dlq.size(), 1, 'under-threshold event should be enqueued to the DLQ');
  assertEqual(service.dlq.all()[0].reason, 'insufficient signers after dedup', 'DLQ entry should record the reason');
}

export async function test_failed_submission_is_enqueued_to_dlq(): Promise<void> {
  const service = makeTestService({
    fundCrosschain: async () => ({ status: 'failed', hash: '', error: 'boom' }),
  });
  const event = makeTestEvent();

  await (service as any).handleEvent(event);

  assertEqual(service.dlq.size(), 1, 'failed submission should be enqueued to the DLQ');
}

export async function test_successful_retry_removes_dlq_entry(): Promise<void> {
  let attempt = 0;
  const service = makeTestService({
    fundCrosschain: async () => {
      attempt += 1;
      return attempt === 1
        ? { status: 'failed', hash: '', error: 'boom' }
        : { status: 'pending', hash: 'hash' };
    },
  });
  const event = makeTestEvent();

  await (service as any).handleEvent(event);
  assertEqual(service.dlq.size(), 1, 'first failure should enqueue an entry');

  // Wind the nextRetryAt back so retryDeadLetters considers the entry due now.
  (service.dlq as any).entries[0].nextRetryAt = new Date(0).toISOString();

  await service.retryDeadLetters();
  assertEqual(service.dlq.size(), 0, 'a successful retry should remove the DLQ entry');
}

// ---------------------------------------------------------------------------
// Issue #1153: a PENDING sendTransaction must not be treated as final success
// ---------------------------------------------------------------------------

export async function test_pending_submission_confirmed_failed_does_not_mark_nonce(): Promise<void> {
  const service = makeTestService({
    fundCrosschain: async () => ({ status: 'pending', hash: 'stellar-tx' }),
    confirmTransaction: async (hash: string) => ({ hash, status: 'failed', error: 'Transaction stellar-tx failed on chain' }),
  });
  const event = makeTestEvent();

  await (service as any).handleEvent(event);

  assert(!(service as any).nonces.has(event.chainId, event.txHash), 'a pending submission that later confirms FAILED must not mark the nonce processed');
  assertEqual(service.dlq.size(), 1, 'a confirmed-failed submission should be dead-lettered for retry');
}

export async function test_pending_submission_confirmed_success_marks_nonce(): Promise<void> {
  const service = makeTestService({
    fundCrosschain: async () => ({ status: 'pending', hash: 'stellar-tx' }),
    confirmTransaction: async (hash: string) => ({ hash, status: 'success' }),
  });
  const event = makeTestEvent();

  await (service as any).handleEvent(event);

  assert((service as any).nonces.has(event.chainId, event.txHash), 'a submission confirmed successful on-chain should mark the nonce processed');
  assertEqual(service.dlq.size(), 0, 'a confirmed-success submission should not be dead-lettered');
}

// ---------------------------------------------------------------------------
// Issue #1154: concurrent submissions from the same submitter must be
// serialized so they never race the account's sequence number.
// ---------------------------------------------------------------------------

export async function test_concurrent_distinct_events_are_submitted_one_at_a_time(): Promise<void> {
  let inFlightCount = 0;
  let maxInFlight = 0;
  const order: string[] = [];
  const service = makeTestService({
    fundCrosschain: async (options: CrossChainFundOptions) => {
      inFlightCount += 1;
      maxInFlight = Math.max(maxInFlight, inFlightCount);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlightCount -= 1;
      order.push(options.txHash);
      return { status: 'pending', hash: `hash-${options.txHash}` };
    },
  });

  const eventA = makeTestEvent({ txHash: 'aa'.repeat(32) });
  const eventB = makeTestEvent({ txHash: 'bb'.repeat(32) });
  const eventC = makeTestEvent({ txHash: 'cc'.repeat(32) });

  // Fire all three "concurrently" — as the Ethereum poll, the Solana delivery
  // queue, and the DLQ retry sweep could each independently trigger one.
  await Promise.all([
    (service as any).handleEvent(eventA),
    (service as any).handleEvent(eventB),
    (service as any).handleEvent(eventC),
  ]);

  assertEqual(maxInFlight, 1, 'submissions from the same submitter must never overlap, regardless of which path triggered them');
  assertEqual(order.length, 3, 'all three distinct events should still eventually submit');
}

// ---------------------------------------------------------------------------
// Issue #1155: ReplayedNonce / terminal-error detection must match the real
// numeric BridgeError codes the SDK actually returns, not variant names.
// ---------------------------------------------------------------------------

export async function test_replayed_nonce_numeric_code_marks_nonce_processed(): Promise<void> {
  const service = makeTestService({
    fundCrosschain: async () => ({ status: 'failed', hash: '', error: 'HostError: Error(Contract, #15)' }),
  });
  const event = makeTestEvent();

  await (service as any).handleEvent(event);

  assert((service as any).nonces.has(event.chainId, event.txHash), 'a real HostError #15 (ReplayedNonce) must mark the nonce processed, not retry it');
  assertEqual(service.dlq.size(), 0, 'ReplayedNonce must not be dead-lettered as a failure');
}

export async function test_invalid_amount_numeric_code_is_terminal(): Promise<void> {
  const service = makeTestService({
    fundCrosschain: async () => ({ status: 'failed', hash: '', error: 'HostError: Error(Contract, #3)' }),
  });
  const event = makeTestEvent();

  await (service as any).handleEvent(event);

  assertEqual(service.dlq.size(), 1, 'InvalidAmount must be dead-lettered');
  assertEqual(service.dlq.all()[0].terminal, true, 'InvalidAmount (#3) is permanent and must be marked terminal so it is not retried');
}

export async function test_unknown_contract_error_stays_transient(): Promise<void> {
  const service = makeTestService({
    fundCrosschain: async () => ({ status: 'failed', hash: '', error: undefined }),
  });
  const event = makeTestEvent();

  await (service as any).handleEvent(event);

  assertEqual(service.dlq.size(), 1, 'an unclassifiable error must still be dead-lettered for retry');
  assertEqual(service.dlq.all()[0].terminal, false, 'an error with no extractable contract code (e.g. a bare sendTransaction ERROR) must stay in the normal transient-retry path, not be misclassified as terminal');
}

export function test_extract_contract_error_code_matches_real_format(): void {
  assertEqual(extractContractErrorCode('HostError: Error(Contract, #15)'), 15, 'must extract the numeric code from the real HostError format');
  assertEqual(extractContractErrorCode('unknown contract error'), null, 'a message with no contract error code must return null, not a false match');
}

// ---------------------------------------------------------------------------
// Issue #661: regression tests — per-signer key isolation via signerUrl nodes
// ---------------------------------------------------------------------------

export async function test_signer_url_node_signs_via_remote_call_not_local_key(): Promise<void> {
  const originalFetch = (globalThis as any).fetch;
  const seed = '11'.repeat(32);
  const expectedPubkey = signPayload(seed, Buffer.alloc(32)).pubkey;
  let calledUrl = '';
  let sentBody: any = null;
  let sentHeaders: any = null;
  (globalThis as any).fetch = async (url: string, opts: any) => {
    calledUrl = url;
    sentBody = JSON.parse(opts.body);
    const sig = signPayload(seed, computePayloadHash(sentBody));
    return {
      ok: true,
      status: 200,
      json: async () => sig,
    };
  };
  try {
    let capturedSigCount = 0;
    const service = makeTestService({
      threshold: 1,
      nodes: [{ signerUrl: 'http://signer-a.internal:4000', expectedPubkey, authToken: 'test-token-a' }],
      fundCrosschain: async (options: CrossChainFundOptions) => {
        capturedSigCount = options.sigs.length;
        return { status: 'pending', hash: 'hash' };
      },
    });

    await (service as any).handleEvent(makeTestEvent());

    assertEqual(calledUrl, 'http://signer-a.internal:4000/sign', 'should POST to the configured signer service');
    assert(typeof sentBody.chainId === 'number', 'request body must carry the structured event fields, never a private key');
    assert(typeof sentBody.payloadHash === 'undefined', 'issue #1152: the relayer must never send a pre-computed hash — the signer must recompute it itself');
    assertEqual(capturedSigCount, 1, 'the remote signature should reach the SDK call');
    assertEqual(sentHeaders?.Authorization, 'Bearer test-token-a', 'the configured bearer token must be sent to the signer service');
  } finally {
    (globalThis as any).fetch = originalFetch;
  }
}

export async function test_mixed_signer_url_and_private_key_nodes_meet_threshold(): Promise<void> {
  const originalFetch = (globalThis as any).fetch;
  const seed = '22'.repeat(32);
  const expectedPubkey = signPayload(seed, Buffer.alloc(32)).pubkey;
  (globalThis as any).fetch = async (_url: string, opts: any) => {
    const payloadHash = computePayloadHash(JSON.parse(opts.body));
    return {
      ok: true,
      status: 200,
      json: async () => signPayload(seed, payloadHash),
    };
  };
  try {
    let calls = 0;
    const service = makeTestService({
      threshold: 2,
      nodes: [{ signerUrl: 'http://signer-b.internal:4000', expectedPubkey, authToken: 'test-token-b' }, { privateKey: '05'.repeat(32) }],
      fundCrosschain: async () => {
        calls += 1;
        return { status: 'pending', hash: 'hash' };
      },
    });

    await (service as any).handleEvent(makeTestEvent());

    assertEqual(calls, 1, 'a mix of remote and local signers should still meet the threshold');
  } finally {
    (globalThis as any).fetch = originalFetch;
  }
}

export async function test_failed_signer_does_not_block_threshold_met(): Promise<void> {
  const originalFetch = (globalThis as any).fetch;
  const seedA = '41'.repeat(32);
  const seedB = '42'.repeat(32);
  const pubA = signPayload(seedA, Buffer.alloc(32)).pubkey;
  const pubB = signPayload(seedB, Buffer.alloc(32)).pubkey;
  const pubC = signPayload('43'.repeat(32), Buffer.alloc(32)).pubkey;
  (globalThis as any).fetch = async (url: string, opts: any) => {
    if (String(url).includes('signer-fails')) throw new Error('signer unavailable');
    const payloadHash = computePayloadHash(JSON.parse(opts.body));
    const seed = String(url).includes('signer-b') ? seedB : seedA;
    return { ok: true, status: 200, json: async () => signPayload(seed, payloadHash) };
  };
  try {
    let calls = 0;
    const service = makeTestService({
      threshold: 2,
      nodes: [
        { signerUrl: 'http://signer-a.internal:4000', expectedPubkey: pubA, authToken: 'test-token-a' },
        { signerUrl: 'http://signer-b.internal:4000', expectedPubkey: pubB, authToken: 'test-token-b' },
        { signerUrl: 'http://signer-fails.internal:4000', expectedPubkey: pubC, authToken: 'test-token-c' },
      ],
      fundCrosschain: async () => {
        calls += 1;
        return { status: 'pending', hash: 'hash' };
      },
    });

    await (service as any).handleEvent(makeTestEvent());

    assertEqual(calls, 1, 'two successful signers should meet threshold despite one failed signer');
    assertEqual(service.dlq.size(), 0, 'meeting threshold should not dead-letter the event');
  } finally {
    (globalThis as any).fetch = originalFetch;
  }
}

export async function test_invalid_remote_signature_is_dropped_when_threshold_is_met(): Promise<void> {
  const originalFetch = (globalThis as any).fetch;
  const expectedPubkey = signPayload('33'.repeat(32), Buffer.alloc(32)).pubkey;
  (globalThis as any).fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ pubkey: expectedPubkey, signature: 'ff'.repeat(64) }),
  });
  try {
    let submittedSigCount = 0;
    let calls = 0;
    const service = makeTestService({
      threshold: 1,
      nodes: [
        { signerUrl: 'http://signer-bad.internal:4000', expectedPubkey, authToken: 'test-token-bad' },
        { privateKey: '05'.repeat(32) },
      ],
      fundCrosschain: async (options: CrossChainFundOptions) => {
        calls += 1;
        submittedSigCount = options.sigs.length;
        return { status: 'pending', hash: 'hash' };
      },
    });

    await (service as any).handleEvent(makeTestEvent());

    assertEqual(calls, 1, 'a valid signer should still submit when another signer is invalid');
    assertEqual(submittedSigCount, 1, 'the invalid remote signature must not be submitted');
  } finally {
    (globalThis as any).fetch = originalFetch;
  }
}

function word(hex: string): string {
  return hex.padStart(64, '0');
}

function encodedString(value: string): string {
  const hex = Buffer.from(value, 'utf8').toString('hex');
  const paddedLength = Math.ceil(hex.length / 64) * 64;
  return word((hex.length / 2).toString(16)) + hex.padEnd(paddedLength, '0');
}

function makeAbiLog(
  target: string,
  asset: string,
  amount: bigint,
  overrides: { transactionHash?: string; logIndex?: string } = {},
): any {
  const targetTail = encodedString(target);
  const assetTail = encodedString(asset);
  const targetOffset = 32 * 3;
  const assetOffset = targetOffset + targetTail.length / 2;
  return {
    topics: ['0x' + '00'.repeat(32)],
    transactionHash: overrides.transactionHash ?? '0x' + 'cd'.repeat(32),
    logIndex: overrides.logIndex ?? '0x0',
    data: '0x' + word(targetOffset.toString(16)) + word(assetOffset.toString(16)) + word(amount.toString(16)) + targetTail + assetTail,
  };
}

export function test_eth_listener_decodes_realistic_abi_log_fixture(): void {
  const listener = new EthChainListener({
    rpcUrl: 'http://localhost',
    bridgeContractAddress: '0xbridge',
    eventTopic: '0xtopic',
    chainId: 1,
  });

  const log = makeAbiLog('GDESTINATION', 'CASSET', 123456789n);
  const event = (listener as any).decode(log);

  assert(event !== null, 'valid ABI log should decode');
  assertEqual(event.target, 'GDESTINATION', 'target should decode');
  assertEqual(event.asset, 'CASSET', 'asset should decode');
  assertEqual(event.amount, '123456789', 'amount should decode');

  const expectedTxHash = crypto
    .createHash('sha256')
    .update(Buffer.from((log.transactionHash as string).slice(2), 'hex'))
    .update(Buffer.alloc(4)) // logIndex 0
    .digest('hex');
  assertEqual(event.txHash, expectedTxHash, 'txHash must be derived from log.transactionHash + logIndex');
}

/**
 * Issue #665 regression: two BridgeFund logs in the SAME transaction (same
 * transactionHash, different logIndex) must produce different replay keys,
 * and the emitted event's own data must have no influence on txHash.
 */
export function test_eth_listener_derives_txhash_from_log_not_event_data(): void {
  const listener = new EthChainListener({
    rpcUrl: 'http://localhost',
    bridgeContractAddress: '0xbridge',
    eventTopic: '0xtopic',
    chainId: 1,
  });

  const sameTx = '0x' + 'ab'.repeat(32);
  const log0 = makeAbiLog('GDESTINATION', 'CASSET', 1n, { transactionHash: sameTx, logIndex: '0x0' });
  const log1 = makeAbiLog('GDESTINATION', 'CASSET', 1n, { transactionHash: sameTx, logIndex: '0x1' });

  const event0 = (listener as any).decode(log0);
  const event1 = (listener as any).decode(log1);

  assert(event0 !== null && event1 !== null, 'both logs should decode');
  assert(
    event0.txHash !== event1.txHash,
    'two logs in the same transaction must not collapse to the same replay key',
  );
}

/**
 * Issue #664 regression: a JSON-RPC `error` (e.g. "block range too large")
 * must be thrown, not silently treated as "no logs".
 */
export async function test_eth_listener_throws_on_rpc_error(): Promise<void> {
  const originalFetch = (globalThis as any).fetch;
  (globalThis as any).fetch = async () => ({
    json: async () => ({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'block range too large' } }),
  });
  try {
    const listener = new EthChainListener({
      rpcUrl: 'http://localhost',
      bridgeContractAddress: '0xbridge',
      eventTopic: '0xtopic',
      chainId: 1,
    });
    let errorMessage = '';
    try {
      await (listener as any).rpcCall('eth_getLogs', [{}]);
    } catch (error: any) {
      errorMessage = error.message;
    }
    assert(
      errorMessage.includes('eth_getLogs RPC error: block range too large'),
      'JSON-RPC errors should include the method and provider message',
    );
  } finally {
    (globalThis as any).fetch = originalFetch;
  }
}

/**
 * Issue #664 regression: a single `getLogs(fromBlock, toBlock)` call must
 * never request more than `maxBlockRange` blocks, even after long downtime.
 */
export async function test_eth_listener_bounds_block_range(): Promise<void> {
  const originalFetch = (globalThis as any).fetch;
  const requestedRanges: Array<{ fromBlock: string; toBlock: string }> = [];
  (globalThis as any).fetch = async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    requestedRanges.push(body.params[0]);
    return { json: async () => ({ jsonrpc: '2.0', id: 1, result: [] }) };
  };
  try {
    const listener = new EthChainListener({
      rpcUrl: 'http://localhost',
      bridgeContractAddress: '0xbridge',
      eventTopic: '0xtopic',
      chainId: 1,
      maxBlockRange: 500,
    });
    (listener as any).fromBlock = '0x0';
    const { queriedToBlock } = await (listener as any).getLogs(0, 100_000);
    assertEqual(queriedToBlock, 499, 'queried range must be capped at maxBlockRange - 1');
    assertEqual(requestedRanges.length, 1, 'exactly one eth_getLogs call should be made');
    assertEqual(requestedRanges[0].fromBlock, '0x0', 'fromBlock should be the checkpoint');
    assertEqual(requestedRanges[0].toBlock, '0x' + (499).toString(16), 'toBlock must not exceed maxBlockRange');
  } finally {
    (globalThis as any).fetch = originalFetch;
  }
}

export async function test_eth_listener_advances_only_through_queried_chunk(): Promise<void> {
  const requestedRanges: Array<{ fromBlock: string; toBlock: string }> = [];
  await withFakeFetch(
    (method, params) => {
      if (method === 'eth_blockNumber') return '0x186a0';
      requestedRanges.push(params[0]);
      return [];
    },
    async () => {
      const listener = new EthChainListener({
        rpcUrl: 'http://localhost',
        bridgeContractAddress: '0xbridge',
        eventTopic: '0xtopic',
        chainId: 1,
        confirmations: 0,
        maxBlockRange: 500,
        blockStorePath: tmpBlockStorePath('chunk-advance'),
      });
      (listener as any).fromBlock = '0x0';
      await (listener as any).pollOnce();

      assertEqual(requestedRanges.length, 1, 'one bounded range should be queried per poll');
      assertEqual(requestedRanges[0].fromBlock, '0x0', 'query should start at the checkpoint');
      assertEqual(requestedRanges[0].toBlock, '0x1f3', 'query should stop at the configured range limit');
      assertEqual((listener as any).fromBlock, '0x1f4', 'checkpoint should advance to the next unqueried block');
    },
  );
}

export function test_eth_listener_rejects_malformed_truncated_log_payload(): void {
  const listener = new EthChainListener({
    rpcUrl: 'http://localhost',
    bridgeContractAddress: '0xbridge',
    eventTopic: '0xtopic',
    chainId: 1,
  });

  const event = (listener as any).decode({
    topics: ['0x' + '00'.repeat(32)],
    transactionHash: '0x' + 'cd'.repeat(32),
    logIndex: '0x0',
    data: '0x1234',
  });

  assertEqual(event, null, 'truncated ABI log should be rejected');
}

export function test_eth_listener_rejects_log_missing_transaction_hash(): void {
  const listener = new EthChainListener({
    rpcUrl: 'http://localhost',
    bridgeContractAddress: '0xbridge',
    eventTopic: '0xtopic',
    chainId: 1,
  });
  const log = makeAbiLog('GDESTINATION', 'CASSET', 100n);
  delete log.transactionHash;
  assertEqual((listener as any).decode(log), null, 'log without transaction hash must be rejected');
}

export function test_block_store_save_and_load(): void {
  const filePath = tmpBlockStorePath('block-store');
  try {
    const store = new BlockStore(filePath);
    store.save('0x123');
    assertEqual(store.load(), '0x123', 'BlockStore should persist its cursor');
  } finally {
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Issue #663: regression tests — fromBlock resolution and advancement
// ---------------------------------------------------------------------------

function withFakeFetch<T>(handler: (method: string, params: any) => any, fn: () => Promise<T>): Promise<T> {
  const original = (globalThis as any).fetch;
  (globalThis as any).fetch = async (_url: string, opts: any) => {
    const body = JSON.parse(opts.body);
    const result = handler(body.method, body.params);
    return { json: async () => ({ result }) };
  };
  return fn().finally(() => {
    (globalThis as any).fetch = original;
  });
}

function tmpBlockStorePath(name: string): string {
  return path.join(require('os').tmpdir(), `eth-block-${name}-${Date.now()}-${Math.random()}.json`);
}

export async function test_eth_listener_resolves_latest_to_concrete_block_on_first_poll(): Promise<void> {
  await withFakeFetch(
    (method) => (method === 'eth_blockNumber' ? '0x64' : []),
    async () => {
      const listener = new EthChainListener({
        rpcUrl: 'http://localhost',
        bridgeContractAddress: '0xbridge',
        eventTopic: '0xtopic',
        chainId: 1,
        blockStorePath: tmpBlockStorePath('resolve'),
      });
      await (listener as any).pollOnce();
      assertEqual((listener as any).fromBlock, '0x64', 'fromBlock should resolve to a concrete block number on first poll');
    },
  );
}

export async function test_eth_listener_advances_from_block_even_with_no_logs(): Promise<void> {
  let blockNumberCalls = 0;
  await withFakeFetch(
    (method) => {
      if (method === 'eth_blockNumber') {
        blockNumberCalls += 1;
        return '0x' + (100 + blockNumberCalls).toString(16);
      }
      return []; // no matching logs, ever
    },
    async () => {
      const listener = new EthChainListener({
        rpcUrl: 'http://localhost',
        bridgeContractAddress: '0xbridge',
        eventTopic: '0xtopic',
        chainId: 1,
        confirmations: 0,
        blockStorePath: tmpBlockStorePath('advance'),
      });
      await (listener as any).pollOnce(); // resolves 'latest' -> 0x65
      const afterFirst = (listener as any).fromBlock;
      await (listener as any).pollOnce(); // queries logs (none), must still advance
      const afterSecond = (listener as any).fromBlock;
      assert(afterFirst !== afterSecond, 'fromBlock must advance past the queried range even when no logs are returned');
    },
  );
}

// ---------------------------------------------------------------------------
// Issue #662: regression tests — confirmation-depth buffer / reorg protection
// ---------------------------------------------------------------------------

export async function test_eth_listener_withholds_logs_within_confirmation_depth(): Promise<void> {
  await withFakeFetch(
    (method) => (method === 'eth_blockNumber' ? '0x64' : []), // latest = 100
    async () => {
      const listener = new EthChainListener({
        rpcUrl: 'http://localhost',
        bridgeContractAddress: '0xbridge',
        eventTopic: '0xtopic',
        chainId: 1,
        confirmations: 12,
        blockStorePath: tmpBlockStorePath('confirm-init'),
      });
      await (listener as any).pollOnce(); // resolves fromBlock -> 0x64 (100)

      let getLogsCalled = false;
      const originalFetch = (globalThis as any).fetch;
      (globalThis as any).fetch = async (_url: string, opts: any) => {
        const body = JSON.parse(opts.body);
        if (body.method === 'eth_blockNumber') return { json: async () => ({ result: '0x65' }) }; // latest = 101, only 1 new block
        getLogsCalled = true;
        return { json: async () => ({ result: [] }) };
      };
      try {
        await (listener as any).pollOnce();
      } finally {
        (globalThis as any).fetch = originalFetch;
      }

      assert(!getLogsCalled, 'logs within the confirmation window must not be queried yet');
      assertEqual((listener as any).fromBlock, '0x64', 'fromBlock must not advance until blocks are confirmed');
    },
  );
}

export async function test_eth_listener_skips_removed_reorged_logs(): Promise<void> {
  await withFakeFetch(
    (method) => {
      if (method === 'eth_blockNumber') return '0x64';
      return [{ topics: ['0x' + '00'.repeat(32), '0x' + 'cd'.repeat(32)], data: '0x1234', removed: true }];
    },
    async () => {
      const listener = new EthChainListener({
        rpcUrl: 'http://localhost',
        bridgeContractAddress: '0xbridge',
        eventTopic: '0xtopic',
        chainId: 1,
        confirmations: 0,
        blockStorePath: tmpBlockStorePath('removed-init'),
      });
      await (listener as any).pollOnce(); // resolve fromBlock

      let emitted = 0;
      (listener as any).onEvent = () => {
        emitted += 1;
      };
      await (listener as any).pollOnce(); // poll with a removed:true log present

      assertEqual(emitted, 0, 'removed:true (reorged) logs must not be acted on');
    },
  );
}

export async function test_pending_submission_does_not_advance_persisted_eth_cursor(): Promise<void> {
  const filePath = tmpBlockStorePath('pending-submission');
  const store = new BlockStore(filePath);
  store.save('0x64');

  let signalStarted!: () => void;
  const submissionStarted = new Promise<void>((resolve) => { signalStarted = resolve; });
  let releaseSubmission!: () => void;
  const submissionGate = new Promise<void>((resolve) => { releaseSubmission = resolve; });
  const service = makeTestService({
    fundCrosschain: async () => {
      signalStarted();
      await submissionGate;
      return { status: 'pending', hash: 'stellar-tx' };
    },
  });
  const listener = new EthChainListener({
    rpcUrl: 'http://localhost',
    bridgeContractAddress: '0xbridge',
    eventTopic: '0xtopic',
    chainId: 1,
    confirmations: 0,
    blockStorePath: filePath,
  });
  (listener as any).onEvent = (event: BridgeEvent) => (service as any).handleEvent(event);

  try {
    await withFakeFetch(
      (method) => method === 'eth_blockNumber' ? '0x64' : [makeAbiLog(TEST_TARGET_PUBKEY, TEST_ASSET_CONTRACT, 100n)],
      async () => {
        const polling = (listener as any).pollOnce() as Promise<void>;
        await submissionStarted;
        assertEqual(store.load(), '0x64', 'persisted fromBlock must remain unchanged while fundCrosschain is pending');
        releaseSubmission();
        await polling;
        assertEqual(store.load(), '0x65', 'persisted fromBlock should advance after submission completes');
      },
    );
  } finally {
    releaseSubmission();
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }
}

export function test_solana_listener_rejects_bad_log_lines(): void {
  const listener = new SolanaChainListener({
    wsUrl: 'ws://localhost',
    programId: 'program',
    chainId: 101,
  });

  const decodeLine = (line: string, signature = '1'.repeat(64)) =>
    (listener as any).decodeLine(line, signature, 0);
  assertEqual(decodeLine('Program log: bridge_fund:target:asset'), null, 'missing amount should be rejected');
  assertEqual(decodeLine('Program log: bridge_fund:target:asset:100:extra'), null, 'extra colon should be rejected');
  assertEqual(decodeLine('Program log: bridge_fund:target:asset:not-a-number'), null, 'non-numeric amount should be rejected');
  assertEqual(
    decodeLine('Program log: bridge_fund:target:asset:100', 'invalid-signature'),
    null,
    'a notification signature that does not base58-decode to 64 bytes should be rejected',
  );
  assertEqual(
    decodeLine('Program log: bridge_fund:target:asset:100', 'not*base58!'),
    null,
    'a notification signature with characters outside the base58 alphabet should be rejected',
  );
}

export function test_solana_replay_key_uses_notification_signature_and_line_index(): void {
  const listener = new SolanaChainListener({
    wsUrl: 'ws://localhost',
    programId: 'bridge-program',
    chainId: 101,
  });
  const log = 'Program log: bridge_fund:GDEST:CASSET:100';
  const logs = [
    'Program bridge-program invoke [1]',
    log,
    log,
    'Program bridge-program success',
  ];
  const first = (listener as any).extractBridgeFundEvents(logs, '1'.repeat(64)) as BridgeEvent[];
  const replay = (listener as any).extractBridgeFundEvents(logs, '1'.repeat(64)) as BridgeEvent[];
  const otherTransaction = (listener as any).extractBridgeFundEvents(logs, '1'.repeat(63) + '2') as BridgeEvent[];

  assertEqual(first.length, 2, 'both bridge_fund lines should be decoded');
  assertEqual(first[0].txHash, replay[0].txHash, 'replaying the same notification should preserve the replay key');
  assert(first[0].txHash !== first[1].txHash, 'bridge_fund lines in one transaction need distinct replay keys');
  assert(first[0].txHash !== otherTransaction[0].txHash, 'identical log text from different transactions needs distinct replay keys');
}

// ---------------------------------------------------------------------------
// Issue #293: regression test — payload hash must match on-chain algorithm
// ---------------------------------------------------------------------------

export function test_payload_hash_matches_onchain_algorithm(): void {
  // Use the same known inputs as the contract's unit test:
  //   chain_id = 1, tx_hash = 0xab... (32 bytes)
  const event = makeTestEvent({
    chainId: 1,
    txHash: 'ab'.repeat(32),
    target: 'GDESTINATION',
    asset: 'CASSET',
    amount: '1000',
  });

  const hash = computePayloadHash(event);
  assert(hash instanceof Buffer && hash.length === 32, 'payload hash must be 32 bytes');

  // Re-compute manually to verify the structure matches the contract.
  const chainIdBuf = Buffer.alloc(4);
  chainIdBuf.writeUInt32BE(event.chainId);
  const txHashBuf = Buffer.from(event.txHash, 'hex');
  const targetHash = crypto.createHash('sha256').update(Buffer.from(event.target, 'utf8')).digest();
  const assetHash = crypto.createHash('sha256').update(Buffer.from(event.asset, 'utf8')).digest();
  const amountBuf = Buffer.alloc(16);
  const amountBig = BigInt(event.amount);
  amountBuf.writeBigUInt64BE(amountBig >> 64n, 0);
  amountBuf.writeBigUInt64BE(amountBig & BigInt('0xFFFFFFFFFFFFFFFF'), 8);
  const nonce = computeNonce(event.chainId, event.txHash);

  const expected = crypto
    .createHash('sha256')
    .update(chainIdBuf)
    .update(txHashBuf)
    .update(targetHash)
    .update(assetHash)
    .update(amountBuf)
    .update(nonce)
    .digest();

  assertEqual(hash.toString('hex'), expected.toString('hex'), 'payload hash must match on-chain algorithm');
}

// ---------------------------------------------------------------------------
// Issue #294: regression test — large 18-decimal amounts must not throw
// ---------------------------------------------------------------------------

export function test_amount_encoding_handles_large_decimals(): void {
  // 10 ETH in wei: 10 * 10^18
  const event = makeTestEvent({ amount: '10000000000000000000' });
  const hash = computePayloadHash(event);
  assert(hash instanceof Buffer && hash.length === 32, 'large amount payload hash must be 32 bytes');

  // 1_000_000 USDC in micro-USDC: 1_000_000 * 10^6
  const event2 = makeTestEvent({ amount: '1000000000000' });
  const hash2 = computePayloadHash(event2);
  assert(hash2 instanceof Buffer && hash2.length === 32, 'large USDC amount payload hash must be 32 bytes');

  // Verify the low 64 bits are ≥ 2^63 (the bug this test guards against)
  const bigAmount = BigInt('10000000000000000000');
  const low64 = bigAmount & BigInt('0xFFFFFFFFFFFFFFFF');
  assert(low64 >= 1n << 63n, 'test value must exercise the signed-64-bit range to be meaningful');
}

// ---------------------------------------------------------------------------
// Issue #292: regression test — signPayload must produce real Ed25519 sigs
// ---------------------------------------------------------------------------

export function test_signature_passes_ed25519_verify(): void {
  const privateKeyHex = '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20';
  const payloadHash = crypto.createHash('sha256').update('test payload').digest();
  const sig = signPayload(privateKeyHex, payloadHash);

  assertEqual(sig.pubkey.length, 64, 'pubkey must be 32 bytes as hex (64 chars)');
  assertEqual(sig.signature.length, 128, 'signature must be 64 bytes as hex (128 chars)');

  // Verify using Node.js built-in Ed25519 verification.
  const rawPubkey = Buffer.from(sig.pubkey, 'hex');
  const rawSignature = Buffer.from(sig.signature, 'hex');

  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  const spkiKey = Buffer.concat([spkiPrefix, rawPubkey]);
  const publicKey = crypto.createPublicKey({ key: spkiKey, format: 'der', type: 'spki' });

  const isValid = crypto.verify(null, payloadHash, publicKey, rawSignature);
  assert(isValid, 'Ed25519 signature must verify against the corresponding pubkey');
}

export function test_signature_from_known_seed_is_deterministic(): void {
  const seed = 'ff'.repeat(32);
  const hash = crypto.createHash('sha256').update('deterministic').digest();
  const sig1 = signPayload(seed, hash);
  const sig2 = signPayload(seed, hash);
  assertEqual(sig1.pubkey, sig2.pubkey, 'same seed must produce same pubkey');
  assertEqual(sig1.signature, sig2.signature, 'same seed + same hash must produce same signature');
}

// ---------------------------------------------------------------------------
// Startup environment variable validation (Issues 3 & 4)
// ---------------------------------------------------------------------------

export interface ValidatedEthEnv {
  rpcUrl: string;
  bridgeContractAddress: string;
  eventTopic: string;
  chainId: number;
  confirmations: number;
}

export interface ValidatedSolanaEnv {
  wsUrl: string;
  programId: string;
  chainId: number;
  httpUrl: string;
}

export interface ValidatedEnv {
  contractId: string;
  rpcUrl: string;
  networkPassphrase: string;
  submitterSecretKey: string;
  threshold: number;
  relayerPrivateKeys: string[];
  relayerSignerUrls: string[];
  /** One 64-hex Ed25519 public key per RELAYER_SIGNER_URLS entry, in order. */
  relayerSignerPubkeys: string[];
  healthPort: number;
  stateDir: string;
  /** Resolved processed-nonce store path (NONCE_STORE_PATH or state dir). */
  nonceStorePath: string;
  /** Resolved dead-letter store path (DEAD_LETTER_STORE_PATH or state dir). */
  deadLetterQueuePath: string;
  /** Dead-letter attempt budget (DLQ_MAX_ATTEMPTS). */
  dlqMaxAttempts: number;
  /** Dead-letter back-off ceiling in ms (DLQ_MAX_BACKOFF_MS). */
  dlqMaxBackoffMs: number;
  eth?: ValidatedEthEnv;
  solana?: ValidatedSolanaEnv;
}

/**
 * Parse a required chain-id environment variable as a non-negative integer.
 * Used for `ETH_CHAIN_ID` / `SOLANA_CHAIN_ID`, which are only required when
 * the corresponding listener is enabled (Issue: chain ids were previously
 * hard-coded to 1 / 101, which silently signs testnet events as mainnet).
 */
export function requireChainId(env: NodeJS.ProcessEnv, name: string): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    throw new Error(`${name} is required but was not set`);
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be a non-negative integer, got: "${raw}"`);
  }
  const chainId = Number(raw.trim());
  if (!Number.isSafeInteger(chainId)) {
    throw new Error(`${name} must be a non-negative integer, got: "${raw}"`);
  }
  return chainId;
}

/**
 * Validate that all required environment variables are present and well-formed.
 * Throws a descriptive Error on the first missing or invalid variable so the
 * process exits with a clear message instead of a cryptic undefined-dereference
 * deep inside an SDK call.
 *
 * Exported so it can be unit-tested independently of process.exit.
 */
export function validateEnv(env: NodeJS.ProcessEnv = process.env): ValidatedEnv {
  // Issue #1307: collect every problem instead of throwing on the first one so
  // an operator sees the whole report in a single startup failure. Secret
  // values are never echoed back — only the key name and the reason.
  const problems: string[] = [];

  function requireString(name: string, customMessage?: string): string {
    const value = env[name];
    if (value === undefined || value.trim() === '') {
      problems.push(customMessage ?? `${name} is required but was not set`);
      return '';
    }
    return value.trim();
  }

  function parseNonNegativeInteger(
    raw: string | undefined,
    name: string,
    fallback: number,
  ): number {
    if (raw === undefined) return fallback;
    if (!/^\d+$/.test(raw.trim())) {
      problems.push(`${name} must be a non-negative integer, got: "${raw}"`);
      return fallback;
    }
    const value = Number(raw.trim());
    if (!Number.isSafeInteger(value)) {
      problems.push(`${name} must be a non-negative integer, got: "${raw}"`);
      return fallback;
    }
    return value;
  }

  const contractId = requireString('CONTRACT_ID');
  const rpcUrl = requireString('STELLAR_RPC_URL');
  const networkPassphrase = requireString('NETWORK_PASSPHRASE');
  const submitterSecretKey = requireString('RELAYER_SECRET_KEY');

  const thresholdRaw = env['THRESHOLD'] ?? '1';
  let threshold = 1;
  if (!/^\d+$/.test(thresholdRaw.trim())) {
    problems.push(`THRESHOLD must be a positive integer, got: "${thresholdRaw}"`);
  } else {
    threshold = Number(thresholdRaw.trim());
    if (!Number.isSafeInteger(threshold) || threshold < 1) {
      problems.push(`THRESHOLD must be a positive integer, got: "${thresholdRaw}"`);
    }
  }

  const relayerPrivateKeys = (env['RELAYER_PRIVATE_KEYS'] ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);
  const relayerSignerUrls = (env['RELAYER_SIGNER_URLS'] ?? '')
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean);
  const relayerSignerPubkeys = (env['RELAYER_SIGNER_PUBKEYS'] ?? '')
    .split(',')
    .map((pubkey) => pubkey.trim())
    .filter(Boolean);

  if (relayerPrivateKeys.length === 0 && relayerSignerUrls.length === 0) {
    problems.push(
      'RELAYER_SIGNER_URLS or RELAYER_PRIVATE_KEYS is required and must contain at least one entry',
    );
  }

  // Signer configuration must be complete and well-formed before the process
  // starts serving events: an empty or short RELAYER_SIGNER_PUBKEYS list used
  // to surface only when the first event arrived, dead-lettering every event
  // from a process that should never have booted.
  if (relayerSignerUrls.length > 0) {
    if (relayerSignerPubkeys.length !== relayerSignerUrls.length) {
      throw new Error(
        `RELAYER_SIGNER_PUBKEYS must contain exactly one 64-hex public key per RELAYER_SIGNER_URLS entry ` +
        `(${relayerSignerUrls.length} expected, got ${relayerSignerPubkeys.length})`,
      );
    }
    for (const pubkey of relayerSignerPubkeys) {
      if (!/^[0-9a-f]{64}$/i.test(pubkey)) {
        throw new Error(
          `RELAYER_SIGNER_PUBKEYS entries must be 64-character hex Ed25519 public keys, got: "${pubkey}"`,
        );
      }
    }
  }

  // Malformed in-process seeds used to throw from Keypair.fromRawEd25519Seed
  // per event; validate them once at startup instead.
  for (const privateKey of relayerPrivateKeys) {
    if (!/^[0-9a-f]{64}$/i.test(privateKey)) {
      throw new Error(
        `RELAYER_PRIVATE_KEYS entries must be 64-character hex Ed25519 seeds, got: "${privateKey.slice(0, 6)}…"`,
      );
    }
  }

  // The threshold cannot be met by the configured signer nodes: rejecting it
  // here keeps a misconfigured deployment from dead-lettering every event.
  const signerNodeCount = relayerSignerUrls.length > 0
    ? relayerSignerUrls.length
    : relayerPrivateKeys.length;
  if (threshold > signerNodeCount) {
    throw new Error(
      `THRESHOLD (${threshold}) must not exceed the configured signer node count (${signerNodeCount})`,
    );
  }

  // State files default to inside RELAYER_STATE_DIR so an operator that mounts
  // a volume there keeps the nonce set and the dead-letter queue across a
  // container rebuild, exactly like the listener cursors.
  const stateDir = env['RELAYER_STATE_DIR']?.trim() || '.relayer-state';
  const nonceStorePath = env['NONCE_STORE_PATH']?.trim() ||
    path.join(stateDir, DEFAULT_NONCE_STORE_FILE);
  const deadLetterQueuePath = env['DEAD_LETTER_STORE_PATH']?.trim() ||
    path.join(stateDir, DEFAULT_DEAD_LETTER_STORE_FILE);
  const dlqMaxAttempts = parseNonNegativeInteger(
    env['DLQ_MAX_ATTEMPTS'],
    'DLQ_MAX_ATTEMPTS',
    DEFAULT_DLQ_MAX_ATTEMPTS,
  );
  const dlqMaxBackoffMs = parseNonNegativeInteger(
    env['DLQ_MAX_BACKOFF_MS'],
    'DLQ_MAX_BACKOFF_MS',
    DEFAULT_DLQ_MAX_BACKOFF_MS,
  );
  const healthPort = parseNonNegativeInteger(
    env['HEALTH_PORT'],
    'HEALTH_PORT',
    3000,
  );

  let eth: ValidatedEthEnv | undefined;
  if (env['ETH_RPC_URL'] && env['ETH_RPC_URL'].trim() !== '') {
    const ethRpcUrl = env['ETH_RPC_URL'].trim();
    const bridgeContractAddress = requireString(
      'ETH_BRIDGE_CONTRACT',
      'ETH_BRIDGE_CONTRACT is required when ETH_RPC_URL is set',
    );
    const eventTopic = requireString(
      'ETH_EVENT_TOPIC',
      'ETH_EVENT_TOPIC is required when ETH_RPC_URL is set',
    );
    eth = {
      rpcUrl: ethRpcUrl,
      bridgeContractAddress,
      eventTopic,
      chainId: requireChainId(env, 'ETH_CHAIN_ID'),
      confirmations: parseNonNegativeInteger(
        env['ETH_CONFIRMATIONS'],
        'ETH_CONFIRMATIONS',
        DEFAULT_ETH_CONFIRMATIONS,
      ),
    };
  }

  let solana: ValidatedSolanaEnv | undefined;
  if (env['SOLANA_WS_URL'] && env['SOLANA_WS_URL'].trim() !== '') {
    const wsUrl = env['SOLANA_WS_URL'].trim();
    const programId = requireString(
      'SOLANA_PROGRAM_ID',
      'SOLANA_PROGRAM_ID is required when SOLANA_WS_URL is set',
    );
    const httpUrl = requireString(
      'SOLANA_HTTP_URL',
      'SOLANA_HTTP_URL is required when SOLANA_WS_URL is set',
    );
    solana = {
      wsUrl,
      programId,
      chainId: requireChainId(env, 'SOLANA_CHAIN_ID'),
      httpUrl,
    };
  }

  return {
    contractId,
    rpcUrl,
    networkPassphrase,
    submitterSecretKey,
    threshold,
    relayerPrivateKeys,
    relayerSignerUrls,
    relayerSignerPubkeys,
    healthPort,
    stateDir,
    nonceStorePath,
    deadLetterQueuePath,
    dlqMaxAttempts,
    dlqMaxBackoffMs,
    eth,
    solana,
  };
}

// ---------------------------------------------------------------------------
// Tests for env validation (Issues 3 & 4)
// ---------------------------------------------------------------------------

export function test_missing_contract_id_throws(): void {
  const env: NodeJS.ProcessEnv = {
    STELLAR_RPC_URL: 'http://localhost',
    NETWORK_PASSPHRASE: 'test',
    RELAYER_SECRET_KEY: 'secret',
    RELAYER_PRIVATE_KEYS: '01'.repeat(32),
  };
  try {
    validateEnv(env);
    throw new Error('Expected validateEnv to throw but it did not');
  } catch (e: any) {
    assert(e.message.includes('CONTRACT_ID'), `expected CONTRACT_ID error, got: ${e.message}`);
  }
}

export function test_missing_rpc_url_throws(): void {
  const env: NodeJS.ProcessEnv = {
    CONTRACT_ID: 'C_TEST',
    NETWORK_PASSPHRASE: 'test',
    RELAYER_SECRET_KEY: 'secret',
    RELAYER_PRIVATE_KEYS: '01'.repeat(32),
  };
  try {
    validateEnv(env);
    throw new Error('Expected validateEnv to throw but it did not');
  } catch (e: any) {
    assert(e.message.includes('STELLAR_RPC_URL'), `expected STELLAR_RPC_URL error, got: ${e.message}`);
  }
}

export function test_nan_threshold_is_rejected(): void {
  const env: NodeJS.ProcessEnv = {
    CONTRACT_ID: 'C_TEST',
    STELLAR_RPC_URL: 'http://localhost',
    NETWORK_PASSPHRASE: 'test',
    RELAYER_SECRET_KEY: 'secret',
    RELAYER_PRIVATE_KEYS: '01'.repeat(32),
    THRESHOLD: 'abc',
  };
  try {
    validateEnv(env);
    throw new Error('Expected validateEnv to throw but it did not');
  } catch (e: any) {
    assert(e.message.includes('THRESHOLD'), `expected THRESHOLD error, got: ${e.message}`);
  }
}

export function test_invalid_eth_confirmations_are_rejected(): void {
  const env: NodeJS.ProcessEnv = {
    CONTRACT_ID: 'C_TEST',
    STELLAR_RPC_URL: 'http://localhost',
    NETWORK_PASSPHRASE: 'test',
    RELAYER_SECRET_KEY: 'secret',
    RELAYER_PRIVATE_KEYS: '01'.repeat(32),
    ETH_RPC_URL: 'http://localhost:8545',
    ETH_BRIDGE_CONTRACT: '0xbridge',
    ETH_EVENT_TOPIC: '0xtopic',
    ETH_CHAIN_ID: '11155111',
    ETH_CONFIRMATIONS: 'x',
  };
  try {
    validateEnv(env);
    throw new Error('Expected validateEnv to throw but it did not');
  } catch (e: any) {
    assert(e.message.includes('ETH_CONFIRMATIONS'), `expected ETH_CONFIRMATIONS error, got: ${e.message}`);
  }
}

export function test_invalid_health_port_is_rejected(): void {
  const env: NodeJS.ProcessEnv = {
    CONTRACT_ID: 'C_TEST',
    STELLAR_RPC_URL: 'http://localhost',
    NETWORK_PASSPHRASE: 'test',
    RELAYER_SECRET_KEY: 'secret',
    RELAYER_PRIVATE_KEYS: '01'.repeat(32),
    HEALTH_PORT: 'abc',
  };
  try {
    validateEnv(env);
    throw new Error('Expected validateEnv to throw but it did not');
  } catch (e: any) {
    assert(e.message.includes('HEALTH_PORT'), `expected HEALTH_PORT error, got: ${e.message}`);
  }
}

export function test_zero_threshold_is_rejected(): void {
  const env: NodeJS.ProcessEnv = {
    CONTRACT_ID: 'C_TEST',
    STELLAR_RPC_URL: 'http://localhost',
    NETWORK_PASSPHRASE: 'test',
    RELAYER_SECRET_KEY: 'secret',
    RELAYER_PRIVATE_KEYS: '01'.repeat(32),
    THRESHOLD: '0',
  };
  try {
    validateEnv(env);
    throw new Error('Expected validateEnv to throw but it did not');
  } catch (e: any) {
    assert(e.message.includes('THRESHOLD'), `expected THRESHOLD error, got: ${e.message}`);
  }
}

export function test_missing_chain_id_throws(): void {
  try {
    requireChainId({}, 'ETH_CHAIN_ID');
    throw new Error('Expected requireChainId to throw but it did not');
  } catch (e: any) {
    assert(e.message.includes('ETH_CHAIN_ID'), `expected ETH_CHAIN_ID error, got: ${e.message}`);
  }
}

export function test_non_numeric_chain_id_throws(): void {
  try {
    requireChainId({ SOLANA_CHAIN_ID: 'not-a-number' }, 'SOLANA_CHAIN_ID');
    throw new Error('Expected requireChainId to throw but it did not');
  } catch (e: any) {
    assert(e.message.includes('SOLANA_CHAIN_ID'), `expected SOLANA_CHAIN_ID error, got: ${e.message}`);
  }
}

export function test_valid_chain_id_parses_correctly(): void {
  assertEqual(requireChainId({ ETH_CHAIN_ID: '11155111' }, 'ETH_CHAIN_ID'), 11155111, 'ETH_CHAIN_ID');
}

export function test_valid_env_parses_correctly(): void {
  const env: NodeJS.ProcessEnv = {
    CONTRACT_ID: 'C_TEST',
    STELLAR_RPC_URL: 'http://localhost',
    NETWORK_PASSPHRASE: 'test network',
    RELAYER_SECRET_KEY: 'my-secret',
    RELAYER_PRIVATE_KEYS: '01'.repeat(32) + ',' + '02'.repeat(32),
    THRESHOLD: '2',
  };
  const result = validateEnv(env);
  assertEqual(result.contractId, 'C_TEST', 'contractId');
  assertEqual(result.threshold, 2, 'threshold');
  assertEqual(result.relayerPrivateKeys.length, 2, 'relayer key count');
  assertEqual(result.healthPort, 3000, 'default health port');
}

export function test_solana_env_includes_http_backfill_configuration(): void {
  const env: NodeJS.ProcessEnv = {
    CONTRACT_ID: 'C_TEST',
    STELLAR_RPC_URL: 'http://localhost',
    NETWORK_PASSPHRASE: 'test network',
    RELAYER_SECRET_KEY: 'my-secret',
    RELAYER_PRIVATE_KEYS: '01'.repeat(32),
    SOLANA_WS_URL: 'ws://localhost',
    SOLANA_HTTP_URL: 'http://localhost',
    SOLANA_PROGRAM_ID: 'program',
    SOLANA_CHAIN_ID: '101',
    RELAYER_STATE_DIR: '/tmp/relayer-state',
  };
  const result = validateEnv(env);
  assertEqual(result.solana?.httpUrl, 'http://localhost', 'Solana HTTP URL');
  assertEqual(result.stateDir, '/tmp/relayer-state', 'relayer state directory');
}

export function test_valid_env_accepts_signer_urls_only(): void {
  const pubkeyA = '0a'.repeat(32);
  const pubkeyB = '0b'.repeat(32);
  const env: NodeJS.ProcessEnv = {
    CONTRACT_ID: 'C_TEST',
    STELLAR_RPC_URL: 'http://localhost',
    NETWORK_PASSPHRASE: 'test network',
    RELAYER_SECRET_KEY: 'my-secret',
    RELAYER_SIGNER_URLS: 'http://signer-a.internal:4000, http://signer-b.internal:4000',
    RELAYER_SIGNER_PUBKEYS: `${pubkeyA},${pubkeyB}`,
  };
  const result = validateEnv(env);
  assertEqual(result.relayerSignerUrls.length, 2, 'relayer signer URL count');
  assertEqual(result.relayerSignerUrls[0], 'http://signer-a.internal:4000', 'first signer URL');
  assertEqual(result.relayerSignerUrls[1], 'http://signer-b.internal:4000', 'second signer URL');
  assertEqual(result.relayerSignerPubkeys.length, 2, 'relayer signer pubkey count');
  assertEqual(result.relayerSignerPubkeys[0], pubkeyA, 'first signer pubkey');
  assertEqual(result.relayerSignerPubkeys[1], pubkeyB, 'second signer pubkey');
  assertEqual(result.relayerPrivateKeys.length, 0, 'no private keys required with signer URLs');
}

// ---------------------------------------------------------------------------
// Issue #1177: signer configuration must be validated at startup, and state
// files must resolve inside RELAYER_STATE_DIR.
// ---------------------------------------------------------------------------

function baseValidSignerEnv(): NodeJS.ProcessEnv {
  return {
    CONTRACT_ID: 'C_TEST',
    STELLAR_RPC_URL: 'http://localhost',
    NETWORK_PASSPHRASE: 'test network',
    RELAYER_SECRET_KEY: 'my-secret',
    RELAYER_SIGNER_URLS: 'http://signer-a.internal:4000,http://signer-b.internal:4000',
    RELAYER_SIGNER_PUBKEYS: `${'0a'.repeat(32)},${'0b'.repeat(32)}`,
    THRESHOLD: '2',
  };
}

function expectValidateEnvRejection(env: NodeJS.ProcessEnv, expectedFragment: string): void {
  try {
    validateEnv(env);
    throw new Error(`Expected validateEnv to throw mentioning "${expectedFragment}" but it did not`);
  } catch (e: any) {
    assert(
      e.message.includes(expectedFragment),
      `expected "${expectedFragment}" in error, got: ${e.message}`,
    );
  }
}

export function test_missing_signer_pubkeys_throws(): void {
  const env = baseValidSignerEnv();
  delete env['RELAYER_SIGNER_PUBKEYS'];
  expectValidateEnvRejection(env, 'RELAYER_SIGNER_PUBKEYS');
}

export function test_signer_pubkey_count_mismatch_throws(): void {
  const env = baseValidSignerEnv();
  env['RELAYER_SIGNER_PUBKEYS'] = '0a'.repeat(32); // one entry for two signer URLs
  expectValidateEnvRejection(env, 'RELAYER_SIGNER_PUBKEYS');
}

export function test_invalid_signer_pubkey_hex_throws(): void {
  const env = baseValidSignerEnv();
  env['RELAYER_SIGNER_PUBKEYS'] = `not-hex,${'0b'.repeat(32)}`;
  expectValidateEnvRejection(env, 'RELAYER_SIGNER_PUBKEYS');
}

export function test_malformed_private_key_seed_throws(): void {
  const env: NodeJS.ProcessEnv = {
    CONTRACT_ID: 'C_TEST',
    STELLAR_RPC_URL: 'http://localhost',
    NETWORK_PASSPHRASE: 'test network',
    RELAYER_SECRET_KEY: 'my-secret',
    RELAYER_PRIVATE_KEYS: 'zzzz-not-a-seed',
  };
  expectValidateEnvRejection(env, 'RELAYER_PRIVATE_KEYS');
}

export function test_threshold_above_signer_node_count_throws(): void {
  const env = baseValidSignerEnv();
  env['THRESHOLD'] = '3'; // two signer nodes configured
  expectValidateEnvRejection(env, 'THRESHOLD');
}

export function test_state_files_default_into_state_dir(): void {
  const stateDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'relayer-state-dir-'));
  const nonceOverride = tempStorePath('nonce-override');
  const dlqOverride = tempStorePath('dlq-override');
  try {
    const defaulted = validateEnv({
      ...baseValidSignerEnv(),
      RELAYER_STATE_DIR: stateDir,
    });
    assertEqual(
      defaulted.nonceStorePath,
      path.join(stateDir, DEFAULT_NONCE_STORE_FILE),
      'nonce store must default into RELAYER_STATE_DIR',
    );
    assertEqual(
      defaulted.deadLetterQueuePath,
      path.join(stateDir, DEFAULT_DEAD_LETTER_STORE_FILE),
      'dead-letter store must default into RELAYER_STATE_DIR',
    );

    const overridden = validateEnv({
      ...baseValidSignerEnv(),
      RELAYER_STATE_DIR: stateDir,
      NONCE_STORE_PATH: nonceOverride,
      DEAD_LETTER_STORE_PATH: dlqOverride,
    });
    assertEqual(overridden.nonceStorePath, nonceOverride, 'NONCE_STORE_PATH must win over the state dir');
    assertEqual(overridden.deadLetterQueuePath, dlqOverride, 'DEAD_LETTER_STORE_PATH must win over the state dir');

    // The service itself must write both files under the state directory, not
    // into the working directory.
    const service = new RelayerService({
      contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4',
      rpcUrl: 'http://localhost:8000',
      networkPassphrase: 'Test SDF Network ; September 2015',
      submitterSecretKey: Keypair.random().secret(),
      threshold: 1,
      nodes: [],
      listeners: [],
      nonceStorePath: defaulted.nonceStorePath,
      deadLetterQueuePath: defaulted.deadLetterQueuePath,
    });
    const event = makeTestEvent();
    (service as any).nonces.mark(event.chainId, event.txHash);
    service.dlq.enqueue(event, 0, 1, 'state dir placement test');
    assert(
      fs.existsSync(path.join(stateDir, DEFAULT_NONCE_STORE_FILE)),
      'nonce store file must be created inside RELAYER_STATE_DIR',
    );
    assert(
      fs.existsSync(path.join(stateDir, DEFAULT_DEAD_LETTER_STORE_FILE)),
      'dead-letter store file must be created inside RELAYER_STATE_DIR',
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    try { fs.unlinkSync(nonceOverride); } catch { /* not created */ }
    try { fs.unlinkSync(dlqOverride); } catch { /* not created */ }
  }
}

// ---------------------------------------------------------------------------
// Issue #668: regression tests — finalized commitment + reconnect backfill
// ---------------------------------------------------------------------------

export function test_solana_listener_subscribes_with_finalized_commitment(): void {
  const payload = JSON.parse(buildSolanaSubscribePayload('program'));
  assertEqual(payload.method, 'logsSubscribe', 'should subscribe to logs');
  assertEqual(
    payload.params[1].commitment,
    'finalized',
    'solana subscription must use finalized commitment, not confirmed (can still be rolled back)',
  );
}

export async function test_solana_listener_backfills_missed_events_after_reconnect(): Promise<void> {
  const filePath = tempStorePath('solana-sig');
  try {
    const listener = new SolanaChainListener({
      wsUrl: 'ws://localhost',
      programId: 'program',
      chainId: 101,
      httpUrl: 'http://localhost',
      signatureStorePath: filePath,
    });
    (listener as any).lastSignature = 'sig-before-restart';

    const rpcCalls: string[] = [];
    let signatureParams: unknown[] = [];
    (listener as any).rpcCall = async (method: string, params: unknown[]) => {
      rpcCalls.push(method);
      if (method === 'getSignaturesForAddress') {
        signatureParams = params;
        return [{ signature: '1'.repeat(64), err: null }];
      }
      if (method === 'getTransaction') {
        return {
          meta: {
            logMessages: [
              'Program program invoke [1]',
              'Program log: bridge_fund:GDEST:CASSET:100',
              'Program program success',
            ],
          },
        };
      }
      return null;
    };

    const events: BridgeEvent[] = [];
    (listener as any).onEvent = (e: BridgeEvent) => events.push(e);

    await (listener as any).backfill();

    assertEqual(rpcCalls.join(','), 'getSignaturesForAddress,getTransaction', 'backfill should query signatures then fetch the transaction');
    assertEqual(signatureParams[0], 'program', 'backfill should query the configured program');
    const signatureOptions = signatureParams[1] as { commitment?: string; limit?: number; until?: string };
    assertEqual(signatureOptions.commitment, 'finalized', 'signature query should use finalized commitment');
    assertEqual(signatureOptions.limit, 1000, 'signature query should request a full page');
    assertEqual(signatureOptions.until, 'sig-before-restart', 'signature query should page back to the last processed signature');
    assertEqual(events.length, 1, 'backfill should replay the missed bridge_fund event');
    assertEqual((listener as any).lastSignature, '1'.repeat(64), 'lastSignature should advance to the newest replayed signature');

    // Simulate a restart: a fresh instance pointed at the same file should
    // resume backfilling from the persisted signature, not from scratch.
    const restarted = new SolanaChainListener({
      wsUrl: 'ws://localhost',
      programId: 'program',
      chainId: 101,
      httpUrl: 'http://localhost',
      signatureStorePath: filePath,
    });
    assertEqual((restarted as any).lastSignature, '1'.repeat(64), 'signature persisted before restart must be loaded on construction');
  } finally {
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }
}

export async function test_solana_listener_skips_failed_backfill_transaction(): Promise<void> {
  const filePath = tempStorePath('solana-failed-sig');
  const listener = new SolanaChainListener({
    wsUrl: 'ws://localhost',
    programId: 'program',
    chainId: 101,
    httpUrl: 'http://localhost',
    signatureStorePath: filePath,
  });
  try {
    (listener as any).lastSignature = 'sig-before-restart';
    (listener as any).rpcCall = async (method: string) => method === 'getSignaturesForAddress'
      ? [{ signature: 'sig-failed' }]
      : {
        meta: {
          err: { InstructionError: [0, 'Custom'] },
          logMessages: [
            'Program program invoke [1]',
            'Program log: bridge_fund:GDEST:CASSET:100',
            'Program program failed: custom program error',
          ],
        },
      };

    const events: BridgeEvent[] = [];
    (listener as any).onEvent = (event: BridgeEvent) => events.push(event);
    await (listener as any).backfill();

    assertEqual(events.length, 0, 'failed backfill transactions must not emit bridge_fund events');
  } finally {
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }
}

export async function test_solana_listener_skips_failed_notification(): Promise<void> {
  const filePath = tempStorePath('solana-failed-notification');
  const listener = new SolanaChainListener({
    wsUrl: 'ws://localhost',
    programId: 'program',
    chainId: 101,
    signatureStorePath: filePath,
  });
  try {
    const events: BridgeEvent[] = [];
    (listener as any).onEvent = (event: BridgeEvent) => events.push(event);

    await (listener as any).processNotification({
      params: {
        result: {
          value: {
            signature: 'sig-failed',
            err: { InstructionError: [0, 'Custom'] },
            logs: [
              'Program program invoke [1]',
              'Program log: bridge_fund:GDEST:CASSET:100',
              'Program program failed: custom program error',
            ],
          },
        },
      },
    });

    assertEqual(events.length, 0, 'failed notification logs must not emit bridge_fund events');
  } finally {
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }
}

export async function test_pending_solana_submission_does_not_advance_signature_cursor(): Promise<void> {
  const filePath = tempStorePath('solana-pending');
  const signature = '1'.repeat(64);
  const listener = new SolanaChainListener({
    wsUrl: 'ws://localhost',
    programId: 'program',
    chainId: 101,
    signatureStorePath: filePath,
  });

  let signalStarted!: () => void;
  const submissionStarted = new Promise<void>((resolve) => { signalStarted = resolve; });
  let releaseSubmission!: () => void;
  const submissionGate = new Promise<void>((resolve) => { releaseSubmission = resolve; });
  (listener as any).onEvent = async () => {
    signalStarted();
    await submissionGate;
  };

  try {
    const processing = (listener as any).processNotification({
      params: {
        result: {
          value: {
            signature,
            logs: [
              'Program program invoke [1]',
              'Program log: bridge_fund:GDEST:CASSET:100',
              'Program program success',
            ],
          },
        },
      },
    }) as Promise<void>;
    await submissionStarted;
    assertEqual((listener as any).lastSignature, null, 'Solana signature cursor must not advance while submission is pending');
    assertEqual(new SolanaSignatureStore(filePath).load(), null, 'pending Solana signature must not be persisted');
    releaseSubmission();
    await processing;
    assertEqual(new SolanaSignatureStore(filePath).load(), signature, 'Solana signature should persist after event handling completes');
  } finally {
    releaseSubmission();
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }
}

export async function test_solana_listener_skips_backfill_without_persisted_signature(): Promise<void> {
  const listener = new SolanaChainListener({
    wsUrl: 'ws://localhost',
    programId: 'program',
    chainId: 101,
    httpUrl: 'http://localhost',
    signatureStorePath: tempStorePath('solana-sig-fresh'),
  });
  let called = false;
  (listener as any).rpcCall = async () => { called = true; return []; };

  await (listener as any).backfill();

  assert(!called, 'a fresh listener with no persisted signature has nothing to backfill from and should not call the RPC');
}

export async function test_solana_listener_skips_failed_transactions_during_backfill(): Promise<void> {
  const filePath = tempStorePath('solana-sig-failed');
  try {
    const listener = new SolanaChainListener({
      wsUrl: 'ws://localhost',
      programId: 'program',
      chainId: 101,
      httpUrl: 'http://localhost',
      signatureStorePath: filePath,
    });
    (listener as any).lastSignature = 'sig-before-restart';
    const fetchedTransactions: string[] = [];
    (listener as any).rpcCall = async (method: string, params: unknown[]) => {
      if (method === 'getSignaturesForAddress') {
        return [
          { signature: 'sig-new', err: null },
          { signature: 'sig-failed', err: { InstructionError: [0, 'failed'] } },
        ];
      }
      if (method === 'getTransaction') {
        fetchedTransactions.push(params[0] as string);
        return { meta: { logMessages: [] } };
      }
      return null;
    };

    await (listener as any).backfill();
    assertEqual(
      fetchedTransactions.join(','),
      'sig-new',
      'failed finalized transactions must not be fetched or replayed',
    );
    assertEqual((listener as any).lastSignature, 'sig-new', 'backfill should persist its newest processed signature');
  } finally {
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }
}

export async function test_solana_listener_skips_backfill_without_http_url(): Promise<void> {
  const filePath = tempStorePath('solana-sig-no-http');
  const listener = new SolanaChainListener({
    wsUrl: 'ws://localhost',
    programId: 'program',
    chainId: 101,
    signatureStorePath: filePath,
  });
  (listener as any).lastSignature = 'sig-before-restart';
  let called = false;
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown) => { warnings.push(String(message)); };
  (listener as any).rpcCall = async () => { called = true; return []; };

  try {
    await (listener as any).backfill();
    assert(!called, 'backfill without an HTTP URL must not call RPC');
    assert(
      warnings.some((message) => message.includes('backfill skipped')),
      'backfill without an HTTP URL should log a warning',
    );
  } finally {
    console.warn = originalWarn;
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Issue #670: regression tests — submission state survives a process restart
// ---------------------------------------------------------------------------

function tempStorePath(name: string): string {
  return path.join(require('os').tmpdir(), `relayer-self-test-${name}-${process.pid}-${Date.now()}.json`);
}

export function test_nonce_store_persists_across_restart(): void {
  const filePath = tempStorePath('nonces');
  try {
    const before = new NonceStore(filePath);
    assertEqual(before.has(1, 'abcd'), false, 'fresh store should not have the nonce yet');
    before.mark(1, 'abcd');

    // Simulate a restart: construct a brand-new instance pointed at the same file.
    const after = new NonceStore(filePath);
    assert(after.has(1, 'abcd'), 'nonce marked before restart must still be present after restart');
  } finally {
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }
}

export function test_service_persistent_state_survives_reconstruction(): void {
  const stateDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'relayer-service-state-'));
  const config: RelayerServiceConfig = {
    contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4',
    rpcUrl: 'http://localhost:8000',
    networkPassphrase: 'Test SDF Network ; September 2015',
    submitterSecretKey: Keypair.random().secret(),
    threshold: 1,
    nodes: [],
    listeners: [],
    dlqRetryIntervalMs: 0,
    nonceStorePath: path.join(stateDir, 'nonces.json'),
    deadLetterQueuePath: path.join(stateDir, 'dead-letter-queue.json'),
  };
  const event = makeTestEvent();
  try {
    const before = new RelayerService(config);
    (before as any).nonces.mark(event.chainId, event.txHash);
    before.dlq.enqueue(event, 0, 1, 'persistence test');

    const after = new RelayerService(config);
    assert(
      (after as any).nonces.has(event.chainId, event.txHash),
      'nonce marked before service reconstruction must remain present',
    );
    assertEqual(after.dlq.size(), 1, 'dead-letter entry must survive service reconstruction');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

export function test_dead_letter_queue_persists_across_restart(): void {
  const filePath = tempStorePath('dlq');
  try {
    const before = new DeadLetterQueue(filePath);
    before.enqueue(makeTestEvent(), 1, 2, 'threshold not met');
    assertEqual(before.size(), 1, 'entry should be enqueued');

    // Simulate a restart: construct a brand-new instance pointed at the same file.
    const after = new DeadLetterQueue(filePath);
    assertEqual(after.size(), 1, 'dead-letter entry must survive a restart');
    assertEqual(after.all()[0].event.txHash, makeTestEvent().txHash, 'restored entry must match the original event');
    assertEqual(after.all()[0].reason, 'threshold not met', 'dead-letter reason must survive a restart');
  } finally {
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }
}

export async function runRelayerSelfTests(): Promise<void> {
  await test_duplicate_event_ignored_via_nonce_store();
  await test_concurrent_duplicate_events_submit_only_once();
  await test_nonce_marked_only_after_successful_submission();
  await test_below_threshold_short_circuits_before_sdk_call();
  await test_duplicate_pubkey_nodes_do_not_inflate_sig_count();
  await test_mixed_duplicate_and_unique_pubkeys_meet_threshold();
  await test_below_threshold_event_is_enqueued_to_dlq();
  await test_failed_submission_is_enqueued_to_dlq();
  await test_successful_retry_removes_dlq_entry();
  await test_pending_submission_confirmed_failed_does_not_mark_nonce();
  await test_pending_submission_confirmed_success_marks_nonce();
  await test_concurrent_distinct_events_are_submitted_one_at_a_time();
  await test_replayed_nonce_numeric_code_marks_nonce_processed();
  await test_invalid_amount_numeric_code_is_terminal();
  await test_unknown_contract_error_stays_transient();
  test_extract_contract_error_code_matches_real_format();
  await test_signer_url_node_signs_via_remote_call_not_local_key();
  await test_mixed_signer_url_and_private_key_nodes_meet_threshold();
  test_service_persistent_state_survives_reconstruction();
  await test_failed_signer_does_not_block_threshold_met();
  await test_invalid_remote_signature_is_dropped_when_threshold_is_met();
  test_eth_listener_decodes_realistic_abi_log_fixture();
  test_eth_listener_derives_txhash_from_log_not_event_data();
  test_eth_listener_rejects_log_missing_transaction_hash();
  await test_eth_listener_throws_on_rpc_error();
  await test_eth_listener_bounds_block_range();
  await test_eth_listener_advances_only_through_queried_chunk();
  test_eth_listener_rejects_malformed_truncated_log_payload();
  await test_eth_listener_resolves_latest_to_concrete_block_on_first_poll();
  await test_eth_listener_advances_from_block_even_with_no_logs();
  await test_eth_listener_withholds_logs_within_confirmation_depth();
  await test_eth_listener_skips_removed_reorged_logs();
  await test_pending_submission_does_not_advance_persisted_eth_cursor();
  test_solana_listener_rejects_bad_log_lines();
  test_solana_replay_key_uses_notification_signature_and_line_index();
  test_solana_listener_subscribes_with_finalized_commitment();
  await test_solana_listener_skips_failed_notification();
  await test_solana_listener_backfills_missed_events_after_reconnect();
  await test_solana_listener_skips_failed_backfill_transaction();
  await test_pending_solana_submission_does_not_advance_signature_cursor();
  await test_solana_listener_skips_backfill_without_persisted_signature();
  await test_solana_listener_skips_failed_transactions_during_backfill();
  await test_solana_listener_skips_backfill_without_http_url();
  test_payload_hash_matches_onchain_algorithm();
  test_amount_encoding_handles_large_decimals();
  test_signature_passes_ed25519_verify();
  test_signature_from_known_seed_is_deterministic();
  // Issue #657: BlockStore persistence
  test_block_store_save_and_load();
  test_nonce_store_persists_across_restart();
  test_dead_letter_queue_persists_across_restart();
  // Issue 3 & 4: env var and threshold validation
  test_missing_contract_id_throws();
  test_missing_rpc_url_throws();
  test_nan_threshold_is_rejected();
  test_zero_threshold_is_rejected();
  test_invalid_eth_confirmations_are_rejected();
  test_invalid_health_port_is_rejected();
  test_valid_env_parses_correctly();
  test_solana_env_includes_http_backfill_configuration();
  test_valid_env_accepts_signer_urls_only();
  // Issue #1177: signer settings and state-dir resolution validated at startup.
  test_missing_signer_pubkeys_throws();
  test_signer_pubkey_count_mismatch_throws();
  test_invalid_signer_pubkey_hex_throws();
  test_malformed_private_key_seed_throws();
  test_threshold_above_signer_node_count_throws();
  test_state_files_default_into_state_dir();
  // Issue #672: chain ids must come from env, not be hard-coded to 1/101.
  test_missing_chain_id_throws();
  test_non_numeric_chain_id_throws();
  test_valid_chain_id_parses_correctly();
  console.log('[relayer] self-tests passed');
}

// ---------------------------------------------------------------------------
// Example entry point (ts-node relayer/index.ts)
// ---------------------------------------------------------------------------

if (require.main === module) {
  if (process.argv.includes('--self-test')) {
    runRelayerSelfTests().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  } else {
    let env: ValidatedEnv;
    try {
      env = validateEnv(process.env);
    } catch (err) {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    }

    fs.mkdirSync(env.stateDir, { recursive: true });
    const service = new RelayerService({
      contractId: env.contractId,
      rpcUrl: env.rpcUrl,
      networkPassphrase: env.networkPassphrase,
      submitterSecretKey: env.submitterSecretKey,
      threshold: env.threshold,
      // Prefer independent per-operator signer services (RELAYER_SIGNER_URLS,
      // each pinned to its operator's key via RELAYER_SIGNER_PUBKEYS) over
      // in-process keys (RELAYER_PRIVATE_KEYS, legacy/dev only — see
      // adr/ADR-007-signer-key-isolation.md).
      nodes: env.relayerSignerUrls.length > 0
        ? env.relayerSignerUrls.map((signerUrl, index) => ({
          signerUrl,
          expectedPubkey: env.relayerSignerPubkeys[index] ?? '',
        }))
        : env.relayerPrivateKeys.map((privateKey) => ({ privateKey })),
      nonceStorePath: env.nonceStorePath,
      deadLetterQueuePath: env.deadLetterQueuePath,
      dlqMaxAttempts: env.dlqMaxAttempts,
      dlqMaxBackoffMs: env.dlqMaxBackoffMs,
      listeners: [
        ...(env.eth ? [new EthChainListener({
          rpcUrl: env.eth.rpcUrl,
          bridgeContractAddress: env.eth.bridgeContractAddress,
          eventTopic: env.eth.eventTopic,
          chainId: env.eth.chainId,
          confirmations: env.eth.confirmations,
          blockStorePath: path.join(env.stateDir, `eth-block-${env.eth.chainId}.json`),
        })] : []),
        ...(env.solana ? [new SolanaChainListener({
          wsUrl: env.solana.wsUrl,
          programId: env.solana.programId,
          chainId: env.solana.chainId,
          httpUrl: env.solana.httpUrl,
          signatureStorePath: path.join(
            env.stateDir,
            `solana-signature-${env.solana.chainId}.json`,
          ),
        })] : []),
      ],
    });

    const healthServer = startHealthServer(
      service,
      env.healthPort,
      process.env.ADMIN_AUTH_TOKEN,
    );

    service.start();

    const shutdown = () => {
      service.stop();
      healthServer.close(() => process.exit(0));
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }
}
