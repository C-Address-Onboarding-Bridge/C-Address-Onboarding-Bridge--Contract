/**
 * Cancellation for network and polling calls (#1287).
 *
 * Every SDK method that talks to the network can be cancelled with an
 * `AbortSignal`, either per call on the `*AndWait` helpers
 * (`{ signal }`) or for any method through {@link OnboardingBridgeSDK.withSignal}.
 * An aborted call rejects with an {@link AbortError}, and the SDK clears the
 * timers it started (poll intervals, retry backoff) so nothing is left pending.
 */

/**
 * The error an aborted SDK call rejects with. `name` is `'AbortError'`, like
 * the DOM's, so `err.name === 'AbortError'` checks work; `cause` holds the
 * signal's `reason`.
 */
export class AbortError extends Error {
  readonly cause?: unknown;

  constructor(reason?: unknown) {
    super(reasonMessage(reason));
    this.name = 'AbortError';
    this.cause = reason;
    Object.setPrototypeOf(this, AbortError.prototype);
  }
}

function reasonMessage(reason: unknown): string {
  if (reason instanceof Error && reason.name !== 'AbortError' && reason.message) {
    return `The operation was aborted: ${reason.message}`;
  }
  if (typeof reason === 'string' && reason) return `The operation was aborted: ${reason}`;
  return 'The operation was aborted';
}

/** True when `error` is an abort, from this SDK or a DOM/Node `AbortError`. */
export function isAbortError(error: unknown): boolean {
  return error instanceof AbortError || (error instanceof Error && error.name === 'AbortError');
}

/** Throw an {@link AbortError} if `signal` has fired. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AbortError(signal.reason);
}

/**
 * Wait `ms`, or reject with an {@link AbortError} as soon as `signal` fires.
 * The timer is cleared on abort and the listener removed on completion.
 */
export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(new AbortError(signal.reason));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortError(signal.reason));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Settle with `promise`, or reject with an {@link AbortError} as soon as
 * `signal` fires. The underlying work is not stopped (an HTTP request already
 * sent keeps going), but nothing waits on it.
 */
export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new AbortError(signal.reason));
  }
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new AbortError(signal.reason));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  promise.catch(() => {});
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
}

/**
 * Wrap an RPC provider so every method call rejects with an
 * {@link AbortError} once `signal` fires, including calls already in flight.
 * @internal
 */
export function abortableProvider<T extends object>(provider: T, signal: AbortSignal): T {
  return new Proxy(provider, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (signal.aborted) return Promise.reject(new AbortError(signal.reason));
        const result = value.apply(target, args);
        return result && typeof result.then === 'function' ? raceAbort(Promise.resolve(result), signal) : result;
      };
    },
  });
}

/**
 * A view of `base` with `overrides` applied, whose async methods reject with
 * an {@link AbortError} once `signal` fires. Methods run against the view, so
 * the overrides (a provider bound to the signal, a sponsor) apply to every
 * call they make internally.
 * @internal
 */
export function scopedView<T extends object>(base: T, overrides: Record<string, unknown>, signal?: AbortSignal): T {
  const view = Object.assign(Object.create(base), overrides) as T;
  if (!signal) return view;
  return new Proxy(view, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || value.constructor?.name !== 'AsyncFunction') return value;
      return (...args: unknown[]) => {
        if (signal.aborted) return Promise.reject(new AbortError(signal.reason));
        const run = (value as (...a: unknown[]) => Promise<unknown>).apply(receiver, args).then((result) => {
          // Mutating methods turn errors into { status: 'failed' }; an abort
          // must still reject.
          throwIfAborted(signal);
          return result;
        });
        return raceAbort(run, signal);
      };
    },
  });
}

/**
 * Options for the `*AndWait` helpers (#1287, #1289).
 */
export interface WaitOptions {
  /** Cancels the submission and the confirmation polling; the call rejects with an {@link AbortError}. */
  signal?: AbortSignal;
  /**
   * Pays the transaction's fee through a fee bump. The user's keypair signs the
   * inner transaction; the sponsor signs only the outer envelope.
   */
  sponsor?: import('@stellar/stellar-sdk').Keypair | import('./feeBump').FeeBumpSponsor;
}
