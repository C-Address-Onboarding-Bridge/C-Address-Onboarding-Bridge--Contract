/**
 * Issue #57: SDK Event Subscription Support
 *
 * Provides a polling-based event subscriber for the OnboardingBridge contract.
 *
 * Usage:
 * ```ts
 * const sub = new EventSubscriber({ contractId, rpcUrl, networkPassphrase });
 *
 * // Typed specific event
 * const unsub = sub.on('CAddressFunded', (event) => { ... });
 *
 * // Wildcard — receive every event
 * const unsubAll = sub.on('*', (event) => { ... });
 *
 * // Stop listening
 * unsub();
 *
 * // Tear down the whole subscriber (stops polling)
 * sub.destroy();
 * ```
 */

import { rpc, scValToNative } from '@stellar/stellar-sdk';
import { AbortError } from './abort';

// ---------------------------------------------------------------------------
// Event payload types
// ---------------------------------------------------------------------------

/** Emitted when a C-address is successfully funded. */
export interface CAddressFundedEvent {
  /** Contract event name */
  name: 'CAddressFunded';
  /** Token contract address */
  asset: string;
  /** Source account that provided the tokens */
  source: string;
  /** Target C-address that received the tokens */
  target: string;
  /** Gross amount transferred */
  amount: string;
  /** Fee deducted from the gross amount */
  fee: string;
  /** Ledger sequence number when the event was emitted */
  ledger: number;
  /** Paging token for cursor-based polling */
  pagingToken: string;
}

/** Emitted when accumulated fees are withdrawn by the fee collector. */
export interface FeesWithdrawnEvent {
  name: 'FeesWithdrawn';
  /** Fee collector address that received the fees */
  feeCollector: string;
  /** Amount withdrawn */
  amount: string;
  /** Token contract address */
  asset: string;
  ledger: number;
  pagingToken: string;
}

/** Emitted when a new admin is proposed (two-step transfer). */
export interface AdminProposedEvent {
  name: 'AdminProposed';
  /** Current admin that initiated the proposal */
  from: string;
  /** Proposed new admin */
  to: string;
  ledger: number;
  pagingToken: string;
}

/** Emitted when the pending admin accepts the role (two-step transfer). */
export interface AdminTransferredEvent {
  name: 'AdminTransferred';
  /** Previous admin */
  from: string;
  /** New admin that accepted the role */
  to: string;
  ledger: number;
  pagingToken: string;
}

/** Emitted when a new fee collector is proposed (two-step transfer). */
export interface FeeCollectorTransferProposedEvent {
  name: 'FeeCollectorTransferProposed';
  /** Current admin that initiated the proposal */
  admin: string;
  /** Proposed new fee collector */
  newCollector: string;
  ledger: number;
  pagingToken: string;
}

/** Emitted when the pending fee collector accepts the role (two-step transfer). */
export interface FeeCollectorTransferredEvent {
  name: 'FeeCollectorTransferred';
  /** Previous fee collector */
  from: string;
  /** New fee collector that accepted the role */
  to: string;
  ledger: number;
  pagingToken: string;
}

/** Emitted when a meta-transaction fund is executed (issue #35). */
export interface MetaFundExecutedEvent {
  name: 'MetaFundExecuted';
  asset: string;
  source: string;
  target: string;
  amount: string;
  fee: string;
  nonce: string;
  ledger: number;
  pagingToken: string;
}

/** Catch-all: any contract event that is not explicitly typed. */
export interface GenericBridgeEvent {
  name: string;
  /** Raw event topics decoded to native JS values */
  topics: unknown[];
  /** Raw event value decoded to native JS value */
  value: unknown;
  ledger: number;
  pagingToken: string;
}

/** Union of all typed event payloads. */
export type BridgeEventPayload =
  | CAddressFundedEvent
  | FeesWithdrawnEvent
  | AdminProposedEvent
  | AdminTransferredEvent
  | FeeCollectorTransferProposedEvent
  | FeeCollectorTransferredEvent
  | MetaFundExecutedEvent
  | GenericBridgeEvent;

// ---------------------------------------------------------------------------
// Event name map
// ---------------------------------------------------------------------------

/** Map from event name string to its typed payload type. */
export interface BridgeEventMap {
  CAddressFunded: CAddressFundedEvent;
  FeesWithdrawn: FeesWithdrawnEvent;
  AdminProposed: AdminProposedEvent;
  AdminTransferred: AdminTransferredEvent;
  FeeCollectorTransferProposed: FeeCollectorTransferProposedEvent;
  FeeCollectorTransferred: FeeCollectorTransferredEvent;
  MetaFundExecuted: MetaFundExecutedEvent;
  /**
   * Emitted when the polling loop encounters an RPC error.
   * Subscribe via `sub.on('error', (err) => { ... })` to detect
   * persistently-down endpoints.
   */
  'error': Error;
  /** Wildcard — receives every event regardless of name */
  '*': BridgeEventPayload;
}

/** Names accepted by {@link EventSubscriber.on}: each contract event, `'error'`, and `'*'` for all events. */
export type BridgeEventName = keyof BridgeEventMap;

/** Callback signature for a specific event. */
export type BridgeEventCallback<K extends BridgeEventName> = (
  event: BridgeEventMap[K],
) => void;

/** Cleanup function returned by `on()`. Call it to unsubscribe. */
export type Unsubscribe = () => void;

// ---------------------------------------------------------------------------
// Subscriber configuration
// ---------------------------------------------------------------------------

/** Options for {@link EventSubscriber}. */
export interface EventSubscriberConfig {
  /** The deployed OnboardingBridge contract ID (C-address). */
  contractId: string;
  /** Soroban RPC URL. */
  rpcUrl: string;
  /** Network passphrase — used only for RPC Server construction. */
  networkPassphrase?: string;
  /**
   * Polling interval in milliseconds.
   * @default 5000
   */
  pollingIntervalMs?: number;
  /**
   * Starting ledger. Pass `'now'` (default) to only see new events, or a
   * specific ledger number to replay from that point.
   * @default 'now'
   */
  startLedger?: number | 'now';
  /**
   * Maximum events to fetch per poll.
   * @default 100
   */
  limit?: number;
  /**
   * Allow plain HTTP RPC connections.
   *
   * Set to `true` for local development or Docker Compose environments that
   * expose the Soroban RPC over plain HTTP. Never set in production.
   *
   * @example
   * ```ts
   * const sub = new EventSubscriber({
   *   rpcUrl: 'http://localhost:8000/soroban/rpc',
   *   allowHttp: true,
   *   // ...
   * });
   * ```
   */
  allowHttp?: boolean;
}

// ---------------------------------------------------------------------------
// EventSubscriber
// ---------------------------------------------------------------------------

/**
 * Polls the Soroban RPC for contract events and dispatches them to registered
 * handlers.
 *
 * Polling uses a self-scheduling `setTimeout` loop: the next poll is only
 * scheduled after the previous `getEvents` call settles. This guarantees that
 * a slow RPC cannot cause overlapping fetches with the same cursor (which
 * would dispatch duplicate events and race on `this.cursor`). Call `destroy()`
 * to stop the loop and release all listeners.
 *
 * @example
 * ```ts
 * const sub = new EventSubscriber({
 *   contractId: 'C...',
 *   rpcUrl: 'https://soroban-testnet.stellar.org',
 *   pollingIntervalMs: 3000,
 * });
 *
 * const unsub = sub.on('CAddressFunded', (evt) => {
 *   console.log('Funded', evt.target, 'amount', evt.amount);
 * });
 *
 * // Later…
 * unsub();      // stop this specific listener
 * sub.destroy(); // stop polling entirely
 * ```
 */
export class EventSubscriber {
  private readonly contractId: string;
  private readonly server: rpc.Server;
  private readonly pollingIntervalMs: number;
  private readonly limit: number;

  /** Current cursor (paging token or ledger number). */
  private cursor: string | number;

  /** Registry of active listeners keyed by event name (including '*'). */
  private listeners: Map<string, Set<BridgeEventCallback<any>>>;

  /** NodeJS/browser timeout handle for the self-scheduling poll loop. */
  private intervalHandle: ReturnType<typeof setInterval> | null = null;

  /** Whether a fetch is currently in flight (guards against overlap). */
  private polling = false;

  /**
   * Bumped by `stopPolling()`. A scheduled tick captures the generation it
   * was armed under; when it settles, it only re-arms the next tick if the
   * generation still matches, so a tick that was in flight when
   * `stopPolling()` ran can never arm a competing timer afterwards (#1144).
   */
  private pollGeneration = 0;

  /** Whether destroy() has been called. */
  private destroyed = false;

  constructor(config: EventSubscriberConfig) {
    this.contractId = config.contractId;
    this.server = new rpc.Server(config.rpcUrl, { allowHttp: config.allowHttp });
    this.pollingIntervalMs = config.pollingIntervalMs ?? 5_000;
    this.limit = config.limit ?? 100;
    this.cursor = config.startLedger ?? 'now';
    this.listeners = new Map();
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Register a listener for a specific event name or `'*'` for all events.
   *
   * Starts the polling loop on the first call.
   *
   * @returns An unsubscribe function — call it to remove this listener.
   */
  on<K extends BridgeEventName>(
    eventName: K,
    callback: BridgeEventCallback<K>,
  ): Unsubscribe {
    if (this.destroyed) {
      throw new Error('EventSubscriber has been destroyed');
    }

    if (!this.listeners.has(eventName)) {
      this.listeners.set(eventName, new Set());
    }
    this.listeners.get(eventName)!.add(callback as BridgeEventCallback<any>);

    // Auto-start polling when the first listener is registered
    if (this.intervalHandle === null && !this.polling) {
      this.startPolling();
    }

    return () => {
      const set = this.listeners.get(eventName);
      if (set) {
        set.delete(callback as BridgeEventCallback<any>);
        if (set.size === 0) {
          this.listeners.delete(eventName);
        }
      }
      // Stop polling when no listeners remain (preserve 'error' listeners
      // so the error callback keeps working even with no other subscribers).
      if (this.listenerCount() === 0) {
        this.stopPolling();
      }
    };
  }

  /**
   * Remove all listeners for a specific event name.
   */
  off(eventName: BridgeEventName): void {
    this.listeners.delete(eventName);
    if (this.listenerCount() === 0) {
      this.stopPolling();
    }
  }

  /**
   * Total number of registered callbacks across all event names.
   */
  listenerCount(): number {
    let total = 0;
    for (const set of this.listeners.values()) {
      total += set.size;
    }
    return total;
  }

  /**
   * Tear down the subscriber: stop the polling loop and remove all listeners.
   * After calling `destroy()` this instance cannot be reused.
   */
  destroy(): void {
    this.stopPolling();
    this.listeners.clear();
    this.destroyed = true;
  }

  /**
   * Manually trigger a single poll. Useful in tests or for on-demand refresh.
   *
   * If the underlying RPC call rejects, the error is dispatched to registered
   * 'error' listeners before the exception propagates to the caller.
   */
  async poll(): Promise<void> {
    if (this.polling) {
      // A fetch is already in flight (a scheduled tick, or another manual
      // poll() call) - skip rather than racing it, which would read the
      // same cursor twice and dispatch every event in the page to
      // listeners twice (#1144). The in-flight fetch covers this request.
      return;
    }
    this.polling = true;
    try {
      await this.fetchAndDispatch();
    } catch (err) {
      this.dispatchError(err instanceof Error ? err : new Error(String(err)));
      throw err;
    } finally {
      this.polling = false;
    }
  }

  // -------------------------------------------------------------------------
  // Polling internals
  // -------------------------------------------------------------------------

  private startPolling(): void {
    if (this.intervalHandle !== null) return;
    this.armNextTick();
  }

  /** Arm the next tick under the current generation. */
  private armNextTick(): void {
    const generation = this.pollGeneration;
    this.intervalHandle = setTimeout(() => this.runPollTick(generation), this.pollingIntervalMs);
  }

  private stopPolling(): void {
    // Invalidate any tick currently in flight: its `finally` block checks
    // this generation before re-arming, so it can no longer win a race
    // against a fresh startPolling() call made right after this one (#1144).
    this.pollGeneration++;
    if (this.intervalHandle !== null) {
      clearTimeout(this.intervalHandle);
      this.intervalHandle = null;
    }
    this.polling = false;
  }

  /**
   * Self-scheduling poll tick: runs one fetch, then arms the next tick only
   * after this one settles. Combined with the `polling` in-flight guard,
   * this ensures a slow RPC call can never overlap with the next poll, even
   * if `poll()` is also called manually while a scheduled tick is running.
   *
   * `generation` is captured when this tick was scheduled; it's checked
   * both on entry and before re-arming so a tick that outlives a
   * `stopPolling()` call (and possibly a subsequent `startPolling()`) can
   * neither run a stale fetch nor arm a competing timer (#1144).
   */
  private runPollTick(generation: number): void {
    if (generation !== this.pollGeneration) {
      // stopPolling() ran since this tick was scheduled - stale, drop it.
      return;
    }

    if (this.polling) {
      // A fetch is already in flight (e.g. a manual poll() call raced this
      // tick). Skip this tick rather than overlapping it - it would read
      // the same cursor and double-dispatch every event in the page - and
      // just re-arm for next time.
      this.armNextTick();
      return;
    }

    this.polling = true;
    this.fetchAndDispatch()
      .catch((err) => {
        // Emit to error listeners so consumers can detect persistently-down
        // RPC endpoints and react (e.g. circuit break, alert, reconnect).
        this.dispatchError(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        this.polling = false;
        // Only re-arm if destroy()/stopPolling() wasn't called while we
        // awaited (checked via the generation, not just intervalHandle -
        // see the doc comment above).
        if (!this.destroyed && generation === this.pollGeneration) {
          this.armNextTick();
        }
      });
  }

  private async fetchAndDispatch(): Promise<void> {
    const params: rpc.Server.GetEventsRequest = {
      filters: [
        {
          type: 'contract',
          contractIds: [this.contractId],
          // No topic filter: a single-segment wildcard (`[['*']]`) only
          // matches events with exactly one topic. Soroban RPC requires an
          // exact topic-count match unless the filter ends with `**`, so a
          // single `'*'` segment silently drops every multi-topic bridge
          // event (e.g. CAddressFunded has 4 topics, AdminProposed has 3).
          // Filtering by contractIds alone is sufficient here.
        },
      ],
      limit: this.limit,
    };

    // Attach cursor: either startLedger (number) or pagingToken (string).
    //
    // Soroban RPC's getEvents requires startLedger when no cursor is given
    // and rejects the request otherwise — it does NOT default to "current
    // ledger" when both are omitted. So on the very first poll while cursor
    // is still the 'now' sentinel, resolve the current ledger via
    // getLatestLedger() and use its sequence as startLedger.
    if (typeof this.cursor === 'number') {
      params.startLedger = this.cursor;
    } else if (typeof this.cursor === 'string' && this.cursor !== 'now') {
      params.cursor = this.cursor;
    } else {
      const latest = await this.server.getLatestLedger();
      params.startLedger = latest.sequence;
    }

    const response = await this.server.getEvents(params);

    for (const raw of response.events) {
      const payload = this.parseEvent(raw);
      if (payload) {
        this.dispatch(payload);
      }
      // Advance cursor to the last received paging token
      if (raw.pagingToken) {
        this.cursor = raw.pagingToken as string;
      }
    }

    // #1145 - advance the cursor from the response's own ledger/cursor
    // metadata even when this page returned zero events. Without this, an
    // empty page under the default `startLedger: 'now'` config leaves
    // `this.cursor` on the `'now'` sentinel, so the *next* poll re-resolves
    // a fresh (newer) tip via getLatestLedger() instead of continuing from
    // where this page actually scanned to - silently skipping any event
    // that closed in the gap between the two getLatestLedger() calls.
    if (response.events.length === 0) {
      // Some RPC versions return a continuation cursor even on an empty
      // page; prefer it when present since it's exact. This field isn't
      // part of the stable, documented `GetEventsResponse` type as of this
      // writing (could not be verified against the installed SDK version
      // in this environment), so it's read defensively rather than typed.
      const cursorFromResponse = (response as unknown as { cursor?: unknown }).cursor;
      if (typeof cursorFromResponse === 'string' && cursorFromResponse.length > 0) {
        this.cursor = cursorFromResponse;
      } else if (typeof response.latestLedger === 'number' && response.latestLedger > 0) {
        // response.latestLedger is the ledger this empty page was scanned
        // up to (confirmed by this SDK's own typed response); resuming
        // from one past it means the next poll continues exactly where
        // this one left off instead of jumping to a newer 'now'.
        this.cursor = response.latestLedger + 1;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Event parsing
  // -------------------------------------------------------------------------

  private parseEvent(raw: rpc.Api.EventResponse): BridgeEventPayload | null {
    try {
      const topics = raw.topic.map((t) => scValToNative(t));
      const value = scValToNative(raw.value);
      const ledger = raw.ledger;
      const pagingToken = raw.pagingToken;

      const name = typeof topics[0] === 'string' ? topics[0] : String(topics[0]);

      switch (name) {
        case 'CAddressFunded': {
          // topics: [name, asset, source, target]  value: [amount, fee]
          const [amount, fee] = Array.isArray(value)
            ? value.map(String)
            : [String(value), '0'];
          return {
            name: 'CAddressFunded',
            asset: String(topics[1] ?? ''),
            source: String(topics[2] ?? ''),
            target: String(topics[3] ?? ''),
            amount,
            fee,
            ledger,
            pagingToken,
          } satisfies CAddressFundedEvent;
        }

        case 'FeesWithdrawn': {
          // topics: [name, feeCollector]  value: [amount, asset]
          const [amount, asset] = Array.isArray(value)
            ? value.map(String)
            : [String(value), ''];
          return {
            name: 'FeesWithdrawn',
            feeCollector: String(topics[1] ?? ''),
            amount,
            asset,
            ledger,
            pagingToken,
          } satisfies FeesWithdrawnEvent;
        }

        case 'AdminProposed': {
          // topics: [name, admin, new_admin]  value: ()
          return {
            name: 'AdminProposed',
            from: String(topics[1] ?? ''),
            to: String(topics[2] ?? ''),
            ledger,
            pagingToken,
          } satisfies AdminProposedEvent;
        }

        case 'AdminTransferred': {
          // topics: [name, old_admin, pending]  value: ()
          return {
            name: 'AdminTransferred',
            from: String(topics[1] ?? ''),
            to: String(topics[2] ?? ''),
            ledger,
            pagingToken,
          } satisfies AdminTransferredEvent;
        }

        case 'FeeCollectorTransferProposed': {
          // topics: [name, admin, new_collector]  value: ()
          return {
            name: 'FeeCollectorTransferProposed',
            admin: String(topics[1] ?? ''),
            newCollector: String(topics[2] ?? ''),
            ledger,
            pagingToken,
          } satisfies FeeCollectorTransferProposedEvent;
        }

        case 'FeeCollectorTransferred': {
          // topics: [name, old_collector, pending]  value: ()
          return {
            name: 'FeeCollectorTransferred',
            from: String(topics[1] ?? ''),
            to: String(topics[2] ?? ''),
            ledger,
            pagingToken,
          } satisfies FeeCollectorTransferredEvent;
        }

        case 'MetaFundExecuted': {
          // topics: [name, asset, source, target]  value: [amount, fee, nonce]
          const [amount, fee, nonce] = Array.isArray(value)
            ? value.map(String)
            : [String(value), '0', '0'];
          return {
            name: 'MetaFundExecuted',
            asset: String(topics[1] ?? ''),
            source: String(topics[2] ?? ''),
            target: String(topics[3] ?? ''),
            amount,
            fee,
            nonce,
            ledger,
            pagingToken,
          } satisfies MetaFundExecutedEvent;
        }

        default: {
          return {
            name,
            topics,
            value,
            ledger,
            pagingToken,
          } satisfies GenericBridgeEvent;
        }
      }
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Dispatch
  // -------------------------------------------------------------------------

  private dispatch(payload: BridgeEventPayload): void {
    // Fire specific listeners
    const specific = this.listeners.get(payload.name);
    if (specific) {
      for (const cb of specific) {
        try { cb(payload); } catch { /* isolate handler errors */ }
      }
    }

    // Fire wildcard listeners
    const wildcard = this.listeners.get('*');
    if (wildcard) {
      for (const cb of wildcard) {
        try { cb(payload); } catch { /* isolate handler errors */ }
      }
    }
  }

  /**
   * Dispatch an error to any registered 'error' listeners.
   *
   * This is called on poll failures so consumers can detect persistently-down
   * RPC endpoints.  Handler errors are isolated so one bad listener doesn't
   * break others.
   */
  private dispatchError(err: Error): void {
    const errorListeners = this.listeners.get('error');
    if (errorListeners) {
      for (const cb of errorListeners) {
        try { cb(err); } catch { /* isolate handler errors */ }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Paginated event queries (#1298)
// ---------------------------------------------------------------------------

/** Filter for {@link eventsIterator}: which contract events to page through. */
export interface EventsIteratorFilter {
  /** Contract IDs to include. Defaults to the iterator's `contractId`. */
  contractIds?: string[];
  /** Optional topic filter, passed through to `getEvents` verbatim. */
  topics?: string[][];
  /** Ledger to start scanning from when no `cursor` is given. */
  startLedger?: number;
  /** Paging token to resume from. Takes precedence over `startLedger`. */
  cursor?: string;
  /** Maximum events per page. @default 100 */
  limit?: number;
  /** Stop after this many events have been yielded. */
  maxEvents?: number;
  /** Abort the iteration; rejects with an {@link AbortError}. */
  signal?: AbortSignal;
}

/** Options for {@link eventsIterator}. */
export interface EventsIteratorOptions extends EventsIteratorFilter {
  /** Contract ID used when `filter.contractIds` is omitted. */
  contractId?: string;
  /** Soroban RPC URL. */
  rpcUrl: string;
  /** Allow plain HTTP RPC connections (local development only). */
  allowHttp?: boolean;
  /** Pre-built RPC server, mainly for tests. Overrides `rpcUrl`. */
  server?: rpc.Server;
}

/**
 * Lazily page through `getEvents` results, yielding one decoded event at a
 * time.
 *
 * Pages are fetched only when the consumer asks for the next event, so a slow
 * consumer naturally applies backpressure — no page is requested while the
 * previous one still has unyielded events. Breaking out of a `for await` loop
 * stops fetching immediately.
 *
 * Cursor expiry: when the RPC rejects a request that carried a cursor (the
 * cursor has aged out of the ledger window), the iterator restarts from the
 * latest ledger and continues, so a long-running consumer does not fail.
 */
export async function* eventsIterator(
  options: EventsIteratorOptions,
): AsyncGenerator<BridgeEventPayload, void, void> {
  const server = options.server ?? new rpc.Server(options.rpcUrl, { allowHttp: options.allowHttp });
  const limit = options.limit ?? 100;
  const contractIds = options.contractIds ?? (options.contractId ? [options.contractId] : undefined);

  let cursor: string | undefined = options.cursor;
  let startLedger: number | undefined = options.startLedger;
  let yielded = 0;
  let restarted = false;

  while (true) {
    if (options.signal?.aborted) throw new AbortError(options.signal.reason);
    if (options.maxEvents !== undefined && yielded >= options.maxEvents) return;

    const params: rpc.Server.GetEventsRequest = {
      filters: [
        {
          type: 'contract',
          ...(contractIds ? { contractIds } : {}),
          ...(options.topics ? { topics: options.topics } : {}),
        },
      ],
      limit,
    };

    if (cursor) {
      params.cursor = cursor;
    } else if (startLedger !== undefined) {
      params.startLedger = startLedger;
    } else {
      const latest = await server.getLatestLedger();
      params.startLedger = latest.sequence;
    }

    let response: rpc.Api.GetEventsResponse;
    try {
      response = await server.getEvents(params);
    } catch (err) {
      // Cursor expiry: the RPC rejects a stale cursor. Restart once from the
      // current ledger tip instead of failing the whole iteration.
      if (params.cursor && !restarted) {
        restarted = true;
        cursor = undefined;
        startLedger = undefined;
        continue;
      }
      throw err;
    }

    const events = response.events ?? [];
    for (const raw of events) {
      if (options.signal?.aborted) throw new AbortError(options.signal.reason);
      const payload = parseBridgeEvent(raw);
      if (payload) {
        yielded += 1;
        yield payload;
        if (options.maxEvents !== undefined && yielded >= options.maxEvents) return;
      }
      if (raw.pagingToken) cursor = raw.pagingToken;
    }

    if (events.length === 0) {
      const cursorFromResponse = (response as unknown as { cursor?: unknown }).cursor;
      if (typeof cursorFromResponse === 'string' && cursorFromResponse.length > 0) {
        cursor = cursorFromResponse;
      } else if (typeof response.latestLedger === 'number' && response.latestLedger > 0) {
        startLedger = response.latestLedger + 1;
        cursor = undefined;
      }
      return;
    }

    if (events.length < limit) return;
  }
}

/** Decode a raw RPC event into a typed bridge payload (shared by the iterator). */
function parseBridgeEvent(raw: rpc.Api.EventResponse): BridgeEventPayload | null {
  try {
    const topics = raw.topic.map((t) => scValToNative(t));
    const value = scValToNative(raw.value);
    const ledger = raw.ledger;
    const pagingToken = raw.pagingToken;
    const name = typeof topics[0] === 'string' ? topics[0] : String(topics[0]);

    switch (name) {
      case 'CAddressFunded': {
        const [amount, fee] = Array.isArray(value) ? value.map(String) : [String(value), '0'];
        return {
          name: 'CAddressFunded',
          asset: String(topics[1] ?? ''),
          source: String(topics[2] ?? ''),
          target: String(topics[3] ?? ''),
          amount,
          fee,
          ledger,
          pagingToken,
        } satisfies CAddressFundedEvent;
      }
      case 'FeesWithdrawn': {
        const [amount] = Array.isArray(value) ? value.map(String) : [String(value)];
        return {
          name: 'FeesWithdrawn',
          feeCollector: String(topics[1] ?? ''),
          amount,
          asset: String(topics[2] ?? ''),
          ledger,
          pagingToken,
        } satisfies FeesWithdrawnEvent;
      }
      case 'AdminProposed':
        return {
          name: 'AdminProposed',
          from: String(topics[1] ?? ''),
          to: String(topics[2] ?? ''),
          ledger,
          pagingToken,
        } satisfies AdminProposedEvent;
      case 'AdminTransferred':
        return {
          name: 'AdminTransferred',
          from: String(topics[1] ?? ''),
          to: String(topics[2] ?? ''),
          ledger,
          pagingToken,
        } satisfies AdminTransferredEvent;
      case 'FeeCollectorTransferProposed':
        return {
          name: 'FeeCollectorTransferProposed',
          admin: String(topics[1] ?? ''),
          newCollector: String(topics[2] ?? ''),
          ledger,
          pagingToken,
        } satisfies FeeCollectorTransferProposedEvent;
      case 'FeeCollectorTransferred':
        return {
          name: 'FeeCollectorTransferred',
          from: String(topics[1] ?? ''),
          to: String(topics[2] ?? ''),
          ledger,
          pagingToken,
        } satisfies FeeCollectorTransferredEvent;
      case 'MetaFundExecuted': {
        const [amount, fee, nonce] = Array.isArray(value)
          ? value.map(String)
          : [String(value), '0', '0'];
        return {
          name: 'MetaFundExecuted',
          asset: String(topics[1] ?? ''),
          source: String(topics[2] ?? ''),
          target: String(topics[3] ?? ''),
          amount,
          fee,
          nonce,
          ledger,
          pagingToken,
        } satisfies MetaFundExecutedEvent;
      }
      default:
        return { name, topics, value, ledger, pagingToken } satisfies GenericBridgeEvent;
    }
  } catch {
    return null;
  }
}
