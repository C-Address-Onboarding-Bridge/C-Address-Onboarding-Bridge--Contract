/**
 * Typed Stellar memos that always fit the protocol's limits (#1292).
 *
 * A Stellar transaction carries at most one memo, of one of four types:
 *
 * | Type     | Holds                                   |
 * | -------- | --------------------------------------- |
 * | `text`   | up to 28 **bytes** of UTF-8             |
 * | `id`     | an unsigned 64-bit integer              |
 * | `hash`   | exactly 32 bytes                        |
 * | `return` | exactly 32 bytes (a refunded tx's hash) |
 *
 * A CEX that cannot fit a memo truncates it or rejects the withdrawal, and a
 * deposit with a mangled memo cannot be routed. {@link fitMemo} refuses
 * anything that does not fit instead of producing it.
 */
import { Memo, StrKey } from '@stellar/stellar-sdk';

/** The memo types a transaction can carry (`none` is simply no memo). */
export type MemoKind = 'text' | 'id' | 'hash' | 'return';

/** Maximum size of a `text` memo, in UTF-8 bytes. */
export const MEMO_TEXT_MAX_BYTES = 28;
/** Largest value of an `id` memo (u64). */
export const MEMO_ID_MAX = 18_446_744_073_709_551_615n;
/** Size of a `hash` or `return` memo, in bytes. */
export const MEMO_HASH_BYTES = 32;

/** A memo that has been checked against the protocol limits. */
export interface FittedMemo {
  type: MemoKind;
  /**
   * `text`: the text itself. `id`: the integer in decimal.
   * `hash` / `return`: 64 lowercase hex characters.
   */
  value: string;
}

/** Why a memo was refused. */
export type MemoErrorCode =
  | 'MEMO_TEXT_TOO_LONG'
  | 'MEMO_ID_INVALID'
  | 'MEMO_HASH_INVALID'
  | 'MEMO_TYPE_MISMATCH';

/** Thrown when a value cannot be carried by the requested memo type. */
export class MemoError extends Error {
  readonly code: MemoErrorCode;
  readonly memoType: MemoKind;

  constructor(code: MemoErrorCode, memoType: MemoKind, message: string) {
    super(message);
    this.name = 'MemoError';
    this.code = code;
    this.memoType = memoType;
    Object.setPrototypeOf(this, MemoError.prototype);
  }
}

/** Anything {@link fitMemo} accepts. */
export type MemoInput = string | number | bigint | Uint8Array;

/**
 * Check `value` against a memo type and return it as a {@link FittedMemo}.
 *
 * With no `type`, the type follows the value: a string is `text`, a number or
 * bigint is `id`, and 32 bytes are a `hash`. A string of digits is **not**
 * turned into an `id`: exchanges treat text memo `"123"` and id memo `123`
 * differently, so ask for `'id'` explicitly.
 *
 * @throws {MemoError} When the value does not fit: text over 28 bytes, an id
 *   that is not an integer in `0..2^64-1`, a hash that is not 32 bytes, or a
 *   value of the wrong kind for the type.
 *
 * @example
 * ```ts
 * fitMemo('INV-2041');                          // { type: 'text', value: 'INV-2041' }
 * fitMemo('3920144', 'id');                     // { type: 'id', value: '3920144' }
 * fitMemo(txHashHex, 'return');                 // { type: 'return', value: '…' }
 * fitMemo('a deposit reference that is too long'); // throws MEMO_TEXT_TOO_LONG
 * ```
 */
export function fitMemo(value: MemoInput, type?: MemoKind): FittedMemo {
  const kind = type ?? inferKind(value);
  switch (kind) {
    case 'text':
      return { type: 'text', value: fitText(value) };
    case 'id':
      return { type: 'id', value: fitId(value) };
    case 'hash':
    case 'return':
      return { type: kind, value: fitHash(value, kind) };
    default:
      throw new MemoError('MEMO_TYPE_MISMATCH', kind as MemoKind, `unknown memo type "${String(kind)}"`);
  }
}

/** Convert a {@link FittedMemo} to the stellar-sdk `Memo` for a transaction builder. */
export function toStellarMemo(memo: FittedMemo): Memo {
  const fitted = fitMemo(memo.value, memo.type);
  switch (fitted.type) {
    case 'text':
      return Memo.text(fitted.value);
    case 'id':
      return Memo.id(fitted.value);
    case 'hash':
      return Memo.hash(fitted.value);
    case 'return':
      return Memo.return(fitted.value);
  }
}

/**
 * Read a stellar-sdk `Memo` (for example `tx.memo` of an incoming payment)
 * back as a {@link FittedMemo}. Returns `null` for `MEMO_NONE`.
 */
export function fromStellarMemo(memo: Memo): FittedMemo | null {
  const type = memo.type as string;
  if (type === 'none' || memo.value === null || memo.value === undefined) return null;
  if (type === 'text') {
    const v = memo.value;
    return fitMemo(typeof v === 'string' ? v : Buffer.from(v as Uint8Array).toString('utf8'), 'text');
  }
  if (type === 'id') return fitMemo(String(memo.value), 'id');
  if (type === 'hash' || type === 'return') return fitMemo(memo.value as Uint8Array, type);
  throw new MemoError('MEMO_TYPE_MISMATCH', 'text', `unknown memo type "${type}"`);
}

/**
 * The memo for a CEX withdrawal that should fund `targetCAddress`: a `hash`
 * memo holding the C-address's 32-byte contract id. A C-address is 56
 * characters, so it can never fit a 28-byte text memo; the hash memo carries
 * it exactly, and {@link decodeCexDepositMemo} turns it back into the address.
 *
 * @throws {MemoError} `MEMO_HASH_INVALID` if `targetCAddress` is not a valid C-address.
 */
export function cexDepositMemo(targetCAddress: string): FittedMemo {
  if (typeof targetCAddress !== 'string' || !StrKey.isValidContract(targetCAddress)) {
    throw new MemoError('MEMO_HASH_INVALID', 'hash', `CEX deposit target must be a C-address (got "${String(targetCAddress)}")`);
  }
  return fitMemo(StrKey.decodeContract(targetCAddress), 'hash');
}

/**
 * The C-address a CEX deposit memo routes to, or `null` when the memo is not
 * a {@link cexDepositMemo} (wrong type, or not 32 bytes).
 */
export function decodeCexDepositMemo(memo: FittedMemo | Memo): string | null {
  let fitted: FittedMemo | null;
  try {
    fitted = isFitted(memo) ? fitMemo(memo.value, memo.type) : fromStellarMemo(memo);
  } catch {
    return null;
  }
  if (!fitted || fitted.type !== 'hash') return null;
  return StrKey.encodeContract(Buffer.from(fitted.value, 'hex'));
}

// ── internals ────────────────────────────────────────────────────────────────

function inferKind(value: MemoInput): MemoKind {
  if (typeof value === 'string') return 'text';
  if (typeof value === 'number' || typeof value === 'bigint') return 'id';
  if (value instanceof Uint8Array) return 'hash';
  throw new MemoError('MEMO_TYPE_MISMATCH', 'text', `cannot make a memo from ${describe(value)}`);
}

function fitText(value: MemoInput): string {
  if (typeof value !== 'string') {
    throw new MemoError('MEMO_TYPE_MISMATCH', 'text', `a text memo must be a string (got ${describe(value)})`);
  }
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > MEMO_TEXT_MAX_BYTES) {
    throw new MemoError(
      'MEMO_TEXT_TOO_LONG',
      'text',
      `text memo is ${bytes} bytes; the limit is ${MEMO_TEXT_MAX_BYTES} bytes of UTF-8`,
    );
  }
  return value;
}

function fitId(value: MemoInput): string {
  let n: bigint;
  if (typeof value === 'bigint') {
    n = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new MemoError('MEMO_ID_INVALID', 'id', `id memo ${value} is not a safe integer; pass a bigint or a decimal string`);
    }
    n = BigInt(value);
  } else if (typeof value === 'string' && /^\d+$/.test(value)) {
    n = BigInt(value);
  } else {
    throw new MemoError('MEMO_ID_INVALID', 'id', `id memo must be a non-negative integer (got ${describe(value)})`);
  }
  if (n < 0n || n > MEMO_ID_MAX) {
    throw new MemoError('MEMO_ID_INVALID', 'id', `id memo ${n} is outside 0..${MEMO_ID_MAX} (u64)`);
  }
  return n.toString();
}

function fitHash(value: MemoInput, kind: 'hash' | 'return'): string {
  let hex: string | undefined;
  if (value instanceof Uint8Array) {
    if (value.length === MEMO_HASH_BYTES) hex = Buffer.from(value).toString('hex');
  } else if (typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value)) {
    hex = value.toLowerCase();
  }
  if (hex === undefined) {
    throw new MemoError(
      'MEMO_HASH_INVALID',
      kind,
      `${kind} memo must be exactly ${MEMO_HASH_BYTES} bytes (64 hex characters); got ${describe(value)}`,
    );
  }
  return hex;
}

function isFitted(memo: FittedMemo | Memo): memo is FittedMemo {
  return typeof (memo as FittedMemo).value === 'string' && !(memo instanceof Memo);
}

function describe(value: unknown): string {
  if (value instanceof Uint8Array) return `${value.length} bytes`;
  if (typeof value === 'string') return `"${value.length > 40 ? `${value.slice(0, 40)}…` : value}" (${Buffer.byteLength(value, 'utf8')} bytes)`;
  return `${typeof value} ${String(value)}`;
}
