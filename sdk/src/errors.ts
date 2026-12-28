/**
 * @fileoverview Mirrors the contract's `BridgeError` enum
 * (`contracts/onboarding-bridge/src/lib.rs`) so SDK callers can match on a
 * named error instead of regexing the raw `Error(Contract, #N)` string
 * Soroban RPC returns.
 *
 * Keep this in sync with `BridgeError` in `lib.rs` by hand — there is no
 * build step that generates it automatically.
 *
 * @module errors
 */

/** Mirrors `BridgeError` in `contracts/onboarding-bridge/src/lib.rs`. */
export enum BridgeErrorCode {
  NotInitialized = 1,
  AlreadyInitialized = 2,
  InvalidAmount = 3,
  FeeTooHigh = 4,
  MismatchedArrays = 5,
  ContractPaused = 6,
  AddressBlocked = 7,
  AddressNotAllowlisted = 8,
  InsufficientReclaimable = 9,
  AssetNotWhitelisted = 10,
  DailyLimitExceeded = 11,
  DuplicateNonce = 12,
  TransactionExpired = 13,
  LoyaltyTokenNotSet = 14,
  ReplayedNonce = 15,
  NotRelayer = 16,
  BelowThreshold = 17,
  ThresholdExceedsRelayers = 18,
  TimelockNotFound = 19,
  TimelockNotMatured = 20,
  InvalidReleaseTime = 21,
  Unauthorized = 22,
  // 23 (AuthNonceAlreadyUsed) and 24 (AuthNonceExpired) are retired in the
  // contract and must never be reused.
  UpgradeNotScheduled = 25,
  UpgradeHashMismatch = 26,
  UpgradeTimelockActive = 27,
  WithdrawExceedsLimit = 28,
  Overflow = 29,
  CommitmentNotFound = 30,
  CommitmentAlreadyRevealed = 31,
  CommitmentExpired = 32,
  CommitmentHashMismatch = 33,
  CommitmentNotMatured = 34,
  SlippageExceeded = 35,
  SwapFailed = 36,
  MetaTxInvalidSignature = 37,
  MetaTxExpired = 38,
  MetaTxNonceAlreadyUsed = 39,
  ContractDeactivated = 40,
  BatchTooLarge = 41,
  InvalidAddress = 42,
  MultiHopNotSupported = 43,
  Reentrant = 44,
  DuplicateRelayerSignature = 45,
  PoolNotWhitelisted = 46,
  InvalidReferrer = 47,
  InvalidTtl = 48,
  MetaTxPubkeySourceMismatch = 49,
  UpgradeTimelockExpired = 50,
  TooManyFeeTiers = 51,
  InsufficientCrossChainReserve = 52,
  UpgradeAlreadyScheduled = 53,
  InvalidPubkey = 54,
  FeeExceedsMaxFeeBps = 55,
  InvalidFeeBps = 56,
  PendingTransferExpired = 57,
}

/**
 * Machine-readable codes for every error the SDK throws itself (as opposed to
 * contract reverts, which carry a {@link BridgeErrorCode}).
 *
 * | Code | Retryable | Meaning |
 * | --- | --- | --- |
 * | `INVALID_ARGUMENT` | no | A caller-supplied value failed validation |
 * | `INVALID_ADDRESS` | no | Not a valid G- or C-address |
 * | `INVALID_ACCOUNT_ADDRESS` | no | Not a valid G-address |
 * | `INVALID_CONTRACT_ADDRESS` | no | Not a valid C-address |
 * | `INVALID_RELAYER_PUBKEY` | no | Not a 64-char lowercase hex pubkey |
 * | `UNSUPPORTED_PROVIDER` | no | Unknown on/off-ramp provider |
 * | `NETWORK_CONFIG` | no | Unknown network preset or conflicting override |
 * | `RPC_ERROR` | yes | The RPC node returned an error |
 * | `EMPTY_RESULT` | no | A simulation returned no value |
 * | `CONTRACT_ERROR` | no | The contract reverted with a `BridgeError` |
 * | `ABORTED` | no | The call was cancelled via `AbortSignal` |
 * | `FEE_BUMP` | no | A fee-bump envelope could not be built |
 * | `MEMO` | no | A memo value does not fit the protocol limits |
 * | `SIGNER` | no | A wallet or keypair failed to sign |
 * | `UNKNOWN` | no | Anything else |
 */
export type BridgeSdkErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INVALID_ADDRESS'
  | 'INVALID_ACCOUNT_ADDRESS'
  | 'INVALID_CONTRACT_ADDRESS'
  | 'INVALID_RELAYER_PUBKEY'
  | 'UNSUPPORTED_PROVIDER'
  | 'NETWORK_CONFIG'
  | 'RPC_ERROR'
  | 'EMPTY_RESULT'
  | 'CONTRACT_ERROR'
  | 'ABORTED'
  | 'FEE_BUMP'
  | 'MEMO'
  | 'SIGNER'
  | 'UNKNOWN';

/** Options accepted by the {@link BridgeSdkError} constructor. */
export interface BridgeSdkErrorOptions {
  /** Whether retrying the same call may succeed. Defaults to `false`. */
  retryable?: boolean;
  /** The underlying error, if any. */
  cause?: unknown;
  /** Contract error code, when the failure is a contract revert. */
  contractCode?: BridgeErrorCode;
}

/**
 * Base class for every error the SDK throws. Carries a machine-readable
 * {@link BridgeSdkErrorCode}, a `retryable` hint and the original `cause`.
 * `message` is unchanged from the plain `Error` it replaces, so existing
 * message-matching callers keep working.
 */
export class BridgeSdkError extends Error {
  readonly code: BridgeSdkErrorCode;
  readonly retryable: boolean;
  readonly cause?: unknown;
  readonly contractCode?: BridgeErrorCode;

  constructor(code: BridgeSdkErrorCode, message: string, options: BridgeSdkErrorOptions = {}) {
    super(message);
    this.name = 'BridgeSdkError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.cause = options.cause;
    this.contractCode = options.contractCode;
    Object.setPrototypeOf(this, BridgeSdkError.prototype);
  }
}

/** True when `error` is a {@link BridgeSdkError} (or subclass) with a code. */
export function isBridgeSdkError(error: unknown): error is BridgeSdkError {
  return error instanceof BridgeSdkError;
}

const CONTRACT_ERROR_RE = /Error\(Contract,\s*#?(\d+)\)/;

/**
 * Extract and name a Soroban `Error(Contract, #N)` code from a raw RPC/SDK
 * error message.
 *
 * Returns `null` when `rawErrorMessage` doesn't contain a recognizable
 * contract error code, or when the code isn't a known {@link BridgeErrorCode}
 * (e.g. the contract added a variant this SDK hasn't been updated for yet).
 *
 * @param rawErrorMessage - The raw error string (e.g. `TransactionResult.error`).
 */
export function parseContractError(
  rawErrorMessage: string | undefined | null,
): { code: BridgeErrorCode; name: string } | null {
  if (!rawErrorMessage) return null;
  const match = CONTRACT_ERROR_RE.exec(rawErrorMessage);
  if (!match) return null;

  const code = Number(match[1]);
  const name = BridgeErrorCode[code];
  if (!name) return null;

  return { code: code as BridgeErrorCode, name };
}

/**
 * Wrap a raw RPC/contract error string in a {@link BridgeSdkError}. When the
 * string carries a known `Error(Contract, #N)` code the error gets
 * `code: 'CONTRACT_ERROR'` and `contractCode` set; otherwise `code: 'RPC_ERROR'`
 * and `retryable: true`.
 */
export function toBridgeSdkError(rawErrorMessage: string, cause?: unknown): BridgeSdkError {
  const parsed = parseContractError(rawErrorMessage);
  if (parsed) {
    return new BridgeSdkError('CONTRACT_ERROR', rawErrorMessage, {
      cause,
      contractCode: parsed.code,
    });
  }
  return new BridgeSdkError('RPC_ERROR', rawErrorMessage, { cause, retryable: true });
}
