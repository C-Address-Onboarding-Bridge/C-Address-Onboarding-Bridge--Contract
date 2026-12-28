/**
 * Fee-bump helpers (#1289): let a sponsor pay a new user's fees.
 *
 * The user signs the inner transaction as usual; the sponsor wraps it in a
 * fee-bump envelope and signs only the outer envelope. The network charges the
 * sponsor, and the user needs no XLM for fees.
 */
import { FeeBumpTransaction, Keypair, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';

/** Who pays, and at most how much, for a sponsored transaction. */
export interface FeeBumpSponsor {
  /** The sponsor's keypair; it signs the outer envelope and pays the fee. */
  keypair: Keypair;
  /**
   * Most the sponsor will pay for the whole transaction, in stroops. Defaults
   * to the least the network accepts: the inner transaction's fee rate times
   * (operations + 1).
   */
  maxFee?: string | number | bigint;
}

/** Thrown when a fee bump cannot be built. */
export class FeeBumpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeeBumpError';
    Object.setPrototypeOf(this, FeeBumpError.prototype);
  }
}

/** Minimum per-operation fee on Stellar, in stroops. */
const MIN_BASE_FEE = 100n;

/**
 * The least total fee a fee bump of `innerTx` may carry, in stroops: the inner
 * fee rate (at least 100 stroops) times (operations + 1). For Soroban
 * transactions the inner fee already includes the resource fee.
 */
export function minFeeBumpFee(innerTx: Transaction): bigint {
  const ops = BigInt(innerTx.operations.length);
  const rate = ceilDiv(BigInt(innerTx.fee), ops);
  return (rate > MIN_BASE_FEE ? rate : MIN_BASE_FEE) * (ops + 1n);
}

/**
 * Wrap a signed transaction in a fee-bump envelope paid and signed by `sponsor`.
 *
 * @param innerTx - The user's transaction, already prepared and signed.
 * @param sponsor - The fee payer's keypair (or a {@link FeeBumpSponsor}).
 * @param maxFee  - Most the sponsor pays in total, in stroops. Defaults to
 *                  {@link minFeeBumpFee}. Must be at least that.
 * @returns The fee-bump transaction, signed by the sponsor, ready for `sendTransaction`.
 *
 * @throws {FeeBumpError} If `innerTx` is unsigned or already a fee bump, or `maxFee` is too low.
 *
 * @example
 * ```ts
 * const prepared = await server.prepareTransaction(tx);
 * prepared.sign(userKeypair);
 * const bumped = buildFeeBump(prepared, sponsorKeypair, 1_000_000);
 * await server.sendTransaction(bumped);
 * ```
 */
export function buildFeeBump(
  innerTx: Transaction,
  sponsor: Keypair | FeeBumpSponsor,
  maxFee?: string | number | bigint,
): FeeBumpTransaction {
  const { keypair, maxFee: sponsorMax } = sponsor instanceof Keypair ? { keypair: sponsor, maxFee: undefined } : sponsor;
  if (!(keypair instanceof Keypair) || !keypair.canSign()) {
    throw new FeeBumpError('the sponsor must be a Keypair with its secret key');
  }
  if ((innerTx as unknown) instanceof FeeBumpTransaction) {
    throw new FeeBumpError('the transaction is already a fee bump');
  }
  if (!(innerTx instanceof Transaction)) {
    throw new FeeBumpError('innerTx must be a Transaction');
  }
  if (innerTx.signatures.length === 0) {
    throw new FeeBumpError('sign the inner transaction before wrapping it: the sponsor signs only the outer envelope');
  }

  const ops = BigInt(innerTx.operations.length);
  const min = minFeeBumpFee(innerTx);
  const requested = maxFee ?? sponsorMax;
  let cap: bigint;
  try {
    cap = requested === undefined ? min : BigInt(requested);
  } catch {
    throw new FeeBumpError(`maxFee must be an integer number of stroops (got ${String(requested)})`);
  }
  if (cap < min) {
    throw new FeeBumpError(`maxFee ${cap} is below the minimum of ${min} stroops for this transaction`);
  }
  // Outer fee = baseFee * (ops + 1); use the largest base fee within the cap.
  const baseFee = cap / (ops + 1n);

  const bump = TransactionBuilder.buildFeeBumpTransaction(keypair, baseFee.toString(), innerTx, innerTx.networkPassphrase);
  bump.sign(keypair);
  return bump;
}

/**
 * Wrap an RPC provider so `sendTransaction` sends a plain transaction inside a
 * fee bump paid by `sponsor`. The bump is built once per call, before the
 * provider's retry logic, so a retried send resubmits the same envelope.
 * @internal
 */
export function sponsoringProvider<T extends object>(provider: T, sponsor: FeeBumpSponsor): T {
  return new Proxy(provider, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop !== 'sendTransaction' || typeof value !== 'function') {
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (tx: Transaction | FeeBumpTransaction, ...rest: unknown[]) =>
        value.call(target, tx instanceof FeeBumpTransaction ? tx : buildFeeBump(tx, sponsor), ...rest);
    },
  });
}

/** Accept a bare keypair or a {@link FeeBumpSponsor}. @internal */
export function toSponsor(sponsor: Keypair | FeeBumpSponsor): FeeBumpSponsor {
  return sponsor instanceof Keypair ? { keypair: sponsor } : sponsor;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}
