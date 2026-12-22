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
