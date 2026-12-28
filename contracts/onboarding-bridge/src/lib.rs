//! # Onboarding Bridge Contract
//!
//! A Soroban smart contract that bridges tokens to C-addresses on the Stellar network.
//! It supports single and batch funding, cross-chain onboarding via a multi-sig relayer
//! network, timelocked vesting schedules, a referral fee-split system, and a
//! governance-grade timelocked upgrade path.
//!
//! ## Architecture
//!
//! All state lives in one of two Soroban storage tiers:
//!
//! - **Instance storage** — contract-wide singletons (admin, fee config, asset whitelist,
//!   relayer threshold, pending upgrade). Every state-mutating public function (all funding
//!   paths, every admin setter, timelocked/commit-reveal/meta-tx flows, relayer and
//!   blocklist/allowlist management, etc.) calls the private `extend_instance_ttl` helper
//!   before returning, so instance storage — including the `Admin` entry — cannot expire
//!   as long as the contract keeps receiving any mutating call.
//! - **Persistent storage** — per-address or per-asset data. `extend_persistent_ttl`
//!   covers `AssetStats(asset)`; timelocks, commitments, relayers, and source-scoped
//!   entries use their dedicated public TTL extenders.
//!
//! ## Fee Model
//!
//! ```text
//! fee       = floor(amount × fee_bps / 10_000)
//! net       = amount − fee
//! effective = min(global_fee_bps, asset_fee_cap)
//! tiered    = min(global_fee_bps, matching volume-tier fee, asset_fee_cap)
//! ```
//!
//! ## Access Control
//!
//! Three roles exist:
//!
//! | Role | Stored as | Capabilities |
//! |---|---|---|
//! | `admin` | `DataKey::Admin` | All privileged mutations |
//! | `fee_collector` | `DataKey::FeeCollector` | `withdraw_fees` only |
//! | relayer set | `DataKey::Relayer(pubkey)` | Cross-chain attestation |
//!
//! ## Replay Protection
//!
//! Two independent mechanisms exist:
//!
//! 1. **Sequential nonce** (`DataKey::Nonce`) — optional `nonce: Option<u64>` parameter
//!    on every mutating function. Pass `None` to skip (standard Stellar transaction
//!    replay protection applies). Pass `Some(n)` to enforce strict ordering.
//! 2. **Auth-entry nonce** (`DataKey::AuthNonce`) — used by `verify_auth_entry` to
//!    permanently burn a `(source, nonce)` pair within a ledger-sequence window, preventing
//!    Soroban authorization-entry reuse. A single per-source counter records the next
//!    expected nonce; every nonce below it is considered used.
//!
//! Meta-transactions (`execute_meta_fund`) use a third, unordered scheme: any
//! unused `(source, nonce)` pair is accepted and nonce ordering is not enforced.

#![no_std]
// `clippy::too_many_arguments`: three funding entry points take 8-10 arguments.
// Narrowing them means changing the public contract ABI, which is not a cleanup.
#![allow(clippy::too_many_arguments)]

use ed25519_dalek::{Signature, VerifyingKey};
use soroban_sdk::xdr::ToXdr;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, token, Address, Bytes,
    BytesN, Env, IntoVal, Map, Val, Vec, String,
};

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

/// All error codes that the contract may return.
///
/// Every public function that can fail returns `Result<_, BridgeError>`.
/// Callers should match on these variants to distinguish recoverable from
/// unrecoverable conditions.
///
/// # 50-case limit
///
/// `#[contracterror]` expands to a `TryFrom<u32>` match over every variant and
/// the Soroban spec caps that at 50 cases; exceeding it makes the macro panic
/// with `LengthExceedsMax` and the crate stops building. Keep this enum at
/// **50 variants or fewer** — `error_variant_count_is_within_spec_limit` in
/// `tests.rs` fails with a readable message when the limit is exceeded.
///
/// # Retired discriminants (never reuse)
///
/// These values were removed to stay under the limit. They must never be
/// assigned to a new variant, because clients match on the numeric code:
///
/// * `23` — `AuthNonceAlreadyUsed` (unreachable: `consume_auth_nonce` rejects a
///   stale nonce with `DuplicateNonce` before the used-nonce set is consulted).
/// * `24` — `AuthNonceExpired` (merged into `TransactionExpired`).
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum BridgeError {
    /// Contract has not been initialized yet. Call `initialize` first.
    NotInitialized = 1,
    /// `initialize` was called on an already-initialized contract.
    AlreadyInitialized = 2,
    /// A token amount was zero or negative where a positive value is required.
    InvalidAmount = 3,
    /// The requested fee in basis points exceeds `MAX_FEE_BPS` (1 000).
    FeeTooHigh = 4,
    /// The `targets` and `amounts` arrays passed to `batch_fund_c_address` have
    /// different lengths.
    MismatchedArrays = 5,
    /// A mutating operation was attempted while the contract is paused.
    ContractPaused = 6,
    /// The target address has been added to the blocklist.
    AddressBlocked = 7,
    /// The contract is in allowlist mode and the target address is not allowlisted.
    AddressNotAllowlisted = 8,
    /// The requested withdrawal or reclaim amount exceeds the available balance.
    InsufficientReclaimable = 9,
    /// The asset is not on the whitelist. Add it with `add_asset` first.
    AssetNotWhitelisted = 10,
    /// The source address has exceeded its configured daily transfer limit.
    DailyLimitExceeded = 11,
    /// The supplied sequential nonce does not match the stored value.
    DuplicateNonce = 12,
    /// The transaction deadline has passed.
    TransactionExpired = 13,
    /// No loyalty token has been configured. Call `set_loyalty_token` first.
    LoyaltyTokenNotSet = 14,
    /// A cross-chain `(chain_id, tx_hash)` pair has already been processed.
    ReplayedNonce = 15,
    /// A signature was supplied by a public key that is not a registered relayer.
    NotRelayer = 16,
    /// The number of valid relayer signatures is below the required threshold.
    BelowThreshold = 17,
    /// The threshold would exceed the total number of registered relayers.
    ThresholdExceedsRelayers = 18,
    /// No timelock entry exists for the given ID.
    TimelockNotFound = 19,
    /// The timelock's `release_time` has not been reached yet.
    TimelockNotMatured = 20,
    /// `release_time` is in the past, more than `MAX_TIMELOCK_DELAY_SECONDS`
    /// in the future, or `cliff_time` is after `release_time`.
    InvalidReleaseTime = 21,
    /// The caller is not authorized to perform this action (e.g. double-claim).
    Unauthorized = 22,
    // Discriminants 23 (`AuthNonceAlreadyUsed`) and 24 (`AuthNonceExpired`) are
    // retired — see the enum-level docs. Do not reuse them.
    /// `execute_upgrade` was called but no upgrade has been scheduled.
    UpgradeNotScheduled = 25,
    /// The `expected_hash` passed to `execute_upgrade` does not match the scheduled hash.
    UpgradeHashMismatch = 26,
    /// The scheduled upgrade's timelock period has not yet elapsed.
    UpgradeTimelockActive = 27,
    /// The scheduled upgrade's execution window has elapsed.
    UpgradeTimelockExpired = 50,
    /// A fee withdrawal exceeds the per-call cap or the rolling-window cap
    /// configured by `set_max_withdraw_per_window`.
    WithdrawExceedsLimit = 28,
    /// An arithmetic operation overflowed i128 bounds.
    Overflow = 29,
    /// No commitment exists for the given ID.
    CommitmentNotFound = 30,
    /// The commitment has already been revealed.
    CommitmentAlreadyRevealed = 31,
    /// The reveal deadline has passed.
    CommitmentExpired = 32,
    /// The revealed amount+nonce does not match the stored hash.
    CommitmentHashMismatch = 33,
    /// The minimum delay between commit and reveal has not elapsed.
    CommitmentNotMatured = 34,
    /// The swap produced fewer target tokens than `min_target_amount`.
    SlippageExceeded = 35,
    /// A DEX pool in the swap route returned zero or failed.
    SwapFailed = 36,
    // Issue #35: EIP-712-style meta-transaction errors
    /// The meta-transaction signature is malformed or does not match the expected signer.
    MetaTxInvalidSignature = 37,
    /// The meta-transaction deadline has passed (funds not yet submitted on-chain).
    MetaTxExpired = 38,
    /// This meta-transaction nonce has already been used; replay prevented.
    MetaTxNonceAlreadyUsed = 39,
    /// The contract is deactivated (permanently paused/migrated).
    ContractDeactivated = 40,
    /// The `targets` array passed to `batch_fund_c_address` exceeds `MAX_BATCH_SIZE` (100).
    BatchTooLarge = 41,
    /// `batch_claim_timelocked` exceeds `MAX_TIMELOCK_CLAIM_BATCH_SIZE` (25).
    TimelockClaimBatchTooLarge = 58,
    /// An address's strkey representation exceeds `MAX_STRKEY_LEN` (64) bytes.
    InvalidAddress = 42,
    /// The same relayer pubkey appeared more than once in `sigs`.
    DuplicateRelayerSignature = 45,
    /// A pool address in `swap_route` is not on the swap-pool whitelist.
    PoolNotWhitelisted = 46,
    /// `swap_route` contained more than one hop; multi-hop swaps are not supported.
    MultiHopNotSupported = 43,
    /// A mutating call was re-entered while another call was already in progress.
    Reentrant = 44,
    /// A referral points back to the source or target address.
    InvalidReferrer = 47,
    /// A requested TTL is below `MIN_ALLOWED_TTL` or above the configured maximum.
    InvalidTtl = 48,
    /// The supplied pubkey is not the registered meta-signer for `source`.
    MetaTxPubkeySourceMismatch = 49,
    /// `tiers.len()` exceeds `MAX_FEE_TIERS`.
    TooManyFeeTiers = 51,
    /// Cross-chain payouts exceed the admin-funded liquidity reserve.
    InsufficientCrossChainReserve = 52,
    /// A pending upgrade already exists; call `cancel_upgrade` before
    /// scheduling a replacement.
    UpgradeAlreadyScheduled = 53,
    /// The supplied 32-byte value is not a valid (non-weak) Ed25519 public key.
    InvalidPubkey = 54,
    /// The effective fee exceeds the caller-supplied `max_fee_bps` cap.
    FeeExceedsMaxFeeBps = 55,
    /// A basis-point rate exceeds `FEE_DENOMINATOR` (10 000).
    InvalidFeeBps = 56,
    /// A pending admin or fee-collector proposal has passed its expiry ledger.
    PendingTransferExpired = 57,
    // Next free discriminant: 59. Always take the next unused value here and
    // never renumber an existing variant — clients match on these values.
}

// ---------------------------------------------------------------------------
// Storage keys
// ---------------------------------------------------------------------------

/// Keys used to address every piece of contract state in Soroban storage.
#[contracttype]
pub enum DataKey {
    Admin,
    FeeCollector,
    FeeBps,
    Initialized,
    Paused,
    Blocked(Address),
    Allowlisted(Address),
    TimedAllowlisted(Address),
    ReferrerRate(Address),
    ReferralEarnings(Address, Address),
    AllowlistMode,
    FeeHoliday,
    Guardian,
    AssetWhitelist,
    SourceDailyLimit(Address, Address),
    // Issue #1163: global per-asset daily outflow cap, enforced in addition
    // to (not instead of) the per-source limit above, so a source with no
    // per-source entry is still bounded by this contract-wide ceiling.
    AssetDailyLimit(Address),
    AssetDailyUsage(Address, u64),
    AssetFeeCap(Address),
    Nonce(Address),
    ReferralRate,
    // Extended variants used throughout the contract
    AssetStats(Address),
    Relayer(BytesN<32>),
    RelayerCount,
    RelayerThreshold,
    CrossChainNonce(BytesN<32>),
    DailyUsage(Address, Address, u64),
    FeeTiers,
    // Issue #1086: per-asset fee tiers, with `FeeTiers` as the global fallback.
    FeeTiersFor(Address),
    SourceBridgedVolume(Address, Address),
    LoyaltyToken,
    LoyaltyAmountPerFund,
    // Issue #1080: proportional loyalty reward configuration
    LoyaltyRewardBps,
    LoyaltyMinQualifyingAmount,
    TimelockId,
    Timelock(u64),
    TimelockCreatedLedger(u64),
    /// Number of ledgers after creation in which the depositor may cancel
    /// without waiting for the release time.
    TimelockCancelWindow,
    UserDeposit(Address, Address),
    MaxInstanceTtl,
    MaxPersistentTtl,
    BridgeConfig,
    // Issue #95: per-address auth nonce counter (nonces below it are used)
    AuthNonce(Address),
    // Deprecated: superseded by `AuthNonce`; kept so the enum layout is stable.
    UsedAuthNonce(Address, u64),
    // Issue #72: timelocked upgrade path
    PendingUpgrade,
    CurrentWasmHash,
    // Issue #21: two-phase admin transfer
    PendingAdmin,
    // Issue #22: two-phase fee collector transfer
    PendingFeeCollector,
    // Issue #1093: admin that proposed the pending admin/fee-collector handoff
    PendingAdminProposer,
    PendingFeeCollectorProposer,
    // Issue #23: max withdraw per tx
    MaxWithdrawPerTx,
    // Issue #1088: rolling-window withdrawal cap and per-asset usage
    MaxWithdrawPerWindow,
    WithdrawWindowUsage(Address),
    // Issue #1086: per-asset max withdraw per tx, `MaxWithdrawPerTx` is the
    // global fallback.
    MaxWithdrawPerTxFor(Address),
    // Issue #24: reentrancy guard flag
    Entered,
    // Minimum transfer amount for funded transfers
    MinimumAmount,
    // Issue #1086: per-asset minimum transfer amount, `MinimumAmount` is the
    // global fallback.
    MinimumAmountFor(Address),
    // Issue #30: commit-reveal counter and entries
    CommitmentId,
    Commitment(u64),
    // Issue #35: EIP-712-style meta-transaction used nonces
    MetaTxNonce(Address, u64),
    // Registry binding a source address to the one Ed25519 pubkey it will
    // accept meta-transaction signatures from.
    MetaSigner(Address),
    Deactivated,
    // Issue #1114: address the contract was emergency-migrated to.
    MigratedTo,
    // Admin-managed whitelist of DEX pool addresses usable in `swap_route`.
    PoolWhitelist,
    AssetWhitelistEntry(Address),
    PoolWhitelistEntry(Address),
    RelayerSet,
    // Issue #897: paginated enumeration indexes and lengths for the per-key
    // whitelist entries, plus the relayer set size cap.
    AssetWhitelistIndex(u32),
    AssetWhitelistLen,
    PoolWhitelistIndex(u32),
    PoolWhitelistLen,
    CrossChainReserve(Address),
    // Issue #1099: every asset that ever had counters or a cross-chain
    // reserve, so `emergency_migrate` can export de-whitelisted assets.
    KnownAssets,
    TimelockVesting(u64),
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_FEE_BPS: u32 = 1_000;
const FEE_DENOMINATOR: i128 = 10_000;
const MAX_BATCH_SIZE: u32 = 100;
const MAX_TIMELOCK_CLAIM_BATCH_SIZE: u32 = 25;
/// Maximum number of tiers accepted by `set_fee_tiers`. `get_tiered_fee_bps`
/// / `find_current_tier` scan the full tier list linearly on every funding
/// call, so this bounds the per-call cost of that scan.
const MAX_FEE_TIERS: u32 = 50;
/// Maximum TTL in ledgers (~180 days at 5 s/ledger). Matches the network's
/// `max_entry_ttl` limit.
const MAX_ALLOWED_TTL: u32 = 3_110_400;
/// Minimum configurable value for `MaxInstanceTtl` / `MaxPersistentTtl`.
///
/// Without a floor, an admin setting either max to `0` would make
/// `extend_instance_ttl`'s `threshold = max_ttl / 4` evaluate to `0`, which
/// effectively disables TTL extension and risks near-term expiry of all
/// instance (or persistent) data. Set to roughly one week of ledgers
/// (5 s/ledger) — comfortably above `CRITICAL_ENTRY_TTL_THRESHOLD`.
///
/// The explicit public extenders always extend to the requested TTL, so this
/// floor only bounds the configured maxima and the requested values.
const MIN_ALLOWED_TTL: u32 = 120_960;
const CRITICAL_ENTRY_TTL_THRESHOLD: u32 = 100_000;
/// Minimum ledgers that must pass before a scheduled upgrade becomes executable (~24 h at 5 s/ledger).
const UPGRADE_TIMELOCK_LEDGERS: u32 = 17_280;
/// TTL applied to per-day `DailyUsage` temporary entries: one day of ledgers
/// (17 280 at 5 s/ledger) plus a margin so the counter outlives the day it
/// tracks and then expires naturally.
const DAILY_USAGE_TTL_LEDGERS: u32 = 17_280 + 1_000;
/// Maximum ledgers an upgrade remains executable after its timelock elapses (~24 h at 5 s/ledger).
const UPGRADE_EXECUTION_WINDOW_LEDGERS: u32 = UPGRADE_TIMELOCK_LEDGERS;
/// Minimum ledgers between commit_fund and reveal_fund (~25 s at 5 s/ledger).
const COMMIT_REVEAL_MIN_DELAY_LEDGERS: u32 = 5;
/// Conservative upper-bound estimate of real-world ledger close time, used
/// only to translate `COMMIT_REVEAL_MIN_DELAY_LEDGERS` (a ledger *count*)
/// into a minimum wall-clock buffer that `commit_fund` must leave before its
/// caller-supplied `deadline` (a *timestamp*). Deliberately rounded up from
/// the network's typical ~5 s/ledger average used elsewhere in this file, so
/// that a deadline which is only just long enough in theory still clears
/// `COMMIT_REVEAL_MIN_DELAY_LEDGERS` in practice under real ledger timing
/// variance, rather than leaving a commitment that can never be revealed.
const APPROX_LEDGER_CLOSE_TIME_SECS: u64 = 6;
/// Ledgers a pending admin / fee-collector proposal stays acceptable (~7 days at 5 s/ledger).
const PENDING_TRANSFER_EXPIRY_LEDGERS: u32 = 120_960;
/// Size of the stack buffer used to hold an address's strkey while hashing it.
/// Soroban strkeys are 56 bytes; anything longer is rejected rather than copied.
const MAX_STRKEY_LEN: usize = 64;
/// Domain tag prepended to the cross-chain relayer attestation payload.
///
/// Binds every signature to this payload format, so attestations produced for
/// an older format (or another protocol) can never be replayed here.
const CROSSCHAIN_DOMAIN_TAG: &[u8] = b"onboarding_bridge_crosschain_v2";
/// Maximum delay between `now` and a timelock's `release_time` (~10 years).
const MAX_TIMELOCK_DELAY_SECONDS: u64 = 10 * 365 * 86_400;
/// Grace period after `release_time` during which only `target` may claim a
/// timelock. Once it elapses, `source` may reclaim the unclaimed entry.
const RECLAIM_GRACE_SECONDS: u64 = 365 * 86_400;
/// Upper bound for the depositor's no-penalty cancellation window (~7 days).
const MAX_TIMELOCK_CANCEL_WINDOW_LEDGERS: u32 = 120_960;
/// Length of the rolling window used by `max_withdraw_per_window` (24 h).
const WITHDRAW_WINDOW_SECONDS: u64 = 86_400;

// ---------------------------------------------------------------------------
// Structs
// ---------------------------------------------------------------------------

/// Packed contract-wide configuration stored in a single instance-storage entry.
///
/// Reading and writing this struct as one unit is more efficient than three
/// separate storage operations.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BridgeConfig {
    /// Bridge fee in basis points (0–1 000).
    pub fee_bps: u32,
    /// Whether the contract is paused.
    pub paused: bool,
    /// Whether only allowlisted addresses may receive funds.
    pub allowlist_mode: bool,
}

/// The authoritative contract-wide configuration.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BridgeConfigData {
    pub admin: Address,
    pub fee_collector: Address,
    pub fee_bps: u32,
    pub paused: bool,
    pub allowlist_mode: bool,
}

/// Snapshot of the contract-wide settings exposed by individual query methods.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfigSnapshot {
    pub fee_bps: u32,
    pub referral_rate_bps: u32,
    pub minimum_amount: i128,
    pub max_withdraw_per_tx: i128,
    pub max_withdraw_per_window: i128,
    pub max_instance_ttl: u32,
    pub max_persistent_ttl: u32,
    pub max_allowed_ttl: u32,
    pub critical_entry_ttl_threshold: u32,
    pub relayer_threshold: u32,
    pub fee_tiers: Vec<FeeTier>,
    pub loyalty_token: Option<Address>,
    pub loyalty_reward_bps: u32,
    pub loyalty_min_qualifying_amount: i128,
    pub paused: bool,
    pub allowlist_mode: bool,
}

/// Fee and reward breakdown for a hypothetical funding operation.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FundSimulation {
    pub gross_amount: i128,
    pub fee: i128,
    pub referral_share: i128,
    pub loyalty_reward: i128,
    pub net_amount: i128,
}

/// Packed per-asset counters stored in a single persistent-storage entry.
///
/// All three counters are updated atomically to reduce storage round-trips.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetCounters {
    /// Fees that have accrued but not yet been withdrawn by the fee collector.
    pub accrued_fees: i128,
    /// Cumulative net amount delivered to recipients (gross minus fees).
    pub total_bridged: i128,
    /// Cumulative gross fees collected since deployment.
    pub total_fees_collected: i128,
    /// Sum of `TimelockEntry.amount` for entries not yet claimed. Sits in the
    /// contract's token balance but is not owned by the fee collector or
    /// available for `reclaim_tokens`.
    pub locked_timelock: i128,
}

/// Read-only TVL decomposition for an asset.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TvlBreakdown {
    pub timelocked: i128,
    pub commitments: i128,
    pub crosschain_reserve: i128,
    pub accrued_fees: i128,
    pub total: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationAssetState {
    pub asset: Address,
    pub counters: AssetCounters,
    pub fee_cap_bps: u32,
    pub crosschain_reserve: i128,
    /// Whether the asset is still on the whitelist at migration time.
    pub whitelisted: bool,
}

/// A volume-based fee tier.
///
/// If a source address's cumulative bridged volume falls within
/// `[min_volume, max_volume]`, its fee is capped at the tier's `fee_bps` in
/// addition to the global and per-asset caps.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeeTier {
    /// Inclusive lower bound on cumulative bridged volume.
    pub min_volume: i128,
    /// Inclusive upper bound on cumulative bridged volume.
    pub max_volume: i128,
    /// Fee in basis points for this tier (0–1 000).
    pub fee_bps: u32,
}

/// An Ed25519 signature from a registered relayer.
///
/// Used in `fund_c_address_crosschain` to attest that a cross-chain event
/// occurred and the payload is authentic.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RelayerSig {
    /// The relayer's Ed25519 public key (must be registered via `add_relayer`).
    pub pubkey: BytesN<32>,
    /// Ed25519 signature over the SHA-256 payload hash.
    pub signature: BytesN<64>,
}

/// A time-gated funding record created by `fund_c_address_timelocked`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TimelockEntry {
    /// The address that deposited the tokens.
    pub source: Address,
    /// The address that will receive net amounts as they are claimed.
    pub target: Address,
    /// The token contract address.
    pub asset: Address,
    /// Gross amount deposited (fee is deducted at claim time).
    pub amount: i128,
    /// Unix timestamp (seconds) when cancellation ends and reclaim grace starts
    /// for legacy entries.
    pub release_time: u64,
    /// Unix timestamp (seconds) before which nothing may be claimed. `0` means
    /// no cliff: vesting starts at deposit time.
    pub cliff_time: u64,
    /// Gross amount already released by previous `claim_timelocked` calls.
    pub claimed_amount: i128,
    /// Set to `true` once the full `amount` has been released.
    pub claimed: bool,
    /// Set to `true` once `cancel_timelocked` or `reclaim_timelocked` has
    /// refunded the entry to `source`.
    pub cancelled: bool,
}

/// Gross amount vested at `now` for a stored linear schedule.
fn vested_amount(
    amount: i128,
    start: u64,
    end: u64,
    now: u64,
) -> Result<i128, BridgeError> {
    if end <= start {
        return Err(BridgeError::InvalidReleaseTime);
    }
    if now <= start {
        return Ok(0);
    }
    if now >= end {
        return Ok(amount);
    }

    let elapsed = (now - start) as i128;
    let duration = (end - start) as i128;
    let whole = safe_math::safe_mul(amount / duration, elapsed)?;
    let fraction = safe_math::safe_mul(amount % duration, elapsed)? / duration;
    safe_math::safe_add(whole, fraction)
}

/// A scheduled WASM upgrade waiting for its timelock to elapse.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingUpgrade {
    /// New WASM hash to apply once the timelock expires.
    pub new_wasm_hash: BytesN<32>,
    /// Ledger sequence at or after which `execute_upgrade` may be called.
    pub executable_after_ledger: u32,
    /// Ledger sequence after which the scheduled upgrade can no longer be executed.
    pub expires_after_ledger: u32,
}

/// A pending admin or fee-collector handoff awaiting acceptance.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingTransfer {
    /// Address that must accept the role.
    pub address: Address,
    /// Ledger sequence at or after which the proposal can no longer be accepted.
    pub expires_after_ledger: u32,
}

/// Snapshot of the bridge roles and pending role handoffs.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RoleSummary {
    pub admin: Address,
    pub fee_collector: Address,
    pub pending_admin: Option<PendingTransfer>,
    pub pending_fee_collector: Option<PendingTransfer>,
    pub relayer_count: u32,
    pub relayer_threshold: u32,
}

/// A pending commit-reveal entry created by `commit_fund`.
///
/// The `amount_hash` is a domain-separated hash of the commitment parties,
/// amount, and nonce. The `reveal_fund` function verifies this hash before
/// executing the transfer so that the actual amount is never visible in the
/// mempool.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CommitmentEntry {
    /// Address that will provide the tokens at reveal time.
    pub source: Address,
    /// Address that will receive the net amount at reveal time.
    pub target: Address,
    /// Whitelisted token contract address.
    pub asset: Address,
    /// Domain-separated hash binding the reveal to its source, target, asset,
    /// contract, amount, and nonce.
    pub amount_hash: BytesN<32>,
    /// Unix timestamp deadline; reveal must happen before this.
    pub deadline: u64,
    /// Ledger sequence when the commitment was created; used to enforce delay.
    pub committed_at_ledger: u32,
    /// Set to `true` once `reveal_fund` has been successfully called.
    pub revealed: bool,
}

// ---------------------------------------------------------------------------
// Private helpers (unchanged from original)
// ---------------------------------------------------------------------------

fn read_current_wasm_hash(env: &Env) -> BytesN<32> {
    env.storage()
        .instance()
        .get(&DataKey::CurrentWasmHash)
        .unwrap_or_else(|| BytesN::from_array(env, &[0u8; 32]))
}

fn save_current_wasm_hash(env: &Env, hash: &BytesN<32>) {
    env.storage()
        .instance()
        .set(&DataKey::CurrentWasmHash, hash);
}

fn read_pending_upgrade(env: &Env) -> Option<PendingUpgrade> {
    env.storage().instance().get(&DataKey::PendingUpgrade)
}

fn save_pending_upgrade(env: &Env, pending: &PendingUpgrade) {
    env.storage()
        .instance()
        .set(&DataKey::PendingUpgrade, pending);
}

fn clear_pending_upgrade(env: &Env) {
    env.storage().instance().remove(&DataKey::PendingUpgrade);
}

fn save_pending_admin(env: &Env, addr: &Address) {
    let pending = PendingTransfer {
        address: addr.clone(),
        expires_after_ledger: env
            .ledger()
            .sequence()
            .saturating_add(PENDING_TRANSFER_EXPIRY_LEDGERS),
    };
    env.storage().instance().set(&DataKey::PendingAdmin, &pending);
}

fn read_pending_admin(env: &Env) -> Option<PendingTransfer> {
    env.storage().instance().get(&DataKey::PendingAdmin)
}

fn remove_pending_admin(env: &Env) {
    env.storage().instance().remove(&DataKey::PendingAdmin);
    env.storage()
        .instance()
        .remove(&DataKey::PendingAdminProposer);
}

fn save_pending_admin_proposer(env: &Env, addr: &Address) {
    env.storage()
        .instance()
        .set(&DataKey::PendingAdminProposer, addr);
}

fn read_pending_admin_proposer(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::PendingAdminProposer)
}

fn save_pending_fee_collector(env: &Env, addr: &Address) {
    let pending = PendingTransfer {
        address: addr.clone(),
        expires_after_ledger: env
            .ledger()
            .sequence()
            .saturating_add(PENDING_TRANSFER_EXPIRY_LEDGERS),
    };
    env.storage()
        .instance()
        .set(&DataKey::PendingFeeCollector, &pending);
}

fn read_pending_fee_collector(env: &Env) -> Option<PendingTransfer> {
    env.storage().instance().get(&DataKey::PendingFeeCollector)
}

fn remove_pending_fee_collector(env: &Env) {
    env.storage()
        .instance()
        .remove(&DataKey::PendingFeeCollector);
    env.storage()
        .instance()
        .remove(&DataKey::PendingFeeCollectorProposer);
}

fn save_pending_fee_collector_proposer(env: &Env, addr: &Address) {
    env.storage()
        .instance()
        .set(&DataKey::PendingFeeCollectorProposer, addr);
}

fn read_pending_fee_collector_proposer(env: &Env) -> Option<Address> {
    env.storage()
        .instance()
        .get(&DataKey::PendingFeeCollectorProposer)
}

fn save_max_withdraw_per_tx(env: &Env, amount: i128) {
    env.storage()
        .instance()
        .set(&DataKey::MaxWithdrawPerTx, &amount);
}

fn read_max_withdraw_per_tx(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::MaxWithdrawPerTx)
        .unwrap_or(0)
}

fn save_max_withdraw_per_window(env: &Env, amount: i128) {
    env.storage()
        .instance()
        .set(&DataKey::MaxWithdrawPerWindow, &amount);
}

fn read_max_withdraw_per_window(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::MaxWithdrawPerWindow)
        .unwrap_or(0)
}

/// Returns the amount already withdrawn for `asset` inside the current
/// rolling window, resetting the counter when the window has elapsed.
fn read_withdraw_window_usage(env: &Env, asset: &Address) -> (u64, i128) {
    let key = DataKey::WithdrawWindowUsage(asset.clone());
    let now = env.ledger().timestamp();
    match env.storage().temporary().get::<_, (u64, i128)>(&key) {
        Some((start, used)) if now < start.saturating_add(WITHDRAW_WINDOW_SECONDS) => (start, used),
        _ => (now, 0),
    }
}

fn save_withdraw_window_usage(env: &Env, asset: &Address, start: u64, used: i128) {
    let key = DataKey::WithdrawWindowUsage(asset.clone());
    env.storage().temporary().set(&key, &(start, used));
    env.storage()
        .temporary()
        .extend_ttl(&key, WITHDRAW_WINDOW_SECONDS, WITHDRAW_WINDOW_SECONDS);
}

/// Stores the per-asset max withdraw per tx. `None` clears the override so the
/// asset falls back to the global `MaxWithdrawPerTx` value.
fn save_asset_max_withdraw_per_tx(env: &Env, asset: &Address, amount: Option<i128>) {
    let key = DataKey::MaxWithdrawPerTxFor(asset.clone());
    match amount {
        Some(amount) => env.storage().instance().set(&key, &amount),
        None => env.storage().instance().remove(&key),
    }
}

/// Per-asset max withdraw per tx, falling back to the global value.
fn read_asset_max_withdraw_per_tx(env: &Env, asset: &Address) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::MaxWithdrawPerTxFor(asset.clone()))
        .unwrap_or_else(|| read_max_withdraw_per_tx(env))
}

fn read_bridge_config(env: &Env) -> BridgeConfigData {
    env.storage()
        .instance()
        .get(&DataKey::BridgeConfig)
        .unwrap_or_else(|| BridgeConfigData {
            admin: env
                .storage()
                .instance()
                .get(&DataKey::Admin)
                .unwrap_or_else(|| panic_with_error!(env, BridgeError::NotInitialized)),
            fee_collector: env
                .storage()
                .instance()
                .get(&DataKey::FeeCollector)
                .unwrap_or_else(|| panic_with_error!(env, BridgeError::NotInitialized)),
            fee_bps: env.storage().instance().get(&DataKey::FeeBps).unwrap_or(0),
            paused: false,
            allowlist_mode: false,
        })
}

/// One-time migration from the legacy `Admin` / `FeeCollector` / `FeeBps`
/// instance keys to the packed `BridgeConfig` entry.
///
/// Contracts deployed before `BridgeConfig` existed only have the legacy keys.
/// This folds them into `BridgeConfig` (the single source of truth) and removes
/// the legacy entries so they can never go stale again. It is idempotent: once
/// `BridgeConfig` exists the function is a no-op.
fn migrate_legacy_config(env: &Env) -> Result<bool, BridgeError> {
    if env.storage().instance().has(&DataKey::BridgeConfig) {
        return Ok(false);
    }
    let admin: Address = env
        .storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(BridgeError::NotInitialized)?;
    let fee_collector: Address = env
        .storage()
        .instance()
        .get(&DataKey::FeeCollector)
        .ok_or(BridgeError::NotInitialized)?;
    let fee_bps: u32 = env.storage().instance().get(&DataKey::FeeBps).unwrap_or(0);
    let paused = env
        .storage()
        .instance()
        .get(&DataKey::Paused)
        .unwrap_or(false);
    let allowlist_mode = env
        .storage()
        .instance()
        .get(&DataKey::AllowlistMode)
        .unwrap_or(false);

    save_bridge_config(
        env,
        &BridgeConfigData {
            admin,
            fee_collector,
            fee_bps,
            paused,
            allowlist_mode,
        },
    );
    env.storage().instance().remove(&DataKey::Admin);
    env.storage().instance().remove(&DataKey::FeeCollector);
    env.storage().instance().remove(&DataKey::FeeBps);
    Ok(true)
}

fn save_bridge_config(env: &Env, cfg: &BridgeConfigData) {
    env.storage().instance().set(&DataKey::BridgeConfig, cfg);
}

fn read_max_instance_ttl(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::MaxInstanceTtl)
        .unwrap_or(MAX_ALLOWED_TTL)
}

fn read_max_persistent_ttl(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::MaxPersistentTtl)
        .unwrap_or(MAX_ALLOWED_TTL)
}

/// Validates an explicit TTL request and returns the TTL to extend to.
///
/// Explicit extenders always extend to the requested TTL, so the extension
/// threshold is the TTL itself (the entry is extended whenever its current
/// TTL is below the requested value).
fn persistent_ttl_request(ttl: u32, configured_max: u32) -> Result<u32, BridgeError> {
    if ttl < MIN_ALLOWED_TTL {
        return Err(BridgeError::InvalidTtl);
    }
    Ok(ttl.min(configured_max))
}

/// Extends `key` to `ttl` and returns the resulting TTL.
fn extend_persistent_key(env: &Env, key: &DataKey, ttl: u32) -> u32 {
    env.storage().persistent().extend_ttl(key, ttl, ttl);
    env.storage().persistent().get_ttl(key)
}

fn extend_instance_ttl(env: &Env) {
    let max_ttl = read_max_instance_ttl(env);
    let threshold = max_ttl / 4;
    env.storage().instance().extend_ttl(threshold, max_ttl);
}

fn next_timelock_id(env: &Env) -> u64 {
    let id: u64 = env
        .storage()
        .instance()
        .get(&DataKey::TimelockId)
        .unwrap_or(0u64);
    env.storage()
        .instance()
        .set(&DataKey::TimelockId, &(id + 1));
    id
}

fn save_timelock_entry(env: &Env, id: u64, entry: &TimelockEntry) {
    if let Some(previous) = read_timelock_entry(env, id) {
        if previous.target != entry.target || entry.claimed || entry.cancelled {
            remove_owner_index(env, true, id);
        }
    }
    if !entry.claimed && !entry.cancelled { add_owner_index(env, true, &entry.target, id); }
    env.storage()
        .persistent()
        .set(&DataKey::Timelock(id), entry);
    extend_persistent_key(env, &DataKey::Timelock(id), read_max_persistent_ttl(env));
}

const OWNER_PAGE_CAP: u32 = 10;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetMetadata {
    pub symbol: String,
    pub decimals: u32,
}

// Stable slots avoid rewriting a user's entire history. Deletion leaves a
// tombstone: pagination advances by slots scanned, not returned record count.
fn add_owner_index(env: &Env, timelock: bool, owner: &Address, id: u64) {
    let position = DataKey::OwnerIndexPosition(timelock, id);
    if env.storage().persistent().has(&position) {
        touch_owner_index(env, timelock, id, read_max_persistent_ttl(env));
        return;
    }
    let count_key = DataKey::OwnerIndexCount(timelock, owner.clone());
    let count: u32 = env.storage().persistent().get(&count_key).unwrap_or(0);
    let next = count.checked_add(1).unwrap_or_else(|| panic_with_error!(env, BridgeError::Overflow));
    let slot = DataKey::OwnerIndexSlot(timelock, owner.clone(), count);
    env.storage().persistent().set(&count_key, &next);
    env.storage().persistent().set(&slot, &id);
    env.storage().persistent().set(&position, &(owner.clone(), count));
    for key in [count_key, slot, position] {
        extend_persistent_key(env, &key, read_max_persistent_ttl(env));
    }
}

fn touch_owner_index(env: &Env, timelock: bool, id: u64, ttl: u32) {
    let position = DataKey::OwnerIndexPosition(timelock, id);
    if let Some((owner, slot)) = env.storage().persistent().get::<_, (Address, u32)>(&position) {
        for key in [position, DataKey::OwnerIndexCount(timelock, owner.clone()),
            DataKey::OwnerIndexSlot(timelock, owner, slot)] {
            if env.storage().persistent().has(&key) { extend_persistent_key(env, &key, ttl); }
        }
    }
}

fn remove_owner_index(env: &Env, timelock: bool, id: u64) {
    let key = DataKey::OwnerIndexPosition(timelock, id);
    if let Some((owner, slot)) = env.storage().persistent().get::<_, (Address, u32)>(&key) {
        env.storage().persistent().remove(&DataKey::OwnerIndexSlot(timelock, owner, slot));
        env.storage().persistent().remove(&key);
    }
}

fn owner_index_ids(env: &Env, timelock: bool, owner: &Address, start: u32, limit: u32) -> Vec<u64> {
    let count_key = DataKey::OwnerIndexCount(timelock, owner.clone());
    let count: u32 = env.storage().persistent().get(&count_key).unwrap_or(0);
    let ttl = read_max_persistent_ttl(env);
    if env.storage().persistent().has(&count_key) { extend_persistent_key(env, &count_key, ttl); }
    let end = start.saturating_add(limit.min(OWNER_PAGE_CAP)).min(count);
    let mut ids = Vec::new(env);
    for i in start..end {
        let slot = DataKey::OwnerIndexSlot(timelock, owner.clone(), i);
        if let Some(id) = env.storage().persistent().get::<_, u64>(&slot) {
            extend_persistent_key(env, &slot, ttl);
            let position = DataKey::OwnerIndexPosition(timelock, id);
            if env.storage().persistent().has(&position) { extend_persistent_key(env, &position, ttl); }
            ids.push_back(id);
        }
    }
    ids
}

fn read_timelock_entry(env: &Env, id: u64) -> Option<TimelockEntry> {
    env.storage().persistent().get(&DataKey::Timelock(id))
}

fn read_timelock_vesting(env: &Env, id: u64) -> Option<(u64, u64)> {
    env.storage()
        .persistent()
        .get(&DataKey::TimelockVesting(id))
}

fn fund_timelocked_inner(
    env: &Env,
    source: Address,
    target: Address,
    asset: Address,
    amount: i128,
    release_time: u64,
    cliff_time: u64,
    vesting_end: Option<u64>,
    nonce: Option<u64>,
    deadline: Option<u64>,
) -> Result<u64, BridgeError> {
    check_initialized(env)?;
    check_not_paused(env)?;

    if let Some(dl) = deadline {
        if env.ledger().timestamp() > dl {
            return Err(BridgeError::TransactionExpired);
        }
    }
    if amount <= 0 || amount < read_minimum_amount(env) {
        return Err(BridgeError::InvalidAmount);
    }
    let now = env.ledger().timestamp();
    let maximum_time = now.saturating_add(MAX_TIMELOCK_DELAY_SECONDS);
    let invalid_vesting_end = match vesting_end {
        Some(end) => {
            let start = if cliff_time == 0 { now } else { cliff_time };
            end <= release_time || end > maximum_time || end <= start
        }
        None => false,
    };
    if release_time <= now
        || release_time > maximum_time
        || (cliff_time > 0 && cliff_time > release_time)
        || invalid_vesting_end
    {
        return Err(BridgeError::InvalidReleaseTime);
    }

    check_access(env, &target)?;
    check_asset_whitelisted(env, &asset)?;
    check_daily_limit(env, &source, &asset, amount)?;

    source.require_auth();
    consume_nonce(env, &source, nonce)?;

    let token_client = token::Client::new(env, &asset);
    token_client.transfer(&source, &env.current_contract_address(), &amount);

    let id = next_timelock_id(env);
    save_timelock_entry(
        env,
        id,
        &TimelockEntry {
            source: source.clone(),
            target: target.clone(),
            asset: asset.clone(),
            amount,
            release_time,
            cliff_time,
            claimed_amount: 0,
            claimed: false,
            cancelled: false,
        },
    );
    if let Some(end) = vesting_end {
        let start = if cliff_time == 0 { now } else { cliff_time };
        env.storage()
            .persistent()
            .set(&DataKey::TimelockVesting(id), &(start, end));
    }
    increment_locked_timelock(env, &asset, amount)?;
    increment_user_deposit(env, &source, &asset, amount)?;
    increment_source_bridged_volume(env, &source, &asset, amount)?;
    if source != target {
        mint_loyalty_tokens(env, &source, amount);
    }
    extend_instance_ttl(env);

    env.events().publish(
        ("TimelockCreated", source, target),
        (id, amount, asset, release_time, cliff_time),
    );
    Ok(id)
}

fn claim_timelocked_inner(env: &Env, id: u64) -> Result<(), BridgeError> {
    check_initialized(env)?;
    check_recovery_allowed(env)?;

    let mut entry = read_timelock_entry(env, id).ok_or(BridgeError::TimelockNotFound)?;
    if entry.claimed || entry.cancelled {
        return Err(BridgeError::Unauthorized);
    }
    let now = env.ledger().timestamp();
    let vesting = read_timelock_vesting(env, id);
    let vested = if let Some((start, end)) = vesting {
        if now < start {
            return Err(BridgeError::TimelockNotMatured);
        }
        vested_amount(entry.amount, start, end, now)?
    } else {
        if now < entry.release_time {
            return Err(BridgeError::TimelockNotMatured);
        }
        entry.amount
    };
    let claim_amount = safe_math::safe_sub(vested, entry.claimed_amount)?;
    if claim_amount <= 0 {
        return Err(BridgeError::TimelockNotMatured);
    }
    entry.target.require_auth();

    entry.claimed_amount = vested;
    entry.claimed = vested == entry.amount;
    save_timelock_entry(env, id, &entry);

    let (_, fee, net_amount) =
        calculate_effective_fee(env, &entry.source, &entry.asset, claim_amount)?;

    decrement_locked_timelock(env, &entry.asset, claim_amount)?;
    if net_amount > 0 {
        let token_client = token::Client::new(env, &entry.asset);
        token_client.transfer(&env.current_contract_address(), &entry.target, &net_amount);
    }
    update_asset_counters(env, &entry.asset, fee, net_amount)?;
    if entry.claimed {
        env.storage()
            .persistent()
            .remove(&DataKey::TimelockVesting(id));
    }
    extend_instance_ttl(env);

    env.events().publish(
        ("TimelockClaimed", entry.target.clone()),
        (id, net_amount, fee, entry.asset.clone()),
    );
    Ok(())
}

fn increment_user_deposit(
    env: &Env,
    source: &Address,
    asset: &Address,
    amount: i128,
) -> Result<(), BridgeError> {
    let key = DataKey::UserDeposit(source.clone(), asset.clone());
    let current: i128 = env.storage().persistent().get(&key).unwrap_or(0);
    let updated = safe_math::safe_add(current, amount)?;
    persist(env, &key, &updated);
    Ok(())
}

/// Writes the admin into the single authoritative `BridgeConfig` entry.
///
/// Legacy `DataKey::Admin` is no longer written; `read_admin` falls back to it
/// only for contracts deployed before `BridgeConfig` existed.
#[inline(never)]
fn save_admin(env: &Env, admin: &Address) {
    let mut config = read_bridge_config(env);
    config.admin = admin.clone();
    save_bridge_config(env, &config);
}

#[inline(never)]
fn read_admin(env: &Env) -> Address {
    env.storage()
        .instance()
        .get::<_, BridgeConfigData>(&DataKey::BridgeConfig)
        .map(|config| config.admin)
        .or_else(|| env.storage().instance().get(&DataKey::Admin))
        .unwrap_or_else(|| panic_with_error!(env, BridgeError::NotInitialized))
}

/// Writes the fee collector into the single authoritative `BridgeConfig` entry.
///
/// Legacy `DataKey::FeeCollector` is no longer written; `read_fee_collector`
/// falls back to it only for contracts deployed before `BridgeConfig` existed.
#[inline(never)]
fn save_fee_collector(env: &Env, addr: &Address) {
    let mut config = read_bridge_config(env);
    config.fee_collector = addr.clone();
    save_bridge_config(env, &config);
}

#[inline(never)]
fn read_fee_collector(env: &Env) -> Address {
    env.storage()
        .instance()
        .get::<_, BridgeConfigData>(&DataKey::BridgeConfig)
        .map(|config| config.fee_collector)
        .or_else(|| env.storage().instance().get(&DataKey::FeeCollector))
        .unwrap_or_else(|| panic_with_error!(env, BridgeError::NotInitialized))
}

fn read_config(env: &Env) -> BridgeConfig {
    let config = read_bridge_config(env);
    BridgeConfig {
        fee_bps: config.fee_bps,
        paused: config.paused,
        allowlist_mode: config.allowlist_mode,
    }
}

fn save_config(env: &Env, config: &BridgeConfig) {
    let mut bridge_config = read_bridge_config(env);
    bridge_config.fee_bps = config.fee_bps;
    bridge_config.paused = config.paused;
    bridge_config.allowlist_mode = config.allowlist_mode;
    save_bridge_config(env, &bridge_config);
}

fn save_fee_bps(env: &Env, fee_bps: &u32) {
    let mut config = read_config(env);
    config.fee_bps = *fee_bps;
    save_config(env, &config);
}

/// Exact operation approved by a quorum. No wildcard approvals are supported.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum HighRiskAction {
    Upgrade(BytesN<32>, Option<u64>),
    ExecuteUpgrade(BytesN<32>, Option<u64>),
    Migrate(Address, bool, Option<u64>),
    Withdraw(Address, i128, Option<u64>),
    Configure(bool, Vec<Address>, u32),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApprovalPolicy {
    pub enabled: bool,
    pub approvers: Vec<Address>,
    pub threshold: u32,
}

#[contracttype]
#[derive(Clone)]
struct ActionApprovals {
    voters: Vec<Address>,
    expires_at: u64,
    admin: Address,
    collector: Address,
}

fn approval_policy(env: &Env) -> ApprovalPolicy {
    env.storage().instance().get(&DataKey::ApprovalPolicy).unwrap_or(ApprovalPolicy {
        enabled: false, approvers: Vec::new(env), threshold: 0,
    })
}

fn approval_key(env: &Env, action: &HighRiskAction) -> DataKey {
    let epoch: u64 = env.storage().instance().get(&DataKey::ApprovalEpoch).unwrap_or(0);
    DataKey::HighRiskApproval(epoch, env.crypto().sha256(&action.clone().to_xdr(env)).into())
}

fn consume_high_risk_approval(env: &Env, action: HighRiskAction) -> Result<(), BridgeError> {
    let policy = approval_policy(env);
    if !policy.enabled { return Ok(()); }
    let key = approval_key(env, &action);
    let approvals: ActionApprovals = env.storage().temporary().get(&key)
        .ok_or(BridgeError::BelowThreshold)?;
    if approvals.expires_at <= env.ledger().timestamp()
        || approvals.admin != read_admin(env)
        || approvals.collector != read_fee_collector(env)
        || approvals.voters.len() < policy.threshold {
        return Err(BridgeError::BelowThreshold);
    }
    env.storage().temporary().remove(&key);
    env.events().publish(("HighRiskExecuted",), action);
    Ok(())
}

fn read_fee_bps(env: &Env) -> u32 {
    read_bridge_config(env).fee_bps
}

fn apply_fee_holiday(env: &Env, bps: u32) -> u32 {
    let window: Option<(u64, u64, u32)> = env.storage().instance().get(&DataKey::FeeHoliday);
    if let Some((start, end, discount)) = window {
        let now = env.ledger().timestamp();
        if now >= start && now < end {
            return ((bps as u64 * (10_000 - discount) as u64) / 10_000) as u32;
        }
    }
    bps
}

fn read_initialized(env: &Env) -> bool {
    env.storage().instance().has(&DataKey::Initialized)
}

fn mark_initialized(env: &Env) {
    env.storage().instance().set(&DataKey::Initialized, &true);
}

#[inline(never)]
fn save_minimum_amount(env: &Env, amount: &i128) {
    env.storage()
        .instance()
        .set(&DataKey::MinimumAmount, amount);
}

#[inline(never)]
fn read_minimum_amount(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::MinimumAmount)
        .unwrap_or(0)
}

/// Stores the per-asset minimum amount. `None` clears the override so the asset
/// falls back to the global `MinimumAmount` value.
#[inline(never)]
fn save_asset_minimum_amount(env: &Env, asset: &Address, amount: Option<i128>) {
    let key = DataKey::MinimumAmountFor(asset.clone());
    match amount {
        Some(amount) => env.storage().instance().set(&key, &amount),
        None => env.storage().instance().remove(&key),
    }
}

/// Per-asset minimum amount, falling back to the global value.
#[inline(never)]
fn read_asset_minimum_amount(env: &Env, asset: &Address) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::MinimumAmountFor(asset.clone()))
        .unwrap_or_else(|| read_minimum_amount(env))
}

fn check_initialized(env: &Env) -> Result<(), BridgeError> {
    // Materialise the packed configuration when an instance was deployed by
    // v0.1.0, which stored these fields as separate legacy entries.
    migrate_legacy_config(env)?;
    if !read_initialized(env) {
        return Err(BridgeError::NotInitialized);
    }
    Ok(())
}

fn read_paused(env: &Env) -> bool {
    read_config(env).paused
}

fn set_paused(env: &Env, paused: bool) {
    let mut config = read_config(env);
    config.paused = paused;
    save_config(env, &config);
}

fn is_deactivated(env: &Env) -> bool {
    env.storage().instance().has(&DataKey::Deactivated)
}

fn read_migrated_to(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::MigratedTo)
}

fn check_not_deactivated(env: &Env) -> Result<(), BridgeError> {
    if is_deactivated(env) {
        return Err(BridgeError::ContractDeactivated);
    }
    Ok(())
}

fn check_not_paused(env: &Env) -> Result<(), BridgeError> {
    check_not_deactivated(env)?;
    if read_paused(env) {
        return Err(BridgeError::ContractPaused);
    }
    Ok(())
}

fn check_recovery_allowed(env: &Env) -> Result<(), BridgeError> {
    if !is_deactivated(env) && read_paused(env) {
        return Err(BridgeError::ContractPaused);
    }
    Ok(())
}

#[inline(always)]
fn calculate_fee(amount: i128, fee_bps: u32) -> Result<i128, BridgeError> {
    if fee_bps == 0 {
        return Ok(0);
    }
    let bps = fee_bps as i128;
    let product = safe_math::safe_mul(amount, bps)?;
    // #1079: round the fee up so that splitting a payment into many small
    // entries cannot floor the fee to zero. Any positive amount charged a
    // non-zero fee_bps pays at least 1 unit.
    let quotient = safe_math::safe_div(product, FEE_DENOMINATOR)?;
    let remainder = product - quotient * FEE_DENOMINATOR;
    if remainder > 0 {
        Ok(quotient + 1)
    } else {
        Ok(quotient)
    }
}

fn calculate_effective_fee(
    env: &Env,
    source: &Address,
    asset: &Address,
    gross_amount: i128,
) -> Result<(u32, i128, i128), BridgeError> {
    let global_fee_bps = read_fee_bps(env);
    let tiered_fee_bps = get_tiered_fee_bps(env, source, asset, global_fee_bps);
    let effective_fee_bps = get_effective_fee_bps(env, asset, tiered_fee_bps);
    let fee = calculate_fee(gross_amount, effective_fee_bps)?;
    let net_amount = safe_math::safe_sub(gross_amount, fee)?;
    Ok((effective_fee_bps, fee, net_amount))
}

/// Splits `total_fee` across `weights` proportionally, rounding each share up
/// and giving any leftover to the last non-zero weight so the shares always
/// sum exactly to `total_fee`. Used by batch funding so that the fee is
/// computed on the batch aggregate and cannot be reduced by splitting entries.
fn allocate_fee(total_fee: i128, weights: &[i128]) -> Result<Vec<i128>, BridgeError> {
    let mut shares = Vec::with_capacity(weights.len());
    let mut weight_total: i128 = 0;
    for weight in weights.iter() {
        weight_total = safe_math::safe_add(weight_total, *weight)?;
    }
    let mut allocated: i128 = 0;
    let mut last_non_zero: Option<usize> = None;
    for (i, weight) in weights.iter().enumerate() {
        if *weight <= 0 || weight_total <= 0 {
            shares.push(0);
            continue;
        }
        let product = safe_math::safe_mul(total_fee, *weight)?;
        let quotient = safe_math::safe_div(product, weight_total)?;
        let remainder = product - quotient * weight_total;
        let share = if remainder > 0 { quotient + 1 } else { quotient };
        allocated = safe_math::safe_add(allocated, share)?;
        last_non_zero = Some(i);
        shares.push(share);
    }
    if let Some(i) = last_non_zero {
        let excess = allocated - total_fee;
        if excess > 0 {
            shares[i] -= excess;
        }
    }
    Ok(shares)
}

fn is_blocked(env: &Env, addr: &Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::Blocked(addr.clone()))
        .unwrap_or(false)
}

fn is_allowlisted(env: &Env, addr: &Address) -> bool {
    if let Some(expiry) = env.storage().persistent().get::<_, u64>(&DataKey::TimedAllowlisted(addr.clone())) {
        return env.ledger().timestamp() < expiry;
    }
    env.storage()
        .persistent()
        .get(&DataKey::Allowlisted(addr.clone()))
        .unwrap_or(false)
}

fn allowlist_mode(env: &Env) -> bool {
    read_config(env).allowlist_mode
}

fn set_allowlist_mode_flag(env: &Env, enabled: bool) {
    let mut config = read_config(env);
    config.allowlist_mode = enabled;
    save_config(env, &config);
}

fn check_access(env: &Env, target: &Address) -> Result<(), BridgeError> {
    if is_blocked(env, target) {
        return Err(BridgeError::AddressBlocked);
    }
    if allowlist_mode(env) && !is_allowlisted(env, target) {
        return Err(BridgeError::AddressNotAllowlisted);
    }
    Ok(())
}

/// Access check for the *source* side of a funding path.
///
/// The blocklist always gates sources. Allowlist mode gates sources too, so a
/// non-allowlisted account cannot move funds through the bridge while the
/// allowlist is enabled.
fn check_party_access(env: &Env, party: &Address) -> Result<(), BridgeError> {
    check_access(env, party)
}

// Issue #897: whitelists live in per-key persistent entries so that the cost of
// a membership check is independent of how many assets/pools are whitelisted.
// Enumeration is served by a paginated index (`*WhitelistIndex(i)`), and removal
// is O(1) via swap-and-pop on that index.

fn is_asset_whitelisted(env: &Env, asset: &Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::AssetWhitelistEntry(asset.clone()))
        .unwrap_or(false)
}

fn asset_whitelist_len(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::AssetWhitelistLen)
        .unwrap_or(0u32)
}

fn asset_whitelist_index(env: &Env, i: u32) -> Option<Address> {
    env.storage()
        .persistent()
        .get(&DataKey::AssetWhitelistIndex(i))
}

fn set_asset_whitelisted(env: &Env, asset: &Address, present: bool) -> bool {
    let was_present = is_asset_whitelisted(env, asset);
    if present && !was_present {
        let len = asset_whitelist_len(env);
        env.storage()
            .persistent()
            .set(&DataKey::AssetWhitelistEntry(asset.clone()), &true);
        env.storage()
            .persistent()
            .set(&DataKey::AssetWhitelistIndex(len), asset);
        env.storage()
            .instance()
            .set(&DataKey::AssetWhitelistLen, &(len + 1));
    } else if !present && was_present {
        env.storage()
            .persistent()
            .remove(&DataKey::AssetWhitelistEntry(asset.clone()));
        let len = asset_whitelist_len(env);
        let mut found: Option<u32> = None;
        for i in 0..len {
            if asset_whitelist_index(env, i).as_ref() == Some(asset) {
                found = Some(i);
                break;
            }
        }
        if let Some(i) = found {
            let last = len - 1;
            if i != last {
                if let Some(moved) = asset_whitelist_index(env, last) {
                    env.storage()
                        .persistent()
                        .set(&DataKey::AssetWhitelistIndex(i), &moved);
                }
            }
            env.storage()
                .persistent()
                .remove(&DataKey::AssetWhitelistIndex(last));
            env.storage()
                .instance()
                .set(&DataKey::AssetWhitelistLen, &last);
        }
    }
    was_present
}

fn check_asset_whitelisted(env: &Env, asset: &Address) -> Result<(), BridgeError> {
    if !is_asset_whitelisted(env, asset) {
        return Err(BridgeError::AssetNotWhitelisted);
    }
    Ok(())
}

// fund_c_address_with_swap must not invoke arbitrary caller-supplied pool
// addresses. Mirrors the asset whitelist pattern above.
fn is_pool_whitelisted(env: &Env, pool: &Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::PoolWhitelistEntry(pool.clone()))
        .unwrap_or(false)
}

fn pool_whitelist_len(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::PoolWhitelistLen)
        .unwrap_or(0u32)
}

fn pool_whitelist_index(env: &Env, i: u32) -> Option<Address> {
    env.storage()
        .persistent()
        .get(&DataKey::PoolWhitelistIndex(i))
}

fn set_pool_whitelisted(env: &Env, pool: &Address, present: bool) -> bool {
    let was_present = is_pool_whitelisted(env, pool);
    if present && !was_present {
        let len = pool_whitelist_len(env);
        env.storage()
            .persistent()
            .set(&DataKey::PoolWhitelistEntry(pool.clone()), &true);
        env.storage()
            .persistent()
            .set(&DataKey::PoolWhitelistIndex(len), pool);
        env.storage()
            .instance()
            .set(&DataKey::PoolWhitelistLen, &(len + 1));
    } else if !present && was_present {
        env.storage()
            .persistent()
            .remove(&DataKey::PoolWhitelistEntry(pool.clone()));
        let len = pool_whitelist_len(env);
        let mut found: Option<u32> = None;
        for i in 0..len {
            if pool_whitelist_index(env, i).as_ref() == Some(pool) {
                found = Some(i);
                break;
            }
        }
        if let Some(i) = found {
            let last = len - 1;
            if i != last {
                if let Some(moved) = pool_whitelist_index(env, last) {
                    env.storage()
                        .persistent()
                        .set(&DataKey::PoolWhitelistIndex(i), &moved);
                }
            }
            env.storage()
                .persistent()
                .remove(&DataKey::PoolWhitelistIndex(last));
            env.storage()
                .instance()
                .set(&DataKey::PoolWhitelistLen, &last);
        }
    }
    was_present
}

fn check_pool_whitelisted(env: &Env, pool: &Address) -> Result<(), BridgeError> {
    if !is_pool_whitelisted(env, pool) {
        return Err(BridgeError::PoolNotWhitelisted);
    }
    Ok(())
}

fn read_asset_counters(env: &Env, asset: &Address) -> AssetCounters {
    env.storage()
        .persistent()
        .get(&DataKey::AssetStats(asset.clone()))
        .unwrap_or(AssetCounters {
            accrued_fees: 0,
            total_bridged: 0,
            total_fees_collected: 0,
            locked_timelock: 0,
        })
}

fn decrement_locked_timelock(env: &Env, asset: &Address, amount: i128) -> Result<(), BridgeError> {
    let mut c = read_asset_counters(env, asset);
    c.locked_timelock = safe_math::safe_sub(c.locked_timelock, amount)?;
    save_asset_counters(env, asset, &c);
    Ok(())
}

fn save_asset_counters(env: &Env, asset: &Address, counters: &AssetCounters) {
    persist(env, &DataKey::AssetStats(asset.clone()), counters);
    track_known_asset(env, asset);
}

/// Records `asset` in the `KnownAssets` set the first time it is seen.
///
/// `emergency_migrate` iterates this set so assets that were removed from the
/// whitelist but still hold fees, timelocks or a cross-chain reserve are not
/// dropped from the migration snapshot.
fn track_known_asset(env: &Env, asset: &Address) {
    let mut known: Vec<Address> = env
        .storage()
        .instance()
        .get(&DataKey::KnownAssets)
        .unwrap_or_else(|| Vec::new(env));
    if !known.contains(asset.clone()) {
        known.push_back(asset.clone());
        env.storage().instance().set(&DataKey::KnownAssets, &known);
    }
}

fn read_known_assets(env: &Env) -> Vec<Address> {
    env.storage()
        .instance()
        .get(&DataKey::KnownAssets)
        .unwrap_or_else(|| Vec::new(env))
}

fn read_accrued_fees(env: &Env, asset: &Address) -> i128 {
    read_asset_counters(env, asset).accrued_fees
}

fn read_crosschain_reserve(env: &Env, asset: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::CrossChainReserve(asset.clone()))
        .unwrap_or(0)
}

/// Balance of `asset` held by the contract that is not ring-fenced for
/// accrued fees, timelocked deposits, or the cross-chain liquidity reserve.
fn reserved_balance(env: &Env, asset: &Address) -> Result<i128, BridgeError> {
    let balance = token::Client::new(env, asset).balance(&env.current_contract_address());
    let counters = read_asset_counters(env, asset);
    safe_math::safe_sub(
        safe_math::safe_sub(
            safe_math::safe_sub(balance, counters.accrued_fees)?,
            counters.locked_timelock,
        )?,
        read_crosschain_reserve(env, asset),
    )
}

/// Persist a hot entry and bump its TTL so it never expires under activity.
fn persist<V: IntoVal<Env, Val>>(env: &Env, key: &DataKey, value: &V) {
    env.storage().persistent().set(key, value);
    let max_ttl = read_max_persistent_ttl(env);
    env.storage()
        .persistent()
        .extend_ttl(key, max_ttl / 4, max_ttl);
}

fn write_crosschain_reserve(env: &Env, asset: &Address, amount: i128) {
    persist(env, &DataKey::CrossChainReserve(asset.clone()), &amount);
    track_known_asset(env, asset);
}

fn increment_crosschain_reserve(
    env: &Env,
    asset: &Address,
    amount: i128,
) -> Result<(), BridgeError> {
    let reserve = safe_math::safe_add(read_crosschain_reserve(env, asset), amount)?;
    write_crosschain_reserve(env, asset, reserve);
    Ok(())
}

fn decrement_crosschain_reserve(
    env: &Env,
    asset: &Address,
    amount: i128,
) -> Result<(), BridgeError> {
    let reserve = read_crosschain_reserve(env, asset);
    if amount > reserve {
        return Err(BridgeError::InsufficientCrossChainReserve);
    }
    write_crosschain_reserve(env, asset, safe_math::safe_sub(reserve, amount)?);
    Ok(())
}

fn decrement_accrued_fees(env: &Env, asset: &Address, amount: i128) -> Result<(), BridgeError> {
    let mut c = read_asset_counters(env, asset);
    c.accrued_fees = safe_math::safe_sub(c.accrued_fees, amount)?;
    save_asset_counters(env, asset, &c);
    Ok(())
}

fn read_total_bridged(env: &Env, asset: &Address) -> i128 {
    read_asset_counters(env, asset).total_bridged
}

fn read_total_fees_collected(env: &Env, asset: &Address) -> i128 {
    read_asset_counters(env, asset).total_fees_collected
}

/// Atomically update all three counters in a single storage read+write
fn update_asset_counters(
    env: &Env,
    asset: &Address,
    fees: i128,
    bridged: i128,
) -> Result<(), BridgeError> {
    update_asset_counters_split(env, asset, fees, fees, bridged)
}

fn update_asset_counters_split(
    env: &Env,
    asset: &Address,
    accrued_fees: i128,
    total_fees: i128,
    bridged: i128,
) -> Result<(), BridgeError> {
    let mut c = read_asset_counters(env, asset);
    c.accrued_fees = safe_math::safe_add(c.accrued_fees, accrued_fees)?;
    c.total_bridged = safe_math::safe_add(c.total_bridged, bridged)?;
    c.total_fees_collected = safe_math::safe_add(c.total_fees_collected, total_fees)?;
    save_asset_counters(env, asset, &c);
    Ok(())
}

fn read_nonce(env: &Env, caller: &Address) -> u64 {
    env.storage()
        .persistent()
        .get(&DataKey::Nonce(caller.clone()))
        .unwrap_or(0)
}

/// If `nonce` is `Some(n)`, verify it equals the caller's current nonce then increment.
/// If `None`, no check is performed (standard Stellar tx path — replay prevented by sequence number).
fn consume_nonce(env: &Env, caller: &Address, nonce: Option<u64>) -> Result<(), BridgeError> {
    if let Some(n) = nonce {
        let stored = read_nonce(env, caller);
        if n != stored {
            return Err(BridgeError::DuplicateNonce);
        }
        persist(env, &DataKey::Nonce(caller.clone()), &(stored + 1));
    }
    Ok(())
}

// --- Issue #95: Replay protection for Soroban authorization entries ---
//
// An "auth nonce" is a monotonically increasing u64 counter per source address.
// A caller commits to a specific nonce **and** a ledger-sequence window
// [valid_after_ledger, valid_before_ledger).  The contract:
//   1. Binds the nonce to the current contract ID (implicitly — stored under this
//      contract's own persistent storage, keyed by source address).
//   2. Checks that the current ledger sequence is within the caller-supplied window.
//   3. Advances the per-source counter, preventing replay in any future
//      transaction regardless of ledger sequence.
//   4. Emits `AuthUsed(source, nonce)` so off-chain indexers can track usage.

fn read_auth_nonce(env: &Env, source: &Address) -> u64 {
    env.storage()
        .persistent()
        .get(&DataKey::AuthNonce(source.clone()))
        .unwrap_or(0)
}

fn is_auth_nonce_used(env: &Env, source: &Address, nonce: u64) -> bool {
    // The counter is the single source of truth: every nonce below it has been
    // consumed, so no per-nonce entry needs to be stored.
    nonce < read_auth_nonce(env, source)
}

fn mark_auth_nonce_used(env: &Env, source: &Address, nonce: u64) -> Result<(), BridgeError> {
    // Advance the per-address counter so clients can always discover the next
    // expected nonce without scanning storage.
    let next = nonce.checked_add(1).ok_or(BridgeError::Overflow)?;
    env.storage()
        .persistent()
        .set(&DataKey::AuthNonce(source.clone()), &next);
    Ok(())
}

/// Validate and consume a Soroban authorization-entry nonce.
///
/// Parameters
/// - `source`              : address whose auth entry is being validated
/// - `nonce`              : caller-supplied next nonce (must not have been used before)
/// - `valid_after_ledger`  : inclusive lower bound on `env.ledger().sequence()`
/// - `valid_before_ledger` : exclusive upper bound on `env.ledger().sequence()`
///
/// On success the nonce is marked used and `AuthUsed(source, nonce)` is emitted.
fn consume_auth_nonce(
    env: &Env,
    source: &Address,
    nonce: u64,
    valid_after_ledger: u32,
    valid_before_ledger: u32,
) -> Result<(), BridgeError> {
    // 1. Ledger-sequence window check (guards against stale / premature replays)
    let seq = env.ledger().sequence();
    if seq < valid_after_ledger || seq >= valid_before_ledger {
        return Err(BridgeError::TransactionExpired);
    }

    // 2. Enforce monotonic sequencing. A nonce below the counter has already
    //    been consumed; a nonce above it skips ahead.
    let current = read_auth_nonce(env, source);
    // (`AuthNonceAlreadyUsed` is retired; both cases report `DuplicateNonce`.)
    if nonce != current {
        return Err(BridgeError::DuplicateNonce);
    }

    // 3. Mark as used by advancing the per-address counter
    mark_auth_nonce_used(env, source, nonce)?;

    // 4. Emit AuthUsed event for off-chain indexers
    env.events().publish(("AuthUsed", source.clone()), (nonce,));

    Ok(())
}

// --- Referral rate helpers ---

fn save_referral_rate(env: &Env, bps: u32) {
    env.storage().instance().set(&DataKey::ReferralRate, &bps);
}

fn read_referral_rate(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::ReferralRate)
        .unwrap_or(0)
}

// --- Cross-chain relayer registry ---

fn relayer_count(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::RelayerCount)
        .unwrap_or(0u32)
}

fn is_relayer(env: &Env, pubkey: &BytesN<32>) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::Relayer(pubkey.clone()))
        .unwrap_or(false)
}

/// Rejects 32-byte values that are not valid, non-weak Ed25519 public keys.
fn validate_pubkey(pubkey: &BytesN<32>) -> Result<(), BridgeError> {
    let verifying_key =
        VerifyingKey::from_bytes(&pubkey.to_array()).map_err(|_| BridgeError::InvalidPubkey)?;
    if verifying_key.is_weak() {
        return Err(BridgeError::InvalidPubkey);
    }
    Ok(())
}

fn add_relayer(env: &Env, pubkey: &BytesN<32>) -> Result<(), BridgeError> {
    validate_pubkey(pubkey)?;
    if !is_relayer(env, pubkey) {
        env.storage()
            .persistent()
            .set(&DataKey::Relayer(pubkey.clone()), &true);
        let mut relayers = read_relayer_set(env);
        relayers.push_back(pubkey.clone());
        env.storage()
            .instance()
            .set(&DataKey::RelayerSet, &relayers);
        env.storage()
            .instance()
            .set(&DataKey::RelayerCount, &(relayer_count(env) + 1));
    }
    Ok(())
}

fn read_relayer_set(env: &Env) -> Vec<BytesN<32>> {
    env.storage()
        .instance()
        .get(&DataKey::RelayerSet)
        .unwrap_or_else(|| Vec::new(env))
}

fn remove_relayer(env: &Env, pubkey: &BytesN<32>) {
    if is_relayer(env, pubkey) {
        env.storage()
            .persistent()
            .remove(&DataKey::Relayer(pubkey.clone()));
        let mut relayers = read_relayer_set(env);
        if let Some(index) = relayers.first_index_of(pubkey.clone()) {
            relayers.remove(index);
        }
        let count = relayers.len();
        env.storage()
            .instance()
            .set(&DataKey::RelayerSet, &relayers);
        env.storage()
            .instance()
            .set(&DataKey::RelayerCount, &count);
    }
}

// --- Meta-transaction signer registry ---
//
// `execute_meta_fund` authenticates purely via Ed25519 signature (no
// `require_auth`), so nothing inherently ties the supplied `pubkey` to
// `params.source`. This registry lets `source` bind the one pubkey it will
// accept meta-tx signatures from, via `register_meta_signer` (which itself
// requires `source.require_auth()` once, on-chain).

fn save_meta_signer(env: &Env, source: &Address, pubkey: &BytesN<32>) {
    let key = DataKey::MetaSigner(source.clone());
    env.storage().persistent().set(&key, pubkey);
    let max_ttl = read_max_persistent_ttl(env);
    env.storage()
        .persistent()
        .extend_ttl(&key, max_ttl / 4, max_ttl);
}

fn clear_meta_signer(env: &Env, source: &Address) {
    env.storage()
        .persistent()
        .remove(&DataKey::MetaSigner(source.clone()));
}

fn read_meta_signer(env: &Env, source: &Address) -> Option<BytesN<32>> {
    env.storage()
        .persistent()
        .get(&DataKey::MetaSigner(source.clone()))
}

fn relayer_threshold(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::RelayerThreshold)
        .unwrap_or(1u32)
}

fn save_relayer_threshold(env: &Env, threshold: u32) {
    env.storage()
        .instance()
        .set(&DataKey::RelayerThreshold, &threshold);
}

/// Derives the replay-protection nonce for a cross-chain event:
/// `sha256(chain_id_be4 || tx_hash)`.
///
/// `tx_hash` here is NOT required to be the raw on-chain transaction hash —
/// see the `tx_hash` parameter doc on [`OnboardingBridge::fund_c_address_crosschain`]
/// for why callers must pass a value unique per deposit *event*, not per
/// transaction.
fn derive_crosschain_nonce(env: &Env, chain_id: u32, tx_hash: &BytesN<32>) -> BytesN<32> {
    let mut preimage = soroban_sdk::Bytes::new(env);
    preimage.extend_from_array(&chain_id.to_be_bytes());
    preimage.append(&tx_hash.clone().into());
    env.crypto().sha256(&preimage).into()
}

fn is_nonce_used(env: &Env, nonce: &BytesN<32>) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::CrossChainNonce(nonce.clone()))
        .unwrap_or(false)
}

fn mark_nonce_used(env: &Env, nonce: &BytesN<32>) {
    env.storage()
        .persistent()
        .set(&DataKey::CrossChainNonce(nonce.clone()), &true);
}

// --- Daily limit helpers ---

fn save_source_daily_limit(env: &Env, source: &Address, asset: &Address, limit: i128) {
    env.storage().persistent().set(
        &DataKey::SourceDailyLimit(source.clone(), asset.clone()),
        &limit,
    );
}

fn read_source_daily_limit(env: &Env, source: &Address, asset: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::SourceDailyLimit(source.clone(), asset.clone()))
        .unwrap_or(0)
}

// Issue #1163: global per-asset daily outflow cap. Tracked independently of
// the per-source limit/usage above — both are checked and both are updated
// on every call, so a fresh or sybil source address (no `SourceDailyLimit`
// entry) is still bounded by this contract-wide ceiling. Kept at the same
// "0 means unlimited" convention as the per-source limit for consistency.

fn save_asset_daily_limit(env: &Env, asset: &Address, limit: i128) {
    env.storage()
        .persistent()
        .set(&DataKey::AssetDailyLimit(asset.clone()), &limit);
}

fn read_asset_daily_limit(env: &Env, asset: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::AssetDailyLimit(asset.clone()))
        .unwrap_or(0)
}

/// Length of one rolling-window bucket, in seconds.
const DAILY_WINDOW_BUCKET_SECS: u64 = 3_600;

/// Number of hourly buckets that make up the rolling 24-hour window.
const DAILY_WINDOW_BUCKETS: u64 = 24;

/// Index of the hourly bucket containing `timestamp`.
fn current_day(env: &Env) -> u64 {
    env.ledger().timestamp() / DAILY_WINDOW_BUCKET_SECS
}

/// Sums the usage recorded in the rolling 24-hour window ending at the current
/// hourly bucket. At most [`DAILY_WINDOW_BUCKETS`] buckets are read, so the
/// per-call cost stays bounded regardless of how long the pair has been active.
fn rolling_window_usage(env: &Env, source: &Address, asset: &Address, bucket: u64) -> i128 {
    let mut total: i128 = 0;
    let first = bucket.saturating_sub(DAILY_WINDOW_BUCKETS - 1);
    for b in first..=bucket {
        let key = DataKey::DailyUsage(source.clone(), asset.clone(), b);
        let used: i128 = env.storage().temporary().get(&key).unwrap_or(0);
        total = total.saturating_add(used);
    }
    total
}

/// Sums the global per-asset usage recorded in the rolling 24-hour window
/// ending at the current hourly bucket, across every source. Mirrors
/// [`rolling_window_usage`] but keyed by asset alone.
fn asset_rolling_window_usage(env: &Env, asset: &Address, bucket: u64) -> i128 {
    let mut total: i128 = 0;
    let first = bucket.saturating_sub(DAILY_WINDOW_BUCKETS - 1);
    for b in first..=bucket {
        let key = DataKey::AssetDailyUsage(asset.clone(), b);
        let used: i128 = env.storage().temporary().get(&key).unwrap_or(0);
        total = total.saturating_add(used);
    }
    total
}

/// Enforces the rolling 24-hour daily limit for `(source, asset)` *and* the
/// global per-asset cap (issue #1163), recording `amount` against both the
/// per-source and the per-asset current hourly bucket.
///
/// Usage is recorded even when no limit is configured (`limit == 0`), so a
/// limit set later in the window immediately accounts for volume already
/// bridged. The extra writes are bounded (two buckets per call) and are
/// pruned implicitly: buckets older than the window are never read again.
fn check_daily_limit(
    env: &Env,
    source: &Address,
    asset: &Address,
    amount: i128,
) -> Result<(), BridgeError> {
    let limit = read_source_daily_limit(env, source, asset);
    let bucket = current_day(env);
    let key = DataKey::DailyUsage(source.clone(), asset.clone(), bucket);
    let used: i128 = env.storage().temporary().get(&key).unwrap_or(0);
    let updated = safe_math::safe_add(used, amount)?;
    if limit != 0 {
        let window_used = rolling_window_usage(env, source, asset, bucket);
        let projected = safe_math::safe_add(window_used, amount)?;
        if projected > limit {
            return Err(BridgeError::DailyLimitExceeded);
        }
    }

    let asset_limit = read_asset_daily_limit(env, asset);
    let asset_key = DataKey::AssetDailyUsage(asset.clone(), bucket);
    let asset_used: i128 = env.storage().temporary().get(&asset_key).unwrap_or(0);
    let asset_updated = safe_math::safe_add(asset_used, amount)?;
    if asset_limit != 0 {
        let asset_window_used = asset_rolling_window_usage(env, asset, bucket);
        let asset_projected = safe_math::safe_add(asset_window_used, amount)?;
        if asset_projected > asset_limit {
            return Err(BridgeError::DailyLimitExceeded);
        }
    }

    // Both counters are independent and both must be updated — the global
    // counter would otherwise under-count outflow that the per-source branch
    // above already allowed through.
    env.storage().temporary().set(&key, &updated);
    env.storage().temporary().set(&asset_key, &asset_updated);
    // Temporary entries are not auto-extended; keep the counters alive for
    // the remainder of the day (plus a margin) so they expire once the day
    // rolls over.
    env.storage()
        .temporary()
        .extend_ttl(&key, DAILY_USAGE_TTL_LEDGERS, DAILY_USAGE_TTL_LEDGERS);
    env.storage().temporary().extend_ttl(
        &asset_key,
        DAILY_USAGE_TTL_LEDGERS,
        DAILY_USAGE_TTL_LEDGERS,
    );
    Ok(())
}

// --- Cross-chain payout cap helpers (issue #1165) ---
//
// fund_c_address_crosschain has no source address to key a per-source daily
// limit by (it credits a target based on relayer attestations, not a
// bridge-initiated withdrawal), so its only historical bound was the reserve
// balance itself: any quorum of relayer signatures could drain an entire
// asset's reserve in one call. These two caps close that gap. Unlike every
// other limit in this contract, an unset (`0`) cap here is fail-closed
// (rejected with `CrosschainLimitNotConfigured`), not "unlimited" — defaulting
// to unlimited would just reproduce the same "admin forgot to configure it"
// failure mode this issue exists to fix, for the single highest-severity path
// in the contract. This intentionally does NOT add a time-delay/timelock for
// large payouts; that is a further defense-in-depth measure (a queue/claim
// step) that is a larger architectural change and is not implemented here.

fn save_crosschain_max_per_event(env: &Env, asset: &Address, max_amount: i128) {
    env.storage()
        .persistent()
        .set(&DataKey::CrosschainMaxPerEvent(asset.clone()), &max_amount);
}

fn read_crosschain_max_per_event(env: &Env, asset: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::CrosschainMaxPerEvent(asset.clone()))
        .unwrap_or(0)
}

fn save_crosschain_daily_limit(env: &Env, asset: &Address, limit: i128) {
    env.storage()
        .persistent()
        .set(&DataKey::CrosschainDailyLimit(asset.clone()), &limit);
}

fn read_crosschain_daily_limit(env: &Env, asset: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::CrosschainDailyLimit(asset.clone()))
        .unwrap_or(0)
}

/// Sums cross-chain payout usage recorded in the rolling 24-hour window
/// ending at `bucket`, mirroring [`rolling_window_usage`]'s bucketing scheme.
fn crosschain_rolling_window_usage(env: &Env, asset: &Address, bucket: u64) -> i128 {
    let mut total: i128 = 0;
    let first = bucket.saturating_sub(DAILY_WINDOW_BUCKETS - 1);
    for b in first..=bucket {
        let key = DataKey::CrosschainDailyUsage(asset.clone(), b);
        let used: i128 = env.storage().temporary().get(&key).unwrap_or(0);
        total = total.saturating_add(used);
    }
    total
}

/// Enforces both the per-event and rolling 24-hour daily cross-chain payout
/// caps for `asset`, and records `amount` against the current hourly bucket.
/// Fail-closed: either cap being unset (`0`) rejects the call rather than
/// treating it as unlimited.
fn check_crosschain_payout_limits(
    env: &Env,
    asset: &Address,
    amount: i128,
) -> Result<(), BridgeError> {
    let max_per_event = read_crosschain_max_per_event(env, asset);
    if max_per_event == 0 {
        return Err(BridgeError::CrosschainLimitNotConfigured);
    }
    if amount > max_per_event {
        return Err(BridgeError::CrosschainMaxPerEventExceeded);
    }

    let daily_limit = read_crosschain_daily_limit(env, asset);
    if daily_limit == 0 {
        return Err(BridgeError::CrosschainLimitNotConfigured);
    }
    let bucket = current_day(env);
    let key = DataKey::CrosschainDailyUsage(asset.clone(), bucket);
    let used: i128 = env.storage().temporary().get(&key).unwrap_or(0);
    let updated = safe_math::safe_add(used, amount)?;
    let window_used = crosschain_rolling_window_usage(env, asset, bucket);
    let projected = safe_math::safe_add(window_used, amount)?;
    if projected > daily_limit {
        return Err(BridgeError::CrosschainDailyLimitExceeded);
    }
    env.storage().temporary().set(&key, &updated);
    env.storage()
        .temporary()
        .extend_ttl(&key, DAILY_USAGE_TTL_LEDGERS, DAILY_USAGE_TTL_LEDGERS);
    Ok(())
}

// --- Asset fee cap helpers ---

fn save_asset_fee_cap(env: &Env, asset: &Address, max_fee_bps: u32) {
    let key = DataKey::AssetFeeCap(asset.clone());
    env.storage().persistent().set(&key, &max_fee_bps);
    let max_ttl = read_max_persistent_ttl(env);
    env.storage().persistent().extend_ttl(&key, max_ttl / 4, max_ttl);
}

fn read_asset_fee_cap(env: &Env, asset: &Address) -> u32 {
    env.storage()
        .persistent()
        .get(&DataKey::AssetFeeCap(asset.clone()))
        .unwrap_or(MAX_FEE_BPS)
}

#[inline(always)]
fn get_effective_fee_bps(env: &Env, asset: &Address, global_fee_bps: u32) -> u32 {
    if global_fee_bps == 0 {
        return 0;
    }
    let cap = read_asset_fee_cap(env, asset);
    apply_fee_holiday(env, global_fee_bps.min(cap))
}

// --- Fee tier helpers ---

fn save_fee_tiers(env: &Env, tiers: &Vec<FeeTier>) {
    env.storage().instance().set(&DataKey::FeeTiers, tiers);
}

fn read_fee_tiers(env: &Env) -> Option<Vec<FeeTier>> {
    env.storage().instance().get(&DataKey::FeeTiers)
}

fn read_source_bridged_volume(env: &Env, source: &Address, asset: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::SourceBridgedVolume(source.clone(), asset.clone()))
        .unwrap_or(0)
}

fn increment_source_bridged_volume(
    env: &Env,
    source: &Address,
    asset: &Address,
    amount: i128,
) -> Result<(), BridgeError> {
    let current = read_source_bridged_volume(env, source, asset);
    let updated = safe_math::safe_add(current, amount)?;
    persist(
        env,
        &DataKey::SourceBridgedVolume(source.clone(), asset.clone()),
        &updated,
    );
    Ok(())
}

fn get_tiered_fee_bps(env: &Env, source: &Address, asset: &Address, fallback_bps: u32) -> u32 {
    if let Some(tiers) = read_fee_tiers(env) {
        let volume = read_source_bridged_volume(env, source, asset);
        for i in 0..tiers.len() {
            let tier = tiers.get(i).unwrap();
            if volume >= tier.min_volume && volume <= tier.max_volume {
                return fallback_bps.min(tier.fee_bps);
            }
        }
    }
    fallback_bps
}

fn find_current_tier(env: &Env, source: &Address, asset: &Address) -> Option<FeeTier> {
    if let Some(tiers) = read_fee_tiers(env) {
        let volume = read_source_bridged_volume(env, source, asset);
        for i in 0..tiers.len() {
            let tier = tiers.get(i).unwrap();
            if volume >= tier.min_volume && volume <= tier.max_volume {
                return Some(tier);
            }
        }
    }
    None
}

// --- Loyalty token helpers ---

fn save_loyalty_token(env: &Env, token: &Address) {
    env.storage().instance().set(&DataKey::LoyaltyToken, token);
}

fn read_loyalty_token(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::LoyaltyToken)
}

fn save_loyalty_amount_per_fund(env: &Env, amount: &i128) {
    env.storage()
        .instance()
        .set(&DataKey::LoyaltyAmountPerFund, amount);
}

fn read_loyalty_amount_per_fund(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::LoyaltyAmountPerFund)
        .unwrap_or(0)
}

fn save_loyalty_reward_bps(env: &Env, bps: &u32) {
    env.storage()
        .instance()
        .set(&DataKey::LoyaltyRewardBps, bps);
}

fn read_loyalty_reward_bps(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::LoyaltyRewardBps)
        .unwrap_or(0)
}

fn save_loyalty_min_qualifying_amount(env: &Env, amount: &i128) {
    env.storage()
        .instance()
        .set(&DataKey::LoyaltyMinQualifyingAmount, amount);
}

fn read_loyalty_min_qualifying_amount(env: &Env) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::LoyaltyMinQualifyingAmount)
        .unwrap_or(0)
}

// Loyalty minting policy: every funding path that pulls tokens from a
// caller-controlled `source` and delivers them to a `target` mints loyalty
// tokens to the funder (`source`), matching the advertised "general funding
// incentive". This covers: `fund_c_address`, `batch_fund_c_address` (once per
// call, not per recipient), `fund_c_address_with_referral`,
// `fund_c_address_with_swap`, `reveal_fund`, and `execute_meta_fund`.
// `fund_c_address_timelocked` mints at deposit time (when `source` is known
// and authorises the call) rather than at `claim_timelocked` time, since the
// claim is authorised by `target`, not `source`, and minting once at deposit
// avoids ambiguity about which ledger a delayed claim should credit.
// `fund_c_address_crosschain` has no on-chain `source` (funds originate on a
// different chain and are attested by relayers), so the reward is minted to
// `target`, the only address party to that call.
/// Mints (transfers) the configured loyalty reward to `recipient`, unless the
/// contract's loyalty-token reserve is insufficient.
///
/// The reward is proportional to the amount actually bridged (issue #1080):
/// `floor(floor(bridged_amount * reward_bps / 10_000) * multiplier_bps / 10_000)`.
/// An unset multiplier is 10_000 (1x). `bridged_amount` is the net
/// amount delivered to the target. Self-funding (`source == target`) never
/// earns a reward, and amounts below the configured minimum qualifying amount
/// are not rewarded, so 1-stroop self-funding loops cannot farm the reserve.
///
/// The contract's loyalty-token balance, less any accrued fees, timelocked
/// deposits, and cross-chain liquidity reserve for that asset, is checked
/// before attempting the transfer. If the available reserve is depleted,
/// minting is skipped and a `LoyaltyMintSkipped` event is emitted instead of
/// letting the underlying token transfer trap.
///
/// The transfer itself is attempted with `try_transfer`: if the loyalty token
/// rejects the transfer (e.g. a failing or panicking token implementation), the
/// error is swallowed and a `LoyaltyMintFailed` event is emitted, so the
/// surrounding funding call still succeeds.
fn mint_loyalty_tokens(env: &Env, recipient: &Address, asset: &Address, bridged_amount: i128) {
    if let Some(loyalty_token) = read_loyalty_token(env) {
        let reward_bps = read_loyalty_reward_bps(env);
        if reward_bps == 0 || bridged_amount < read_loyalty_min_qualifying_amount(env) {
            return;
        }
        let base_amount = match calculate_fee(bridged_amount, reward_bps) {
            Ok(amount) => amount,
            Err(_) => return,
        };
        let amount = match base_amount.checked_mul(loyalty_multiplier(env, recipient, asset) as i128) {
            Some(value) => value / FEE_DENOMINATOR,
            None => return,
        };
        if amount > 0 {
            let token_client = token::Client::new(env, &loyalty_token);
            let contract_addr = env.current_contract_address();
            let reserve = reserved_balance(env, &loyalty_token).unwrap_or(0);
            if reserve < amount {
                env.events()
                    .publish(("LoyaltyMintSkipped", recipient.clone()), (amount, reserve));
                return;
            }
            if token_client
                .try_transfer(&contract_addr, recipient, &amount)
                .is_err()
            {
                env.events()
                    .publish(("LoyaltyMintFailed", recipient.clone()), amount);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Loyalty tier selection
// ---------------------------------------------------------------------------

fn loyalty_multiplier(env: &Env, recipient: &Address, asset: &Address) -> u32 {
    let multipliers: Vec<u32> = env.storage().instance().get(&DataKey::TierRewardMultipliers)
        .unwrap_or_else(|| Vec::new(env));
    if let Some(tiers) = read_fee_tiers(env) {
        let volume = read_source_bridged_volume(env, recipient, asset);
        for i in 0..tiers.len() {
            let tier = tiers.get(i).unwrap();
            if volume >= tier.min_volume && volume <= tier.max_volume {
                return multipliers.get(i).unwrap_or(10_000);
            }
        }
    }
    10_000
}

fn next_commitment_id(env: &Env) -> u64 {
    let id: u64 = env
        .storage()
        .instance()
        .get(&DataKey::CommitmentId)
        .unwrap_or(0u64);
    env.storage()
        .instance()
        .set(&DataKey::CommitmentId, &(id + 1));
    id
}

fn save_commitment(env: &Env, id: u64, entry: &CommitmentEntry) {
    if entry.revealed {
        remove_owner_index(env, false, id);
        env.storage().persistent().remove(&DataKey::CommitmentDelay(id));
    }
    else { add_owner_index(env, false, &entry.source, id); }
    env.storage()
        .persistent()
        .set(&DataKey::Commitment(id), entry);
    extend_persistent_key(env, &DataKey::Commitment(id), read_max_persistent_ttl(env));
}

fn read_commitment(env: &Env, id: u64) -> Option<CommitmentEntry> {
    env.storage().persistent().get(&DataKey::Commitment(id))
}

pub(crate) fn append_address_to_bytes(env: &Env, preimage: &mut Bytes, address: &Address) {
    let address_string = address.to_string();
    let length = address_string.len() as usize;
    let mut buffer = [0u8; MAX_STRKEY_LEN];
    address_string.copy_into_slice(&mut buffer[..length]);
    preimage.append(&Bytes::from_slice(env, &buffer[..length]));
}

/// Stable receipt identifier for a funding call. The preimage is deliberately
/// fixed-width for numeric fields so clients can reproduce it byte-for-byte.
fn funding_receipt_id(
    env: &Env,
    source: &Address,
    target: &Address,
    amount: i128,
    nonce: Option<u64>,
) -> BytesN<32> {
    let mut preimage = Bytes::from_slice(env, b"onboarding_bridge_receipt_v1");
    preimage.append(&Bytes::from_slice(env, &env.ledger().sequence().to_be_bytes()));
    append_address_to_bytes(env, &mut preimage, source);
    append_address_to_bytes(env, &mut preimage, target);
    preimage.append(&Bytes::from_slice(env, &amount.to_be_bytes()));
    preimage.append(&Bytes::from_slice(env, &nonce.unwrap_or(0).to_be_bytes()));
    env.crypto().sha256(&preimage).into()
}

// ---------------------------------------------------------------------------
// Overflow-safe arithmetic (issue #26)
// ---------------------------------------------------------------------------

mod safe_math {
    use super::BridgeError;

    #[inline(always)]
    pub fn safe_add(a: i128, b: i128) -> Result<i128, BridgeError> {
        a.checked_add(b).ok_or(BridgeError::Overflow)
    }

    #[inline(always)]
    pub fn safe_sub(a: i128, b: i128) -> Result<i128, BridgeError> {
        a.checked_sub(b).ok_or(BridgeError::Overflow)
    }

    #[inline(always)]
    pub fn safe_mul(a: i128, b: i128) -> Result<i128, BridgeError> {
        a.checked_mul(b).ok_or(BridgeError::Overflow)
    }

    #[inline(always)]
    pub fn safe_div(a: i128, b: i128) -> Result<i128, BridgeError> {
        a.checked_div(b).ok_or(BridgeError::Overflow)
    }
}

struct ReentrancyGuard {
    env: Env,
}

impl ReentrancyGuard {
    fn enter(env: &Env) -> Result<Self, BridgeError> {
        let entered: bool = env
            .storage()
            .instance()
            .get(&DataKey::Entered)
            .unwrap_or(false);
        if entered {
            return Err(BridgeError::Reentrant);
        }
        env.storage().instance().set(&DataKey::Entered, &true);
        Ok(Self { env: env.clone() })
    }
}

impl Drop for ReentrancyGuard {
    fn drop(&mut self) {
        self.env.storage().instance().remove(&DataKey::Entered);
    }
}

#[contract]
pub struct OnboardingBridge;

#[contractimpl]
impl OnboardingBridge {
    // -----------------------------------------------------------------------
    // Lifecycle
    // -----------------------------------------------------------------------

    /// Contract constructor. Runs atomically with deployment so the instance
    /// can never be created uninitialised.
    ///
    /// Delegates to [`Self::initialize_inner`] with the same argument order as
    /// the deploy tooling (`scripts/deploy.ts`).
    pub fn __constructor(
        env: Env,
        admin: Address,
        fee_collector: Address,
        fee_bps: u32,
        nonce: Option<u64>,
        wasm_hash: BytesN<32>,
    ) -> Result<(), BridgeError> {
        Self::initialize_inner(env, admin, fee_collector, fee_bps, nonce, wasm_hash)
    }

    /// Initialises the bridge contract. Must be called exactly once before any
    /// other function.
    ///
    /// Sets the admin, fee collector, and initial fee rate, then marks the
    /// contract as initialised and extends the instance TTL.
    ///
    /// # Arguments
    ///
    /// * `admin` (`Address`) — Address that will hold administrative privileges.
    ///   Must authorise this call.
    /// * `fee_collector` (`Address`) — Address entitled to call `withdraw_fees`.
    /// * `fee_bps` (`u32`) — Initial fee in basis points. Must be ≤ 1 000 (10 %).
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///   Pass `None` to skip nonce enforcement.
    ///
    /// # Authorization
    ///
    /// Requires `admin.require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::AlreadyInitialized`] — Contract has already been initialised.
    /// * [`BridgeError::FeeTooHigh`] — `fee_bps` exceeds 1 000.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` does not match the stored value.
    ///
    /// # Events
    ///
    /// * `("Initialized", admin, fee_collector)` — data: `(fee_bps,)`
    ///
    /// # Security Considerations
    ///
    /// This function is the single gate that prevents double-initialisation.
    /// The check is performed before `require_auth` so that the initialised flag
    /// is always respected regardless of authorisation state. Deploy and call
    /// `initialize` atomically (e.g. in the same transaction) to prevent
    /// front-running by a third party who could set themselves as admin.
    ///
    /// # Examples
    ///
    /// ```rust,no_run
    /// // bridge.initialize(&admin, &fee_collector, &50u32, &None);
    /// // assert_eq!(bridge.query_fee_bps(), 50u32);
    /// ```
    pub fn initialize(
        env: Env,
        admin: Address,
        fee_collector: Address,
        fee_bps: u32,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        let wasm_hash = BytesN::from_array(&env, &[0u8; 32]);
        Self::initialize_inner(env, admin, fee_collector, fee_bps, nonce, wasm_hash)
    }

    /// Initializes the bridge and records the hash of the deployed WASM.
    ///
    /// Deploy tooling must pass the SHA-256 hash of the exact WASM artifact
    /// used to create this contract. The value becomes the `old_hash` in the
    /// first `ContractUpgraded` event.
    pub fn initialize_with_wasm_hash(
        env: Env,
        admin: Address,
        fee_collector: Address,
        fee_bps: u32,
        nonce: Option<u64>,
        wasm_hash: BytesN<32>,
    ) -> Result<(), BridgeError> {
        Self::initialize_inner(env, admin, fee_collector, fee_bps, nonce, wasm_hash)
    }

    fn initialize_inner(
        env: Env,
        admin: Address,
        fee_collector: Address,
        fee_bps: u32,
        nonce: Option<u64>,
        wasm_hash: BytesN<32>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        if read_initialized(&env) {
            return Err(BridgeError::AlreadyInitialized);
        }
        if fee_bps > MAX_FEE_BPS {
            return Err(BridgeError::FeeTooHigh);
        }
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        save_bridge_config(
            &env,
            &BridgeConfigData {
                admin: admin.clone(),
                fee_collector: fee_collector.clone(),
                fee_bps,
                paused: false,
                allowlist_mode: false,
            },
        );
        save_current_wasm_hash(&env, &wasm_hash);
        mark_initialized(&env);
        extend_instance_ttl(&env);
        env.events().publish(
            ("Initialized", admin.clone(), fee_collector.clone()),
            (fee_bps,),
        );
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Core bridging
    // -----------------------------------------------------------------------

    /// Funds a C-address with tokens from a source account.
    ///
    /// Transfers `amount` from `source` into the contract, deducts the
    /// effective fee, then forwards the net amount to `target`.  The effective
    /// fee is the minimum of the global fee rate, the per-asset cap, and any
    /// volume-based tier that applies to `source`.
    ///
    /// If a loyalty token has been configured, the contract mints a loyalty
    /// reward to `source` after the transfer.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The account providing the tokens. Must authorise.
    /// * `target` (`Address`) — The C-address receiving the net amount.
    /// * `asset` (`Address`) — The whitelisted token contract address.
    /// * `amount` (`i128`) — Gross amount to transfer. Must be > 0.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for `source`.
    /// * `deadline` (`Option<u64>`) — Optional Unix timestamp (seconds) after
    ///   which the call is rejected. Pass `None` for no expiry.
    ///
    /// # Authorization
    ///
    /// Requires `source.require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::TransactionExpired`] — `deadline` is in the past.
    /// * [`BridgeError::InvalidAmount`] — `amount` ≤ 0.
    /// * [`BridgeError::AddressBlocked`] — `target` is on the blocklist.
    /// * [`BridgeError::AddressNotAllowlisted`] — Allowlist mode is on and
    ///   `target` is not allowlisted.
    /// * [`BridgeError::AssetNotWhitelisted`] — `asset` has not been added.
    /// * [`BridgeError::DailyLimitExceeded`] — Transfer would exceed `source`'s
    ///   rolling 24-hour limit for this asset.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("CAddressFunded", asset, source, target)` — data: `(amount, fee)`
    ///
    /// # Security Considerations
    ///
    /// Access checks (`check_access`) are evaluated before `require_auth` so
    /// that blocked/non-allowlisted targets are rejected without consuming the
    /// caller's authorization budget. The fee is rounded up (ceil), so any
    /// positive amount with a non-zero fee rate pays at least 1 unit.
    ///
    /// # Examples
    ///
    /// ```rust,no_run
    /// // Fund 500 stroops to `target` with no deadline or nonce:
    /// // bridge.fund_c_address(&source, &target, &usdc, &500i128, &None, &None);
    /// ```
    pub fn fund_c_address(
        env: Env,
        source: Address,
        target: Address,
        asset: Address,
        amount: i128,
        nonce: Option<u64>,
        deadline: Option<u64>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_paused(&env)?;

        if let Some(dl) = deadline {
            if env.ledger().timestamp() > dl {
                return Err(BridgeError::TransactionExpired);
            }
        }
        if amount <= 0 || amount < read_asset_minimum_amount(&env, &asset) {
            return Err(BridgeError::InvalidAmount);
        }

        check_access(&env, &target)?;
        check_party_access(&env, &source)?;
        check_asset_whitelisted(&env, &asset)?;
        check_daily_limit(&env, &source, &asset, amount)?;

        source.require_auth();
        consume_nonce(&env, &source, nonce)?;

        let (_, fee, net_amount) = calculate_effective_fee(&env, &source, &asset, amount)?;

        let token_client = token::Client::new(&env, &asset);
        let contract_addr = env.current_contract_address();
        token_client.transfer(&source, &contract_addr, &amount);
        if net_amount > 0 {
            token_client.transfer(&contract_addr, &target, &net_amount);
        }

        update_asset_counters(&env, &asset, fee, net_amount)?;
        increment_user_deposit(&env, &source, &asset, amount)?;
        increment_source_bridged_volume(&env, &source, &asset, amount)?;
        extend_instance_ttl(&env);
        if source != target {
            mint_loyalty_tokens(&env, &source, &asset, net_amount);
        }

        env.events()
            .publish(("CAddressFunded", asset, source, target), (amount, fee));
        let receipt_id = funding_receipt_id(&env, &source, &target, amount, nonce);
        env.events().publish(("Receipt",), receipt_id);

        Ok(())
    }

    /// Funds multiple C-addresses in a single transaction from one source account.
    ///
    /// Pulls `sum(amounts)` from `source` in one token transfer, then iterates
    /// over each `(target, amount)` pair. Blocked or non-allowlisted targets are
    /// **skipped** (their amount is refunded to `source`) rather than aborting
    /// the entire batch. A single `BatchCompleted` event summarises successes
    /// and failures at the end.
    ///
    /// Each entry is transferred and evented separately, even when several
    /// entries share the same target address. The fee is computed per entry.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The account providing all tokens. Must authorise.
    /// * `targets` (`Vec<Address>`) — Ordered list of recipient C-addresses.
    /// * `amounts` (`Vec<i128>`) — Gross amount for each recipient. Must be the
    ///   same length as `targets`. Every element must be > 0.
    /// * `asset` (`Address`) — The whitelisted token contract address.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for `source`.
    /// * `deadline` (`Option<u64>`) — Optional Unix timestamp cutoff.
    ///
    /// # Authorization
    ///
    /// Requires `source.require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::BatchTooLarge`] — `targets.len()` exceeds `MAX_BATCH_SIZE` (100).
    /// * [`BridgeError::TransactionExpired`] — `deadline` is in the past.
    /// * [`BridgeError::MismatchedArrays`] — `targets.len() != amounts.len()`.
    /// * [`BridgeError::AssetNotWhitelisted`] — `asset` has not been added.
    /// * [`BridgeError::InvalidAmount`] — Any element of `amounts` is ≤ 0 or below
    ///   the configured minimum transfer amount.
    /// * [`BridgeError::DailyLimitExceeded`] — The aggregate batch amount would
    ///   exceed `source`'s daily limit for this asset.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("CAddressFunded", asset, source, target)` — Emitted per successful entry;
    ///   data: `(amount, fee)`.
    /// * `("BatchTransferFailed", source, target)` — Emitted per skipped entry;
    ///   data: `(amount, "access_denied")`.
    /// * `("BatchCompleted", source)` — Emitted once at the end;
    ///   data: `(num_success, num_failures)`.
    ///
    /// # Security Considerations
    ///
    /// The full batch total is pulled from `source` upfront. If any entries are
    /// blocked, those amounts are returned to `source` at the end of execution.
    /// The validation loop that checks for zero/negative amounts runs before
    /// the initial token pull, so no tokens are moved on validation failures.
    /// The fee is computed once on the aggregate of the deliverable entries and
    /// then split proportionally (rounding each share up), so splitting a
    /// payment into many small entries cannot reduce the total fee.
    ///
    /// # Examples
    ///
    /// ```rust,no_run
    /// // let targets = Vec::from_array(&env, [addr1, addr2]);
    /// // let amounts = Vec::from_array(&env, [1000i128, 500i128]);
    /// // bridge.batch_fund_c_address(&source, &targets, &amounts, &usdc, &None, &None);
    /// ```
    pub fn batch_fund_c_address(
        env: Env,
        source: Address,
        targets: Vec<Address>,
        amounts: Vec<i128>,
        asset: Address,
        nonce: Option<u64>,
        deadline: Option<u64>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_paused(&env)?;

        if targets.len() > MAX_BATCH_SIZE {
            return Err(BridgeError::BatchTooLarge);
        }
        // #594: reject empty batches — a zero-length call transfers nothing but
        // would still emit BatchCompleted and mint loyalty rewards.
        if targets.is_empty() {
            return Err(BridgeError::InvalidAmount);
        }
        if let Some(dl) = deadline {
            if env.ledger().timestamp() > dl {
                return Err(BridgeError::TransactionExpired);
            }
        }
        if targets.len() != amounts.len() {
            return Err(BridgeError::MismatchedArrays);
        }

        check_party_access(&env, &source)?;
        check_asset_whitelisted(&env, &asset)?;

        // Validate every amount before any tokens move.
        let minimum_amount = read_asset_minimum_amount(&env, &asset);
        let mut total: i128 = 0;
        for amount in amounts.iter() {
            if amount <= 0 || amount < minimum_amount {
                return Err(BridgeError::InvalidAmount);
            }
            total = safe_math::safe_add(total, amount)?;
        }

        // Only entries that can actually be delivered consume daily-limit
        // capacity and source volume. Blocked entries are refunded below.
        let mut successful_total: i128 = 0;
        for i in 0..targets.len() {
            let target = targets.get(i).unwrap();
            if check_access(&env, &target).is_ok() {
                successful_total = safe_math::safe_add(successful_total, amounts.get(i).unwrap())?;
            }
        }
        // Issue #1080: self-funding entries never earn loyalty rewards.
        let mut rewardable_total: i128 = 0;
        check_daily_limit(&env, &source, &asset, successful_total)?;

        source.require_auth();
        consume_nonce(&env, &source, nonce)?;

        let token_client = token::Client::new(&env, &asset);
        let contract_addr = env.current_contract_address();
        token_client.transfer(&source, &contract_addr, &total);

        let global_fee_bps = read_fee_bps(&env);
        let tiered_fee_bps = get_tiered_fee_bps(&env, &source, &asset, global_fee_bps);
        let effective_fee_bps = get_effective_fee_bps(&env, &asset, tiered_fee_bps);

        let mut num_success: u32 = 0;
        let mut num_failures: u32 = 0;
        let mut refund_total: i128 = 0;

        // #1079: compute the fee on the aggregate of the entries that will
        // actually be delivered, then split it proportionally. Charging per
        // entry would let a caller split a payment into many tiny entries and
        // pay (almost) no fee.
        let mut fee_weights: Vec<i128> = Vec::new(&env);
        for i in 0..targets.len() {
            let target = targets.get(i).unwrap();
            let amount = amounts.get(i).unwrap();
            if check_access(&env, &target).is_err() {
                fee_weights.push_back(0);
            } else {
                fee_weights.push_back(amount);
            }
        }
        let batch_fee = calculate_fee(successful_total, effective_fee_bps)?;
        let mut weights: Vec<i128> = Vec::new(&env);
        for weight in fee_weights.iter() {
            weights.push_back(weight);
        }
        let fee_shares = allocate_fee(batch_fee, &weights)?;

        for i in 0..targets.len() {
            let target = targets.get(i).unwrap();
            let amount = amounts.get(i).unwrap();
            if check_access(&env, &target).is_err() {
                num_failures += 1;
                refund_total = safe_math::safe_add(refund_total, amount)?;
                env.events().publish(
                    ("BatchTransferFailed", source.clone(), target.clone()),
                    (amount, soroban_sdk::Symbol::new(&env, "access_denied")),
                );
                continue;
            }

            let fee = fee_shares.get(i).unwrap();
            let net_amount = safe_math::safe_sub(amount, fee)?;

            if net_amount > 0 {
                token_client.transfer(&contract_addr, &target, &net_amount);
            }
            update_asset_counters(&env, &asset, fee, net_amount)?;
            if source != target {
                rewardable_total = safe_math::safe_add(rewardable_total, net_amount)?;
            }

            num_success += 1;
            env.events().publish(
                (
                    "CAddressFunded",
                    asset.clone(),
                    source.clone(),
                    target.clone(),
                ),
                (amount, fee),
            );
        }

        if refund_total > 0 {
            token_client.transfer(&contract_addr, &source, &refund_total);
        }

        increment_user_deposit(&env, &source, &asset, successful_total)?;
        increment_source_bridged_volume(&env, &source, &asset, successful_total)?;
        extend_instance_ttl(&env);
        // #593: only reward loyalty when at least one transfer succeeded;
        // minting when every entry was blocked/refunded hands out free rewards.
        if num_success > 0 {
            mint_loyalty_tokens(&env, &source, &asset, rewardable_total);
        }

        env.events()
            .publish(("BatchCompleted", source), (num_success, num_failures));

        Ok(())
    }

    // -----------------------------------------------------------------------
    // Fee configuration
    // -----------------------------------------------------------------------

    /// Applies supported admin configuration changes atomically with one nonce.
    /// All operations are validated before any state is written; each change
    /// emits the same event as its standalone setter.
    pub fn admin_batch(
        env: Env,
        operations: Vec<AdminBatchOp>,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        if operations.len() > MAX_BATCH_SIZE {
            return Err(BridgeError::BatchTooLarge);
        }
        for operation in operations.iter() {
            match operation {
                AdminBatchOp::SetFeeBps(value) if value > MAX_FEE_BPS => {
                    return Err(BridgeError::FeeTooHigh)
                }
                AdminBatchOp::SetMaxWithdrawPerTx(value)
                | AdminBatchOp::SetMaxWithdrawPerWindow(value)
                | AdminBatchOp::SetMinimumAmount(value)
                    if value < 0 => return Err(BridgeError::InvalidAmount),
                _ => {}
            }
        }
        consume_nonce(&env, &admin, nonce)?;
        for operation in operations.iter() {
            match operation {
                AdminBatchOp::SetFeeBps(value) => {
                    let old = read_fee_bps(&env);
                    save_fee_bps(&env, &value);
                    env.events().publish(("FeeBpsChanged", old, value), (admin.clone(),));
                }
                AdminBatchOp::SetMaxWithdrawPerTx(value) => {
                    let old = read_max_withdraw_per_tx(&env);
                    save_max_withdraw_per_tx(&env, value);
                    env.events().publish(("MaxWithdrawPerTxChanged", old, value), (admin.clone(),));
                }
                AdminBatchOp::SetMaxWithdrawPerWindow(value) => {
                    let old = read_max_withdraw_per_window(&env);
                    save_max_withdraw_per_window(&env, value);
                    env.events().publish(("MaxWithdrawPerWindowChanged", old, value), (admin.clone(),));
                }
                AdminBatchOp::SetMinimumAmount(value) => {
                    let old = read_minimum_amount(&env);
                    save_minimum_amount(&env, &value);
                    env.events().publish(("MinimumAmountChanged", old, value), (admin.clone(),));
                }
                AdminBatchOp::SetAllowlistMode(value) => {
                    let old = allowlist_mode(&env);
                    set_allowlist_mode_flag(&env, value);
                    env.events().publish(("AllowlistModeChanged", old, value), (admin.clone(),));
                }
            }
        }
        extend_instance_ttl(&env);
        Ok(())
    }

    /// Updates the global fee rate in basis points.
    ///
    /// The new rate applies to all subsequent `fund_c_address` and
    /// `batch_fund_c_address` calls. Per-asset caps and volume tiers further
    /// constrain the effective rate downward.
    ///
    /// # Arguments
    ///
    /// * `new_fee_bps` (`u32`) — New fee rate. Must be ≤ 1 000 (10 %).
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::FeeTooHigh`] — `new_fee_bps` exceeds 1 000.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("FeeBpsChanged", old_fee_bps, new_fee_bps)` — data: `(admin,)`
    ///
    /// # Examples
    ///
    /// ```rust,no_run
    /// // bridge.set_fee_bps(&200u32, &None); // set to 2 %
    /// // assert_eq!(bridge.query_fee_bps(), 200u32);
    /// ```
    pub fn set_fee_bps(env: Env, new_fee_bps: u32, nonce: Option<u64>) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        check_not_paused(&env)?;
        if new_fee_bps > MAX_FEE_BPS {
            return Err(BridgeError::FeeTooHigh);
        }

        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;

        let old_fee_bps = read_fee_bps(&env);
        save_fee_bps(&env, &new_fee_bps);
        extend_instance_ttl(&env);

        env.events()
            .publish(("FeeBpsChanged", old_fee_bps, new_fee_bps), (admin,));

        Ok(())
    }

    /// Discount the effective fee during [start, end). 10,000 bps is fee-free.
    /// One scheduled window is supported; clear it explicitly before replacement.
    pub fn set_fee_holiday(env: Env, start: u64, end: u64, discount_bps: u32) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        if start >= end || end <= env.ledger().timestamp() {
            return Err(BridgeError::InvalidReleaseTime);
        }
        if discount_bps > 10_000 { return Err(BridgeError::FeeTooHigh); }
        let previous: Option<(u64, u64, u32)> = env.storage().instance().get(&DataKey::FeeHoliday);
        if let Some((_, old_end, _)) = previous {
            if old_end > env.ledger().timestamp() { return Err(BridgeError::Unauthorized); }
        }
        env.storage().instance().set(&DataKey::FeeHoliday, &(start, end, discount_bps));
        extend_instance_ttl(&env);
        env.events().publish(("FeeHolidaySet",), (admin, start, end, discount_bps));
        Ok(())
    }

    pub fn clear_fee_holiday(env: Env) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        env.storage().instance().remove(&DataKey::FeeHoliday);
        extend_instance_ttl(&env);
        env.events().publish(("FeeHolidayCleared",), (admin,));
        Ok(())
    }

    pub fn query_fee_holiday(env: Env) -> Option<(u64, u64, u32)> {
        env.storage().instance().get(&DataKey::FeeHoliday)
    }

    /// Sets a maximum daily transfer limit for a specific `(source, asset)` pair.
    ///
    /// Once set, any `fund_c_address` call from `source` using `asset` that
    /// would push the cumulative volume of the trailing 24 hours past
    /// `limit_amount` is rejected. Set `limit_amount` to `0` to disable the
    /// limit entirely.
    ///
    /// The window is rolling, not calendar-based: usage is recorded in hourly
    /// buckets and a call is measured against the current bucket plus the 23
    /// preceding ones. A source therefore cannot move twice its limit within
    /// seconds by straddling a UTC midnight boundary.
    ///
    /// Usage is recorded even while no limit is configured, so setting a limit
    /// mid-window immediately counts volume already bridged in the trailing
    /// 24 hours.
    ///
    /// # Which amount counts
    ///
    /// * `fund_c_address` — the gross amount pulled from `source`.
    /// * `fund_c_address_with_swap` — two limits are enforced: the gross
    ///   `source_amount` against the `(source, source_asset)` limit, and the
    ///   gross `received_amount` produced by the swap (before the fee is
    ///   deducted) against the `(source, target_asset)` limit. Net-of-fee
    ///   amounts are never used, so a `target_asset` limit cannot be bypassed
    ///   by swapping into it.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The address whose daily throughput is being capped.
    /// * `asset` (`Address`) — The asset the limit applies to.
    /// * `limit_amount` (`i128`) — Maximum gross tokens allowed in any rolling
    ///   24-hour window (hourly buckets of 3 600 seconds). Use `0` to disable.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Examples
    ///
    /// ```rust,no_run
    /// // Allow user to move at most 10 000 USDC per day:
    /// // bridge.set_source_daily_limit(&user, &usdc, &10_000i128, &None);
    /// ```
    pub fn set_source_daily_limit(
        env: Env,
        source: Address,
        asset: Address,
        limit_amount: i128,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        if limit_amount < 0 {
            return Err(BridgeError::InvalidAmount);
        }
        check_asset_whitelisted(&env, &asset)?;

        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;

        let old_limit = read_source_daily_limit(&env, &source, &asset);
        save_source_daily_limit(&env, &source, &asset, limit_amount);
        extend_instance_ttl(&env);
        env.events().publish(
            ("SourceDailyLimitChanged", old_limit, limit_amount),
            (admin, source, asset),
        );

        Ok(())
    }

    /// Sets the maximum gross `amount` a single `fund_c_address_crosschain`
    /// call may pay out for `asset`.
    ///
    /// Issue #1165: this path has no source address to bound with
    /// `set_source_daily_limit`, so it previously had no limit beyond the
    /// reserve balance. Unlike that limit, `0`/unset here is **not**
    /// "unlimited" — `fund_c_address_crosschain` rejects every call for an
    /// asset that has no cap configured ([`BridgeError::CrosschainLimitNotConfigured`]).
    /// Use `cap_amount` of at least `1` to opt the asset in.
    ///
    /// # Arguments
    ///
    /// * `asset` (`Address`) — The asset the cap applies to.
    /// * `cap_amount` (`i128`) — Maximum gross amount per call. Must be positive.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::InvalidAmount`] — `cap_amount` ≤ 0.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("CrosschainMaxPerEventChanged", old_cap, cap_amount)` — data: `(admin, asset)`
    pub fn set_crosschain_max_per_event(
        env: Env,
        asset: Address,
        cap_amount: i128,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        if cap_amount <= 0 {
            return Err(BridgeError::InvalidAmount);
        }
        check_asset_whitelisted(&env, &asset)?;

        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;

        let old_cap = read_crosschain_max_per_event(&env, &asset);
        save_crosschain_max_per_event(&env, &asset, cap_amount);
        extend_instance_ttl(&env);
        env.events().publish(
            ("CrosschainMaxPerEventChanged", old_cap, cap_amount),
            (admin, asset),
        );

        Ok(())
    }

    /// Returns the configured per-event cross-chain payout cap for `asset`
    /// (`0` if none is configured, in which case `fund_c_address_crosschain`
    /// rejects every call for this asset).
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_crosschain_max_per_event(env: Env, asset: Address) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        Ok(read_crosschain_max_per_event(&env, &asset))
    }

    /// Sets the maximum aggregate `asset` volume `fund_c_address_crosschain`
    /// may pay out across all calls in any rolling 24-hour window (hourly
    /// buckets of 3 600 seconds, mirroring `set_source_daily_limit`).
    ///
    /// Issue #1165: like [`Self::set_crosschain_max_per_event`], `0`/unset
    /// here is fail-closed, not "unlimited" — see
    /// [`BridgeError::CrosschainLimitNotConfigured`].
    ///
    /// # Arguments
    ///
    /// * `asset` (`Address`) — The asset the cap applies to.
    /// * `limit_amount` (`i128`) — Maximum aggregate gross amount per rolling
    ///   24-hour window. Must be positive.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::InvalidAmount`] — `limit_amount` ≤ 0.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("CrosschainDailyLimitChanged", old_limit, limit_amount)` — data: `(admin, asset)`
    pub fn set_crosschain_daily_limit(
        env: Env,
        asset: Address,
        limit_amount: i128,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        if limit_amount <= 0 {
            return Err(BridgeError::InvalidAmount);
        }
        check_asset_whitelisted(&env, &asset)?;

        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;

        let old_limit = read_crosschain_daily_limit(&env, &asset);
        save_crosschain_daily_limit(&env, &asset, limit_amount);
        extend_instance_ttl(&env);
        env.events().publish(
            ("CrosschainDailyLimitChanged", old_limit, limit_amount),
            (admin, asset),
        );

        Ok(())
    }

    /// Returns the configured rolling 24-hour cross-chain payout cap for
    /// `asset` (`0` if none is configured, in which case
    /// `fund_c_address_crosschain` rejects every call for this asset).
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_crosschain_daily_limit(env: Env, asset: Address) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        Ok(read_crosschain_daily_limit(&env, &asset))
    }

    /// Returns the daily transfer limit for a `(source, asset)` pair.
    ///
    /// Returns `0` if no limit has been configured, meaning transfers are
    /// unrestricted for that pair.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The address to query.
    /// * `asset` (`Address`) — The asset to query.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_source_daily_limit(
        env: Env,
        source: Address,
        asset: Address,
    ) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        Ok(read_source_daily_limit(&env, &source, &asset))
    }

    /// Sets (or clears) the GLOBAL per-asset daily outflow cap (issue #1163).
    ///
    /// This is enforced in addition to, not instead of, any per-source limit
    /// configured via [`Self::set_source_daily_limit`]: both must pass for a
    /// transfer to succeed. Unlike the per-source limit, this cap applies to
    /// every source address moving `asset` through this contract, including
    /// one with no per-source entry at all — the control operators need to
    /// bound total exposure without first knowing every source address in
    /// advance.
    ///
    /// # Arguments
    ///
    /// * `asset` (`Address`) — The asset the global cap applies to.
    /// * `limit_amount` (`i128`) — Maximum gross tokens of `asset` allowed
    ///   through this contract (summed across all sources) in any rolling
    ///   24-hour window. Use `0` to disable.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    pub fn set_asset_daily_limit(
        env: Env,
        asset: Address,
        limit_amount: i128,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        if limit_amount < 0 {
            return Err(BridgeError::InvalidAmount);
        }
        check_asset_whitelisted(&env, &asset)?;

        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;

        let old_limit = read_asset_daily_limit(&env, &asset);
        save_asset_daily_limit(&env, &asset, limit_amount);
        extend_instance_ttl(&env);
        env.events().publish(
            ("AssetDailyLimitChanged", old_limit, limit_amount),
            (admin, asset),
        );

        Ok(())
    }

    /// Returns the GLOBAL per-asset daily transfer limit (issue #1163).
    ///
    /// Returns `0` if no global cap has been configured, meaning transfers
    /// of `asset` are unrestricted at the contract-wide level (per-source
    /// limits, if any, still apply independently).
    ///
    /// # Arguments
    ///
    /// * `asset` (`Address`) — The asset to query.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_asset_daily_limit(env: Env, asset: Address) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        Ok(read_asset_daily_limit(&env, &asset))
    }

    /// Returns the cumulative gross amount `source` has deposited in `asset`
    /// across every funding path (`fund_c_address`, `batch_fund_c_address`,
    /// `fund_c_address_with_referral`, `fund_c_address_timelocked`,
    /// `reveal_fund`, and the meta-transaction funding path).
    ///
    /// Returns `0` if `source` has never funded with `asset`.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The depositing address to query.
    /// * `asset` (`Address`) — The asset to query.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_user_deposit(env: Env, source: Address, asset: Address) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        Ok(env
            .storage()
            .persistent()
            .get(&DataKey::UserDeposit(source, asset))
            .unwrap_or(0))
    }

    /// Sets a per-asset maximum fee cap in basis points.
    ///
    /// The effective fee for `asset` is `min(global_fee_bps, cap)`.
    /// Useful for stablecoins or high-value assets where the global rate
    /// would otherwise be too aggressive.
    ///
    /// # Arguments
    ///
    /// * `asset` (`Address`) — The token contract whose fee is being capped.
    /// * `max_fee_bps` (`u32`) — Cap in basis points. Must be ≤ 1 000.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::FeeTooHigh`] — `max_fee_bps` exceeds 1 000.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("AssetFeeCapChanged", old_fee_cap, max_fee_bps)` — data:
    ///   `(admin, asset)`
    ///
    /// # Examples
    ///
    /// ```rust,no_run
    /// // Cap USDC fees at 0.5 % regardless of global rate:
    /// // bridge.set_asset_fee_cap(&usdc, &50u32, &None);
    /// ```
    pub fn set_asset_fee_cap(
        env: Env,
        asset: Address,
        max_fee_bps: u32,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        if max_fee_bps > MAX_FEE_BPS {
            return Err(BridgeError::FeeTooHigh);
        }

        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;

        let old_fee_cap = read_asset_fee_cap(&env, &asset);
        save_asset_fee_cap(&env, &asset, max_fee_bps);
        extend_instance_ttl(&env);
        env.events().publish(
            ("AssetFeeCapChanged", old_fee_cap, max_fee_bps),
            (admin, asset),
        );

        Ok(())
    }

    /// Returns the fee cap configured for `asset`.
    ///
    /// Returns the contract-wide `MAX_FEE_BPS` (1 000) if no cap has been set,
    /// meaning the global rate applies uncapped.
    ///
    /// # Arguments
    ///
    /// * `asset` (`Address`) — The token contract to query.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_asset_fee_cap(env: Env, asset: Address) -> Result<u32, BridgeError> {
        check_initialized(&env)?;
        Ok(read_asset_fee_cap(&env, &asset))
    }

    /// Changes the address that is entitled to call `withdraw_fees`.
    ///
    /// # Arguments
    ///
    /// * `new_fee_collector` (`Address`) — Replacement fee collector.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()` **and** the new fee
    /// collector's `require_auth()` in the same call (atomic two-party
    /// handoff), so the incoming collector proves it controls its key.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("FeeCollectorTransferred", old_collector, new_fee_collector)` — data: `()`
    ///   (same event as the two-step `accept_fee_collector` path)
    ///
    /// # Examples
    ///
    /// ```rust,no_run
    /// // bridge.set_fee_collector(&new_collector, &None);
    /// // assert_eq!(bridge.query_fee_collector(), new_collector);
    /// ```
    pub fn set_fee_collector(
        env: Env,
        new_fee_collector: Address,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_paused(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        // Atomic two-party handoff: the incoming collector must prove it
        // controls its key in the same call, so a typo cannot strand the role.
        new_fee_collector.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        extend_instance_ttl(&env);
        let old_collector = read_fee_collector(&env);
        save_fee_collector(&env, &new_fee_collector);
        let mut config = read_bridge_config(&env);
        config.fee_collector = new_fee_collector.clone();
        save_bridge_config(&env, &config);
        // Issue #1093: drop any stale pending handoff so it cannot override
        // the collector set here.
        if read_pending_fee_collector(&env).is_some() {
            remove_pending_fee_collector(&env);
            env.events()
                .publish(("FeeCollectorTransferCancelled",), (admin.clone(),));
        }
        env.events().publish(
            ("FeeCollectorTransferred", old_collector, new_fee_collector),
            (),
        );
        Ok(())
    }

    /// Proposes a fee-collector handoff that must be accepted by `new_collector`.
    ///
    /// This two-step path is preferred over `set_fee_collector` for normal
    /// operations because it proves the proposed collector controls the key
    /// before the role is moved.
    pub fn propose_new_fee_collector(
        env: Env,
        new_collector: Address,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        extend_instance_ttl(&env);
        save_pending_fee_collector(&env, &new_collector);
        save_pending_fee_collector_proposer(&env, &admin);
        env.events()
            .publish(("FeeCollectorTransferProposed", admin, new_collector), ());
        Ok(())
    }

    /// Accepts a pending fee-collector handoff.
    pub fn accept_fee_collector(env: Env) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let pending = read_pending_fee_collector(&env).ok_or(BridgeError::Unauthorized)?;
        if env.ledger().sequence() >= pending.expires_after_ledger {
            return Err(BridgeError::PendingTransferExpired);
        }
        pending.address.require_auth();
        // Issue #1093: a proposal made by a previous admin must not be honoured.
        if read_pending_fee_collector_proposer(&env) != Some(read_admin(&env)) {
            remove_pending_fee_collector(&env);
            return Err(BridgeError::Unauthorized);
        }
        extend_instance_ttl(&env);
        let old_collector = read_fee_collector(&env);
        save_fee_collector(&env, &pending.address);
        remove_pending_fee_collector(&env);
        env.events().publish(
            ("FeeCollectorTransferred", old_collector, pending.address),
            (),
        );
        Ok(())
    }

    /// Returns the pending fee-collector proposal, including its expiry ledger.
    pub fn query_pending_fee_collector(env: Env) -> Option<PendingTransfer> {
        read_pending_fee_collector(&env)
    }

    /// Changes the admin in a single call.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()` **and** the new admin's
    /// `require_auth()` in the same call (atomic two-party handoff), so the
    /// incoming admin proves it controls its key.
    ///
    /// # Events
    ///
    /// * `("AdminTransferred", old_admin, new_admin)` — data: `()`
    ///   (same event as the two-step `accept_admin` path)
    pub fn set_admin(env: Env, new_admin: Address, nonce: Option<u64>) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_paused(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        // Atomic two-party handoff: the incoming admin must prove it controls
        // its key in the same call, so a typo cannot strand the role.
        new_admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        extend_instance_ttl(&env);
        save_admin(&env, &new_admin);
        let mut config = read_bridge_config(&env);
        config.admin = new_admin.clone();
        save_bridge_config(&env, &config);
        // Issue #1093: drop any stale pending handoff so it cannot override
        // the admin set here.
        if read_pending_admin(&env).is_some() {
            remove_pending_admin(&env);
            env.events()
                .publish(("AdminTransferCancelled",), (admin.clone(),));
        }
        env.events()
            .publish(("AdminTransferred", admin, new_admin), ());
        Ok(())
    }

    /// Proposes an admin handoff that must be accepted by `new_admin`.
    ///
    /// This two-step path is preferred over `set_admin` for normal operations
    /// because it prevents accidentally transferring control to an unusable key.
    pub fn propose_new_admin(
        env: Env,
        new_admin: Address,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        extend_instance_ttl(&env);
        save_pending_admin(&env, &new_admin);
        save_pending_admin_proposer(&env, &admin);
        env.events()
            .publish(("AdminProposed", admin, new_admin), ());
        Ok(())
    }

    /// Accepts a pending admin handoff.
    pub fn accept_admin(env: Env) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let pending = read_pending_admin(&env).ok_or(BridgeError::Unauthorized)?;
        if env.ledger().sequence() >= pending.expires_after_ledger {
            return Err(BridgeError::PendingTransferExpired);
        }
        pending.address.require_auth();
        // Issue #1093: a proposal made by a previous admin must not be honoured.
        if read_pending_admin_proposer(&env) != Some(read_admin(&env)) {
            remove_pending_admin(&env);
            return Err(BridgeError::Unauthorized);
        }
        extend_instance_ttl(&env);
        let old_admin = read_admin(&env);
        save_admin(&env, &pending.address);
        remove_pending_admin(&env);
        env.events()
            .publish(("AdminTransferred", old_admin, pending.address), ());
        Ok(())
    }

    /// Returns the pending admin proposal, including its expiry ledger.
    pub fn query_pending_admin(env: Env) -> Option<PendingTransfer> {
        read_pending_admin(&env)
    }

    /// Returns `true` once the contract has been emergency-migrated and is
    /// therefore deactivated.
    pub fn query_is_deactivated(env: Env) -> bool {
        is_deactivated(&env)
    }

    /// Returns the address the contract was emergency-migrated to, if any.
    pub fn query_migrated_to(env: Env) -> Option<Address> {
        read_migrated_to(&env)
    }

    /// Cancels a pending admin handoff.
    pub fn clear_pending_admin(env: Env, nonce: Option<u64>) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        read_pending_admin(&env).ok_or(BridgeError::Unauthorized)?;
        remove_pending_admin(&env);
        extend_instance_ttl(&env);
        env.events().publish(("AdminTransferCancelled",), (admin,));
        Ok(())
    }

    /// Cancels a pending fee-collector handoff.
    pub fn clear_pending_fee_collector(env: Env, nonce: Option<u64>) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        read_pending_fee_collector(&env).ok_or(BridgeError::Unauthorized)?;
        remove_pending_fee_collector(&env);
        extend_instance_ttl(&env);
        env.events()
            .publish(("FeeCollectorTransferCancelled",), (admin,));
        Ok(())
    }

    pub fn set_minimum_amount(
        env: Env,
        amount: i128,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        if amount < 0 {
            return Err(BridgeError::InvalidAmount);
        }
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        let old_amount = read_minimum_amount(&env);
        save_minimum_amount(&env, &amount);
        extend_instance_ttl(&env);
        env.events()
            .publish(("MinimumAmountChanged", old_amount, amount), (admin,));
        Ok(())
    }

    /// Returns the configured minimum transfer amount.
    ///
    /// Returns the value last stored by `set_minimum_amount`, or `0` (no
    /// minimum) if it has never been called. The minimum is enforced by
    /// `fund_c_address`, which rejects amounts below it with
    /// [`BridgeError::InvalidAmount`].
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_minimum_amount(env: Env) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        Ok(read_minimum_amount(&env))
    }

    /// Set or clear the minimum funding amount for one asset.
    ///
    /// When `amount` is `None`, the override is removed and all funding paths
    /// fall back to the global minimum set by `set_minimum_amount`.
    pub fn set_asset_minimum_amount(
        env: Env,
        asset: Address,
        amount: Option<i128>,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        if let Some(value) = amount {
            if value < 0 {
                return Err(BridgeError::InvalidAmount);
            }
        }

        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        let old_amount = read_asset_minimum_amount(&env, &asset);
        save_asset_minimum_amount(&env, &asset, amount);
        let new_amount = read_asset_minimum_amount(&env, &asset);
        extend_instance_ttl(&env);
        env.events().publish(
            ("AssetMinimumAmountChanged", asset),
            (admin, old_amount, new_amount),
        );
        Ok(())
    }

    /// Return the effective minimum for `asset`, including the global fallback.
    pub fn query_asset_minimum_amount(env: Env, asset: Address) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        Ok(read_asset_minimum_amount(&env, &asset))
    }

    /// Withdraws accrued protocol fees to the fee collector.
    ///
    /// Transfers `amount` of `asset` from the contract to the fee collector and
    /// decrements the on-chain accrued-fees counter.
    ///
    /// # Arguments
    ///
    /// * `asset` (`Address`) — The token contract whose accrued fees are being withdrawn.
    /// * `amount` (`i128`) — Amount to withdraw. Must be > 0 and ≤ accrued balance.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the fee collector.
    ///
    /// # Authorization
    ///
    /// Requires the current fee collector's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::InvalidAmount`] — `amount` ≤ 0.
    /// * [`BridgeError::InsufficientReclaimable`] — `amount` exceeds the
    ///   accrued fee balance for `asset`.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    /// * [`BridgeError::WithdrawExceedsLimit`] — `amount` exceeds the per-call
    ///   cap set by `set_max_withdraw_per_tx`, or the sum of withdrawals for
    ///   `asset` inside the rolling 24 h window would exceed the cap set by
    ///   `set_max_withdraw_per_window`. A cap of `0` disables that check.
    ///
    /// # Events
    ///
    /// * `("FeesWithdrawn", fee_collector)` — data: `(amount, asset)`
    ///
    /// # Security Considerations
    ///
    /// Only the fee collector may call this function. Accrued fees are tracked
    /// separately from the contract's token balance, so this function can never
    /// withdraw tokens that were sent to the contract for other purposes (use
    /// `reclaim_tokens` for that).
    ///
    /// # Examples
    ///
    /// ```rust,no_run
    /// // Withdraw all 5 accrued fee tokens:
    /// // bridge.withdraw_fees(&usdc, &5i128, &None);
    /// ```
    pub fn withdraw_fees(
        env: Env,
        asset: Address,
        amount: i128,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        check_recovery_allowed(&env)?;

        // Only the current fee collector may withdraw accrued fees.
        let fee_collector = read_fee_collector(&env);
        fee_collector.require_auth();
        consume_high_risk_approval(&env, HighRiskAction::Withdraw(asset.clone(), amount, nonce))?;
        consume_nonce(&env, &fee_collector, nonce)?;

        if amount <= 0 {
            return Err(BridgeError::InvalidAmount);
        }
        let max_withdraw_per_tx = read_max_withdraw_per_tx(&env);
        if max_withdraw_per_tx != 0 && amount > max_withdraw_per_tx {
            return Err(BridgeError::WithdrawExceedsLimit);
        }

        let accrued = read_accrued_fees(&env, &asset);
        if amount > accrued {
            return Err(BridgeError::InsufficientReclaimable);
        }

        // Rolling-window cap: a compromised fee collector can otherwise drain
        // the accrued balance in a burst of individually-legal withdrawals.
        let max_withdraw_per_window = read_max_withdraw_per_window(&env);
        let (window_start, window_used) = read_withdraw_window_usage(&env, &asset);
        if max_withdraw_per_window != 0 {
            let window_total = safe_math::safe_add(window_used, amount)?;
            if window_total > max_withdraw_per_window {
                return Err(BridgeError::WithdrawExceedsLimit);
            }
        }

        // Transfer the tokens to the fee collector, then decrement the accrued
        // fee counter so it always tracks the fee collector's entitlement.
        let token_client = token::Client::new(&env, &asset);
        token_client.transfer(&env.current_contract_address(), &fee_collector, &amount);
        decrement_accrued_fees(&env, &asset, amount)?;
        save_withdraw_window_usage(
            &env,
            &asset,
            window_start,
            safe_math::safe_add(window_used, amount)?,
        );

        env.events()
            .publish(("FeesWithdrawn", fee_collector.clone()), (amount, asset));

        extend_instance_ttl(&env);
        Ok(())
    }

    pub fn set_max_withdraw_per_tx(
        env: Env,
        amount: i128,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        if amount < 0 {
            return Err(BridgeError::InvalidAmount);
        }
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        let old_amount = read_max_withdraw_per_tx(&env);
        save_max_withdraw_per_tx(&env, amount);
        extend_instance_ttl(&env);
        env.events()
            .publish(("MaxWithdrawPerTxChanged", old_amount, amount), (admin,));
        Ok(())
    }

    pub fn query_max_withdraw_per_tx(env: Env) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        Ok(read_max_withdraw_per_tx(&env))
    }

    /// Sets the maximum total fee withdrawal per asset over a rolling 24 h window.
    ///
    /// Unlike `set_max_withdraw_per_tx`, which only caps a single call, this
    /// bounds the sum of all `withdraw_fees` calls for one asset inside a
    /// rolling 24 h window, so a compromised fee
    /// collector cannot drain accrued fees in a burst of small withdrawals.
    /// `0` disables the window cap.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::InvalidAmount`] — `amount` < 0.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("MaxWithdrawPerWindowChanged", old_amount, amount)` — data: `(admin,)`
    pub fn set_max_withdraw_per_window(
        env: Env,
        amount: i128,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        if amount < 0 {
            return Err(BridgeError::InvalidAmount);
        }
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        let old_amount = read_max_withdraw_per_window(&env);
        save_max_withdraw_per_window(&env, amount);
        extend_instance_ttl(&env);
        env.events().publish(
            ("MaxWithdrawPerWindowChanged", old_amount, amount),
            (admin,),
        );
        Ok(())
    }

    /// Returns the rolling-window withdrawal cap, or `0` when disabled.
    pub fn query_max_withdraw_per_window(env: Env) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        Ok(read_max_withdraw_per_window(&env))
    }

    pub fn query_fee_bps(env: Env) -> Result<u32, BridgeError> {
        check_initialized(&env)?;
        Ok(read_fee_bps(&env))
    }

    /// Sets the referral fee rate as a share of the protocol fee.
    ///
    /// When `fund_c_address_with_referral` is called with a referrer, the
    /// referrer receives `fee × referral_rate / 10_000` of the protocol fee,
    /// and the remainder accrues to the contract.
    ///
    /// # Arguments
    ///
    /// * `bps` (`u32`) — Referral share in basis points relative to the fee
    ///   (0–10 000). E.g. `2000` means the referrer gets 20 % of the fee.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::FeeTooHigh`] — `bps` exceeds 10 000.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("ReferralRateChanged", old_bps, new_bps)` — data: `(admin,)`
    pub fn set_referral_rate(env: Env, bps: u32, nonce: Option<u64>) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        if bps > FEE_DENOMINATOR as u32 {
            return Err(BridgeError::FeeTooHigh);
        }
        extend_instance_ttl(&env);
        let old_bps = read_referral_rate(&env);
        save_referral_rate(&env, bps);
        env.events()
            .publish(("ReferralRateChanged", old_bps, bps), (admin,));
        Ok(())
    }

    /// Returns the current referral rate in basis points.
    ///
    /// Returns `0` (no referral split) if `set_referral_rate` has never been called.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_referral_rate(env: Env) -> Result<u32, BridgeError> {
        check_initialized(&env)?;
        Ok(read_referral_rate(&env))
    }

    /// Set a partner's share of the fee, capped at 10,000 basis points.
    pub fn register_referrer(env: Env, referrer: Address, bps: u32) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        if bps > FEE_DENOMINATOR as u32 {
            return Err(BridgeError::FeeTooHigh);
        }
        let key = DataKey::ReferrerRate(referrer.clone());
        env.storage().persistent().set(&key, &bps);
        extend_persistent_key(&env, &key, MAX_ALLOWED_TTL);
        extend_instance_ttl(&env);
        env.events().publish(("ReferrerRegistered", referrer), (admin, bps));
        Ok(())
    }

    pub fn query_referral_earnings(env: Env, referrer: Address, asset: Address) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        let key = DataKey::ReferralEarnings(referrer, asset);
        let value = env.storage().persistent().get(&key).unwrap_or(0);
        if env.storage().persistent().has(&key) {
            extend_persistent_key(&env, &key, MAX_ALLOWED_TTL);
        }
        Ok(value)
    }

    /// Funds a C-address with an optional referrer that receives a share of the fee.
    ///
    /// Behaves identically to `fund_c_address` except that when `referrer` is
    /// `Some(addr)`, the referral portion of the protocol fee is transferred
    /// directly to that address immediately. The remainder accrues in the
    /// contract as usual.
    ///
    /// ```text
    /// fee          = floor(amount × effective_fee_bps / 10_000)
    /// referral_fee = floor(fee × referral_rate / 10_000)   (0 if referrer is None)
    /// protocol_fee = fee − referral_fee
    /// net          = amount − fee
    /// ```
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The account providing the tokens. Must authorise.
    /// * `target` (`Address`) — The C-address receiving `net` tokens.
    /// * `asset` (`Address`) — The whitelisted token contract.
    /// * `amount` (`i128`) — Gross amount. Must be > 0.
    /// * `referrer` (`Option<Address>`) — Address to receive the referral cut,
    ///   or `None` for no referral.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for `source`.
    /// * `deadline` (`Option<u64>`) — Optional Unix timestamp cutoff.
    ///
    /// # Authorization
    ///
    /// Requires `source.require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::InvalidAmount`] — `amount` ≤ 0.
    /// * [`BridgeError::AddressBlocked`] — `target` is on the blocklist.
    /// * [`BridgeError::AddressNotAllowlisted`] — Allowlist mode on and `target`
    ///   is not allowlisted.
    /// * [`BridgeError::AssetNotWhitelisted`] — `asset` has not been added.
    /// * [`BridgeError::DailyLimitExceeded`] — Daily limit exceeded for
    ///   `(source, asset)`.
    /// * [`BridgeError::InvalidReferrer`] — `referrer` is `source` or `target`.
    ///
    /// # Events
    ///
    /// * `("ReferralPaid", source, referrer)` — Emitted only when `referrer` is
    ///   `Some` and `referral_fee > 0`; data: `(rf, asset)`.
    /// * `("CAddressFunded", asset, source, target)` — data: `(amount, fee)`.
    ///
    /// # Security Considerations
    ///
    /// As with the other funding entry points, callers may provide a `nonce`
    /// and `deadline` for ordered replay protection and expiry.
    ///
    /// # Examples
    ///
    /// ```rust,no_run
    /// // bridge.fund_c_address_with_referral(
    /// //     &source, &target, &usdc, &1000i128, &Some(referrer), &None, &None,
    /// // );
    /// ```
    pub fn fund_c_address_with_referral(
        env: Env,
        source: Address,
        target: Address,
        asset: Address,
        amount: i128,
        referrer: Option<Address>,
        nonce: Option<u64>,
        deadline: Option<u64>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_paused(&env)?;
        if let Some(dl) = deadline {
            if env.ledger().timestamp() > dl {
                return Err(BridgeError::TransactionExpired);
            }
        }

        if amount <= 0 {
            return Err(BridgeError::InvalidAmount);
        }
        let minimum_amount = read_asset_minimum_amount(&env, &asset);
        if amount < minimum_amount {
            return Err(BridgeError::InvalidAmount);
        }

        check_access(&env, &target)?;
        check_party_access(&env, &source)?;
        if let Some(referrer_addr) = referrer.clone() {
            check_access(&env, &referrer_addr)?;
        }
        check_asset_whitelisted(&env, &asset)?;
        check_daily_limit(&env, &source, &asset, amount)?;
        if let Some(referrer_addr) = &referrer {
            if referrer_addr == &source || referrer_addr == &target {
                return Err(BridgeError::InvalidReferrer);
            }
        }

        source.require_auth();
        consume_nonce(&env, &source, nonce)?;

        let token_client = token::Client::new(&env, &asset);
        let contract_addr = env.current_contract_address();
        token_client.transfer(&source, &contract_addr, &amount);

        let (_, fee, net_amount) = calculate_effective_fee(&env, &source, &asset, amount)?;

        if net_amount > 0 {
            token_client.transfer(&contract_addr, &target, &net_amount);
        }

        let mut protocol_fee = fee;
        if let Some(ref referrer_addr) = referrer {
            let rate_key = DataKey::ReferrerRate(referrer_addr.clone());
            let referral_rate = env.storage().persistent().get(&rate_key)
                .unwrap_or_else(|| read_referral_rate(&env));
            if env.storage().persistent().has(&rate_key) {
                extend_persistent_key(&env, &rate_key, MAX_ALLOWED_TTL);
            }
            let referral_fee = calculate_fee(fee, referral_rate)?;
            if referral_fee > 0 {
                token_client.transfer(&contract_addr, referrer_addr, &referral_fee);
                let earnings_key = DataKey::ReferralEarnings(referrer_addr.clone(), asset.clone());
                let previous = env.storage().persistent().get(&earnings_key).unwrap_or(0i128);
                let total = safe_math::safe_add(previous, referral_fee)?;
                env.storage().persistent().set(&earnings_key, &total);
                extend_persistent_key(&env, &earnings_key, MAX_ALLOWED_TTL);
                protocol_fee = safe_math::safe_sub(fee, referral_fee)?;
                env.events().publish(
                    ("ReferralPaid", source.clone(), referrer_addr.clone()),
                    (referral_fee, asset.clone()),
                );
            }
        }

        increment_user_deposit(&env, &source, &asset, amount)?;
        update_asset_counters_split(&env, &asset, protocol_fee, fee, net_amount)?;
        increment_source_bridged_volume(&env, &source, &asset, amount)?;

        extend_instance_ttl(&env);

        if source != target {
            mint_loyalty_tokens(&env, &source, &asset, net_amount);
        }

        env.events()
            .publish(("CAddressFunded", asset, source, target), (amount, fee));
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Query helpers
    // -----------------------------------------------------------------------

    /// Returns the current fee collector address.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_fee_collector(env: Env) -> Result<Address, BridgeError> {
        check_initialized(&env)?;
        Ok(read_fee_collector(&env))
    }

    /// Returns the current admin address.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_admin(env: Env) -> Result<Address, BridgeError> {
        check_initialized(&env)?;
        Ok(read_admin(&env))
    }

    /// Returns the current roles and pending role handoffs in one read-only
    /// snapshot, using the same values as the individual role queries.
    pub fn query_role_summary(env: Env) -> Result<RoleSummary, BridgeError> {
        check_initialized(&env)?;
        Ok(RoleSummary {
            admin: read_admin(&env),
            fee_collector: read_fee_collector(&env),
            pending_admin: read_pending_admin(&env),
            pending_fee_collector: read_pending_fee_collector(&env),
            relayer_count: relayer_count(&env),
            relayer_threshold: relayer_threshold(&env),
        })
    }

    /// Returns the token balance of `c_address` for `asset`.
    ///
    /// This is a pure read-through to the token contract; it does not require
    /// the contract to be initialised and has no access-control checks.
    ///
    /// # Arguments
    ///
    /// * `c_address` (`Address`) — The address whose balance is queried.
    /// * `asset` (`Address`) — The token contract address.
    pub fn query_balance(env: Env, c_address: Address, asset: Address) -> i128 {
        let token_client = token::Client::new(&env, &asset);
        token_client.balance(&c_address)
    }

    /// Returns the bridge contract's own balance for each asset in `assets`.
    ///
    /// Useful for monitoring the contract's total holdings across multiple tokens
    /// in a single call.
    ///
    /// # Arguments
    ///
    /// * `assets` (`Vec<Address>`) — List of token contract addresses to query.
    ///   Must contain at most `MAX_BATCH_SIZE` (100) entries.
    ///
    /// # Returns
    ///
    /// A `Map<Address, i128>` mapping each asset address to the contract's balance.
    /// Assets with a zero balance are included.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::BatchTooLarge`] — `assets.len()` exceeds `MAX_BATCH_SIZE` (100).
    ///
    /// # Examples
    ///
    /// ```rust,no_run
    /// // let assets = Vec::from_array(&env, [usdc, xlm]);
    /// // let balances = bridge.query_all_balances(&assets);
    /// ```
    pub fn query_all_balances(
        env: Env,
        assets: Vec<Address>,
    ) -> Result<Map<Address, i128>, BridgeError> {
        if assets.len() > MAX_BATCH_SIZE {
            return Err(BridgeError::BatchTooLarge);
        }
        let contract_addr = env.current_contract_address();
        let mut balances = Map::new(&env);
        for asset in assets.iter() {
            let token_client = token::Client::new(&env, &asset);
            balances.set(asset.clone(), token_client.balance(&contract_addr));
        }
        Ok(balances)
    }

    /// Returns the contract's total token balance for `asset`.
    ///
    /// This includes accrued fees, timelocked funds, and cross-chain liquidity.
    /// Use `query_accrued_fees` and `query_crosschain_reserve` to inspect those
    /// reserved portions separately.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_contract_balance(env: Env, asset: Address) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        let token_client = token::Client::new(&env, &asset);
        Ok(token_client.balance(&env.current_contract_address()))
    }

    /// Returns the amount of `asset` reserved for cross-chain payouts.
    pub fn query_crosschain_reserve(env: Env, asset: Address) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        Ok(read_crosschain_reserve(&env, &asset))
    }

    /// Deprecated compatibility alias for [`query_contract_balance`].
    pub fn query_fee_balance(env: Env, asset: Address) -> Result<i128, BridgeError> {
        Self::query_contract_balance(env, asset)
    }

    /// Returns `true` if the contract has been initialised.
    pub fn query_is_initialized(env: Env) -> bool {
        read_initialized(&env)
    }

    /// Returns the current sequential nonce value for `caller`.
    ///
    /// The returned value is the next nonce that must be passed to succeed if
    /// the caller chooses to enforce nonce checking. Returns `0` for addresses
    /// that have never used a nonce.
    ///
    /// # Arguments
    ///
    /// * `caller` (`Address`) — The address whose nonce is queried.
    pub fn query_nonce(env: Env, caller: Address) -> u64 {
        read_nonce(&env, &caller)
    }

    /// Returns the exact sequential nonce accepted by the next signed call
    /// from `caller`. Meta-transaction nonces are independent and unordered.
    pub fn query_next_nonce(env: Env, caller: Address) -> u64 {
        read_nonce(&env, &caller)
    }

    /// Simulates the fee and net amount for a given gross amount at the current
    /// global fee rate.
    ///
    /// Does not account for per-asset caps or volume tiers; use this for a
    /// quick estimate only.
    ///
    /// # Arguments
    ///
    /// * `gross_amount` (`i128`) — The hypothetical gross transfer amount.
    ///
    /// # Returns
    ///
    /// `(fee, net)` where `fee = ceil(gross × fee_bps / 10_000)` and
    /// `net = gross − fee`. The fee is rounded up so that any positive amount
    /// with a non-zero fee rate pays at least 1 unit.
    ///
    /// # Examples
    ///
    /// ```rust,no_run
    /// // At fee_bps = 100 (1 %):
    /// // let (fee, net) = bridge.query_calculate_fee(&1000i128);
    /// // assert_eq!(fee, 10i128);
    /// // assert_eq!(net, 990i128);
    /// ```
    pub fn query_calculate_fee(env: Env, gross_amount: i128) -> Result<(i128, i128), BridgeError> {
        let fee_bps = apply_fee_holiday(&env, read_fee_bps(&env));
        let fee = calculate_fee(gross_amount, fee_bps)?;
        let net = safe_math::safe_sub(gross_amount, fee)?;
        Ok((fee, net))
    }

    /// Returns the real effective fee that would be charged for a specific
    /// `(source, asset, amount)` combination, taking into account the global
    /// fee rate, any volume-based tier applicable to `source`, and the
    /// per-asset fee cap.
    ///
    /// Unlike [`Self::query_calculate_fee`], which only uses the flat global
    /// fee rate, this function runs the full fee-resolution pipeline:
    ///
    /// 1. **Global rate** — the contract-wide fee_bps.
    /// 2. **Volume tier** — if `source`&#39;s cumulative bridged volume falls
    ///    within a configured `FeeTier`, its rate provides an additional upper
    ///    bound.
    /// 3. **Asset cap** — the per-asset maximum fee cap provides another upper
    ///    bound.
    ///
    /// The referral fee split does **not** affect the gross fee amount;
    /// it only determines how the fee is distributed between the fee
    /// collector and the referrer.
    ///
    /// # Arguments
    ///
    /// * `source` — The address that would provide the tokens.
    /// * `asset` — The whitelisted token contract address.
    /// * `amount` — The hypothetical gross transfer amount.
    ///
    /// # Returns
    ///
    /// `(effective_fee_bps, fee, net)` where:
    /// - `effective_fee_bps` is the resolved basis-point rate after cap + tier.
    /// - `fee = ceil(amount × effective_fee_bps / 10_000)`.
    /// - `net = amount − fee`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::Overflow`] — Arithmetic overflow in fee calculation.
    ///
    /// # Examples
    ///
    /// ```rust,no_run
    /// // At fee_bps = 100 (1 %), no asset cap, no tiers:
    /// // let (bps, fee, net) = bridge.query_effective_fee(&source, &usdc, &1000i128);
    /// // assert_eq!(bps, 100u32);
    /// // assert_eq!(fee, 10i128);
    /// // assert_eq!(net, 990i128);
    /// ```
    pub fn query_effective_fee(
        env: Env,
        source: Address,
        asset: Address,
        amount: i128,
    ) -> Result<(u32, i128, i128), BridgeError> {
        check_initialized(&env)?;
        calculate_effective_fee(&env, &source, &asset, amount)
    }

    /// Simulates the fee, referral split, loyalty reward, and net amount for
    /// a funding operation without changing contract state.
    ///
    /// The fee calculation uses the same tier and asset-cap resolution as
    /// `fund_c_address`. Loyalty reward is zero when no loyalty token is
    /// configured or the net amount is below its qualifying minimum. The
    /// reward assumes a recipient distinct from `source`, as this query does
    /// not take a recipient argument.
    pub fn query_simulate_fund(
        env: Env,
        source: Address,
        asset: Address,
        gross_amount: i128,
        referrer: Option<Address>,
    ) -> Result<FundSimulation, BridgeError> {
        check_initialized(&env)?;
        if gross_amount <= 0 || gross_amount < read_minimum_amount(&env) {
            return Err(BridgeError::InvalidAmount);
        }
        if referrer.as_ref() == Some(&source) {
            return Err(BridgeError::InvalidReferrer);
        }

        let (_, fee, net_amount) =
            calculate_effective_fee(&env, &source, &asset, gross_amount)?;
        let referral_share = if referrer.is_some() {
            calculate_fee(fee, read_referral_rate(&env))?
        } else {
            0
        };
        let loyalty_reward = if read_loyalty_token(&env).is_some()
            && read_loyalty_reward_bps(&env) > 0
            && net_amount >= read_loyalty_min_qualifying_amount(&env)
        {
            calculate_fee(net_amount, read_loyalty_reward_bps(&env))?
        } else {
            0
        };

        Ok(FundSimulation {
            gross_amount,
            fee,
            referral_share,
            loyalty_reward,
            net_amount,
        })
    }

    /// Returns the cumulative net amount of `asset` that has been delivered to
    /// recipients since deployment.
    ///
    /// "Total bridged" counts only the net portion (gross minus fee), not the
    /// gross transferred by sources.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_total_bridged(env: Env, asset: Address) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        Ok(read_total_bridged(&env, &asset))
    }

    /// Returns the cumulative gross fees collected for `asset` since deployment.
    ///
    /// This counter only increases and is not decremented when fees are
    /// withdrawn. To see the currently *pending* (not yet withdrawn) fee
    /// balance, use `query_accrued_fees`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_total_fees_collected(env: Env, asset: Address) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        Ok(read_total_fees_collected(&env, &asset))
    }

    // -----------------------------------------------------------------------
    // Pause / Unpause
    // -----------------------------------------------------------------------

    /// Pauses the contract, disabling all mutating operations.
    ///
    /// While paused, calls to `fund_c_address`, `batch_fund_c_address`,
    /// `withdraw_fees`, `set_fee_bps`, `set_fee_collector`, `set_admin`, and
    /// several other state-modifying functions return
    /// [`BridgeError::ContractPaused`]. Read-only `query_*` functions are
    /// unaffected.
    ///
    /// # Arguments
    ///
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("ContractPaused",)` — data: `(admin,)`
    ///
    /// # Security Considerations
    ///
    /// Pausing is an emergency mechanism. It does not prevent the admin from
    /// scheduling or executing upgrades, which are intentionally not pause-gated
    /// so that an upgrade can fix whatever condition required the pause.
    pub fn pause(env: Env, nonce: Option<u64>) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;

        set_paused(&env, true);
        extend_instance_ttl(&env);

        env.events().publish(("ContractPaused",), (admin,));
        Ok(())
    }

    /// Rotate or remove the emergency pause-only identity.
    pub fn set_guardian(env: Env, guardian: Option<Address>) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        if let Some(address) = &guardian {
            env.storage().instance().set(&DataKey::Guardian, address);
        } else {
            env.storage().instance().remove(&DataKey::Guardian);
        }
        extend_instance_ttl(&env);
        env.events().publish(("GuardianChanged",), (admin, guardian));
        Ok(())
    }

    /// Separate entrypoint preserves the existing admin pause ABI.
    pub fn guardian_pause(env: Env) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let guardian: Address = env.storage().instance().get(&DataKey::Guardian)
            .ok_or(BridgeError::Unauthorized)?;
        guardian.require_auth();
        set_paused(&env, true);
        extend_instance_ttl(&env);
        env.events().publish(("GuardianPaused",), (guardian,));
        Ok(())
    }

    /// Resumes normal contract operation after a pause.
    ///
    /// # Arguments
    ///
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("ContractUnpaused",)` — data: `(admin,)`
    pub fn unpause(env: Env, nonce: Option<u64>) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;

        set_paused(&env, false);
        extend_instance_ttl(&env);

        env.events().publish(("ContractUnpaused",), (admin,));
        Ok(())
    }

    /// Returns `true` if the contract is currently paused.
    pub fn query_is_paused(env: Env) -> bool {
        read_paused(&env)
    }

    // -----------------------------------------------------------------------
    // Upgrade (immediate)
    // -----------------------------------------------------------------------

    /// Immediately upgrades the contract WASM to `new_wasm_hash`.
    ///
    /// This is the **untimelocked** upgrade path retained for development,
    /// testnet, and controlled break-glass operations. For production
    /// deployments, prefer `schedule_upgrade` + `execute_upgrade` which
    /// enforces a ~24-hour delay, giving users time to react.
    ///
    /// # Arguments
    ///
    /// * `new_wasm_hash` (`BytesN<32>`) — The hash of the new WASM blob, which
    ///   must already have been uploaded to the network via
    ///   `Deployer::upload_contract_wasm`.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    /// * [`BridgeError::UpgradeAlreadyScheduled`] — A pending upgrade already
    ///   exists; call `cancel_upgrade` first.
    ///
    /// # Events
    ///
    /// * `("UpgradeCancelled",)` — data: `(cancelled_wasm_hash, admin)`, only
    ///   if a scheduled upgrade was pending and has been cleared.
    /// * `("ContractUpgraded",)` — data: `(old_hash, new_wasm_hash, admin)`
    ///
    /// # Security Considerations
    ///
    /// Any pending scheduled upgrade is cleared, so a later `execute_upgrade`
    /// cannot roll the code back to the previously scheduled hash.
    ///
    /// After this call the contract executes new code in the same transaction.
    /// The `old_hash` in the event lets off-chain monitors detect unexpected
    /// upgrades. Consider using the timelocked path for mainnet deployments.
    pub fn upgrade(
        env: Env,
        new_wasm_hash: BytesN<32>,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_high_risk_approval(&env, HighRiskAction::Upgrade(new_wasm_hash.clone(), nonce))?;
        consume_nonce(&env, &admin, nonce)?;
        extend_instance_ttl(&env);

        // Clear any scheduled upgrade so a later `execute_upgrade` cannot roll
        // the code back to a previously scheduled hash.
        if let Some(pending) = read_pending_upgrade(&env) {
            clear_pending_upgrade(&env);
            env.events()
                .publish(("UpgradeCancelled",), (pending.new_wasm_hash, admin.clone()));
        }

        let old_hash = read_current_wasm_hash(&env);
        save_current_wasm_hash(&env, &new_wasm_hash);
        env.deployer()
            .update_current_contract_wasm(new_wasm_hash.clone());

        env.events()
            .publish(("ContractUpgraded",), (old_hash, new_wasm_hash, admin));
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Timelocked upgrade path (issue #72)
    // -----------------------------------------------------------------------

    /// Schedules a WASM upgrade that becomes executable after a ~24-hour timelock.
    ///
    /// The upgrade is executable once
    /// `env.ledger().sequence() ≥ current_sequence + UPGRADE_TIMELOCK_LEDGERS`
    /// (17 280 ledgers at 5 s/ledger ≈ 24 hours), and remains executable for
    /// one additional timelock-length window.
    ///
    /// Only one pending upgrade may exist at a time. Call `cancel_upgrade`
    /// first if you need to replace a pending upgrade.
    ///
    /// # Arguments
    ///
    /// * `new_wasm_hash` (`BytesN<32>`) — Hash of the new WASM blob to apply
    ///   after the timelock elapses.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Returns
    ///
    /// The ledger sequence number at or after which `execute_upgrade` may be
    /// called (`executable_after_ledger`).
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("UpgradeScheduled",)` — data: `(new_wasm_hash, executable_after_ledger, admin)`
    ///
    /// # Security Considerations
    ///
    /// Off-chain monitoring tools should watch for `UpgradeScheduled` events
    /// and alert stakeholders so they can review the proposed WASM before the
    /// timelock expires. Use `cancel_upgrade` to abort if the scheduled hash
    /// turns out to be malicious.
    ///
    /// # Examples
    ///
    /// ```rust,no_run
    /// // let unlock_ledger = bridge.schedule_upgrade(&new_wasm_hash, &None);
    /// // // wait until env.ledger().sequence() >= unlock_ledger, then:
    /// // bridge.execute_upgrade(&new_wasm_hash, &None);
    /// ```
    pub fn schedule_upgrade(
        env: Env,
        new_wasm_hash: BytesN<32>,
        nonce: Option<u64>,
    ) -> Result<u32, BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        extend_instance_ttl(&env);

        if read_pending_upgrade(&env).is_some() {
            return Err(BridgeError::UpgradeAlreadyScheduled);
        }

        let executable_after_ledger = env
            .ledger()
            .sequence()
            .saturating_add(UPGRADE_TIMELOCK_LEDGERS);
        let expires_after_ledger =
            executable_after_ledger.saturating_add(UPGRADE_EXECUTION_WINDOW_LEDGERS);

        let pending = PendingUpgrade {
            new_wasm_hash: new_wasm_hash.clone(),
            executable_after_ledger,
            expires_after_ledger,
        };
        save_pending_upgrade(&env, &pending);

        env.events().publish(
            ("UpgradeScheduled",),
            (new_wasm_hash, executable_after_ledger, admin),
        );
        Ok(executable_after_ledger)
    }

    /// Executes a previously scheduled upgrade once its timelock has elapsed.
    ///
    /// `expected_hash` must match the hash that was passed to `schedule_upgrade`.
    /// This prevents a race condition where the admin could change the pending
    /// hash between scheduling and execution by requiring the caller to commit
    /// to the exact hash they are applying.
    ///
    /// The pending upgrade record is cleared **before** calling
    /// `update_current_contract_wasm` to prevent re-entrant replay.
    ///
    /// # Arguments
    ///
    /// * `expected_hash` (`BytesN<32>`) — Must match `PendingUpgrade::new_wasm_hash`.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::UpgradeNotScheduled`] — No pending upgrade exists.
    /// * [`BridgeError::UpgradeHashMismatch`] — `expected_hash` does not match
    ///   the scheduled hash.
    /// * [`BridgeError::UpgradeTimelockActive`] — The timelock has not yet elapsed.
    /// * [`BridgeError::UpgradeTimelockExpired`] — The execution window has elapsed.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("ContractUpgraded",)` — data: `(old_hash, new_wasm_hash, admin)`
    pub fn execute_upgrade(
        env: Env,
        expected_hash: BytesN<32>,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_high_risk_approval(&env, HighRiskAction::ExecuteUpgrade(expected_hash.clone(), nonce))?;
        consume_nonce(&env, &admin, nonce)?;
        extend_instance_ttl(&env);

        let pending = read_pending_upgrade(&env).ok_or(BridgeError::UpgradeNotScheduled)?;
        if pending.new_wasm_hash != expected_hash {
            return Err(BridgeError::UpgradeHashMismatch);
        }
        if env.ledger().sequence() < pending.executable_after_ledger {
            return Err(BridgeError::UpgradeTimelockActive);
        }
        if env.ledger().sequence() >= pending.expires_after_ledger {
            return Err(BridgeError::UpgradeTimelockExpired);
        }

        clear_pending_upgrade(&env);

        let old_hash = read_current_wasm_hash(&env);
        save_current_wasm_hash(&env, &expected_hash);
        env.deployer()
            .update_current_contract_wasm(expected_hash.clone());

        env.events()
            .publish(("ContractUpgraded",), (old_hash, expected_hash, admin));
        Ok(())
    }

    /// Cancels a pending scheduled upgrade.
    ///
    /// After cancellation, `execute_upgrade` will return
    /// [`BridgeError::UpgradeNotScheduled`] until a new upgrade is scheduled.
    ///
    /// # Arguments
    ///
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::UpgradeNotScheduled`] — No pending upgrade to cancel.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("UpgradeCancelled",)` — data: `(cancelled_wasm_hash, admin)`
    pub fn cancel_upgrade(env: Env, nonce: Option<u64>) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        extend_instance_ttl(&env);

        let pending = read_pending_upgrade(&env).ok_or(BridgeError::UpgradeNotScheduled)?;

        clear_pending_upgrade(&env);

        env.events()
            .publish(("UpgradeCancelled",), (pending.new_wasm_hash, admin));
        Ok(())
    }

    /// Returns the pending scheduled upgrade, if any.
    ///
    /// Returns `None` if no upgrade has been scheduled or if a previous
    /// upgrade has already been executed or cancelled.
    pub fn query_pending_upgrade(env: Env) -> Option<PendingUpgrade> {
        read_pending_upgrade(&env)
    }

    /// Migrates the contract state to a new contract address in case of emergency.
    ///
    /// # Arguments
    ///
    /// * `new_contract` (`Address`) — The address of the new contract.
    /// * `migrate_data` (`bool`) — If true, emits a complete snapshot of the
    ///   supported configuration and accounting state as events. The
    ///   `("EmergencyMigrate", "assets")` event includes every asset that ever
    ///   had counters or a cross-chain reserve, including assets that have
    ///   since been removed from the whitelist, each flagged with its current
    ///   whitelist status.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Events
    ///
    /// When `migrate_data` is true, publishes `("EmergencyMigrate", "config")`,
    /// `("EmergencyMigrate", "collector")`, `("EmergencyMigrate", "assets")`,
    /// `("EmergencyMigrate", "fees")`, `("EmergencyMigrate", "relayers")`,
    /// `("EmergencyMigrate", "limits")` (minimum amount, max withdraw per tx,
    /// max instance TTL, max persistent TTL), `("EmergencyMigrate", "roles")`
    /// (admin, pending admin, pending fee collector, current wasm hash) and
    /// `("EmergencyMigrate", "counters")` (TimelockId, CommitmentId).
    /// Always publishes `("EmergencyMigrated", admin)`.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    pub fn emergency_migrate(
        env: Env,
        new_contract: Address,
        migrate_data: bool,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_high_risk_approval(&env, HighRiskAction::Migrate(new_contract.clone(), migrate_data, nonce))?;

        if is_deactivated(&env) {
            return Err(BridgeError::ContractDeactivated);
        }
        consume_nonce(&env, &admin, nonce)?;

        if migrate_data {
            let config = read_config(&env);
            env.events().publish(
                ("EmergencyMigrate", "config"),
                (config.fee_bps, config.paused, config.allowlist_mode),
            );
            env.events().publish(
                ("EmergencyMigrate", "collector"),
                (read_fee_collector(&env),),
            );
            let mut asset_whitelist: Map<Address, bool> = Map::new(&env);
            for i in 0..asset_whitelist_len(&env) {
                if let Some(a) = asset_whitelist_index(&env, i) {
                    asset_whitelist.set(a, true);
                }
            }
            let mut pool_whitelist: Map<Address, bool> = Map::new(&env);
            for i in 0..pool_whitelist_len(&env) {
                if let Some(a) = pool_whitelist_index(&env, i) {
                    pool_whitelist.set(a, true);
                }
            }
            let mut assets = Vec::new(&env);
            for (asset, enabled) in asset_whitelist.iter() {
                if enabled {
                    assets.push_back(MigrationAssetState {
                        asset: asset.clone(),
                        counters: read_asset_counters(&env, &asset),
                        fee_cap_bps: read_asset_fee_cap(&env, &asset),
                        crosschain_reserve: read_crosschain_reserve(&env, &asset),
                        whitelisted: true,
                    });
                }
            }
            // Issue #1099: assets removed from the whitelist may still hold
            // fees, timelocks or a cross-chain reserve, so export them too.
            for asset in read_known_assets(&env).iter() {
                if asset_whitelist.get(asset.clone()).unwrap_or(false) {
                    continue;
                }
                let counters = read_asset_counters(&env, &asset);
                let crosschain_reserve = read_crosschain_reserve(&env, &asset);
                if counters.accrued_fees == 0
                    && counters.locked_timelock == 0
                    && crosschain_reserve == 0
                {
                    continue;
                }
                assets.push_back(MigrationAssetState {
                    asset: asset.clone(),
                    counters,
                    fee_cap_bps: read_asset_fee_cap(&env, &asset),
                    crosschain_reserve,
                    whitelisted: false,
                });
            }
            env.events().publish(
                ("EmergencyMigrate", "assets"),
                (asset_whitelist, pool_whitelist, assets),
            );
            env.events().publish(
                ("EmergencyMigrate", "fees"),
                (
                    read_fee_tiers(&env),
                    read_referral_rate(&env),
                    read_loyalty_token(&env),
                    read_loyalty_amount_per_fund(&env),
                ),
            );
            env.events().publish(
                ("EmergencyMigrate", "relayers"),
                (read_relayer_set(&env), relayer_threshold(&env)),
            );
            env.events().publish(
                ("EmergencyMigrate", "limits"),
                (
                    read_minimum_amount(&env),
                    read_max_withdraw_per_tx(&env),
                    read_max_instance_ttl(&env),
                    read_max_persistent_ttl(&env),
                ),
            );
            env.events().publish(
                ("EmergencyMigrate", "roles"),
                (
                    admin.clone(),
                    read_pending_admin(&env),
                    read_pending_fee_collector(&env),
                    read_current_wasm_hash(&env),
                ),
            );
            let timelock_id: u64 = env
                .storage()
                .instance()
                .get(&DataKey::TimelockId)
                .unwrap_or(0u64);
            let commitment_id: u64 = env
                .storage()
                .instance()
                .get(&DataKey::CommitmentId)
                .unwrap_or(0u64);
            env.events().publish(
                ("EmergencyMigrate", "counters"),
                (timelock_id, commitment_id),
            );
        }

        env.storage().instance().set(&DataKey::Deactivated, &true);
        env.storage()
            .instance()
            .set(&DataKey::MigratedTo, &new_contract);
        extend_instance_ttl(&env);
        env.events()
            .publish(("EmergencyMigrated", admin), (new_contract,));

        Ok(())
    }

    // -----------------------------------------------------------------------
    // Blocklist / Allowlist
    // -----------------------------------------------------------------------

    /// Adds `address` to the blocklist.
    ///
    /// Blocked addresses cannot be used as `target` in any funding call.
    /// Existing timelocked entries for a blocked address are not affected
    /// retroactively; however, `claim_timelocked` itself is not blocked (the
    /// recipient calls it directly). Blocking takes effect immediately for all
    /// new funding calls.
    ///
    /// # Arguments
    ///
    /// * `address` (`Address`) — The address to block.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    pub fn add_to_blocklist(
        env: Env,
        address: Address,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        Self::add_to_blocklist_with_reason(env, address, 0, nonce)
    }

    /// Reason 0 is unspecified; see the README for the public code table.
    pub fn add_to_blocklist_with_reason(
        env: Env, address: Address, reason: u32, nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        env.storage()
            .persistent()
            .set(&DataKey::Blocked(address.clone()), &true);
        env.events()
            .publish(("AddressBlocklisted", address), (admin, reason));
        extend_instance_ttl(&env);
        Ok(())
    }

    /// Removes `address` from the blocklist, restoring its ability to receive funds.
    ///
    /// # Arguments
    ///
    /// * `address` (`Address`) — The address to unblock.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    pub fn remove_from_blocklist(
        env: Env,
        address: Address,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;

        env.storage()
            .persistent()
            .remove(&DataKey::Blocked(address.clone()));
        env.events()
            .publish(("AddressUnblocklisted", address), (admin,));
        extend_instance_ttl(&env);

        Ok(())
    }

    /// Adds `address` to the allowlist.
    ///
    /// Only relevant when the contract is in allowlist mode
    /// (`set_allowlist_mode(true)`). In that mode, only allowlisted addresses
    /// may be used as `target` in funding calls.
    ///
    /// # Arguments
    ///
    /// * `address` (`Address`) — The address to allowlist.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    pub fn add_to_allowlist(
        env: Env,
        address: Address,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        Self::add_to_allowlist_with_expiry(env, address, None, nonce)
    }

    /// Expiry is exclusive: access is denied at exactly this timestamp.
    /// The legacy entrypoint continues to create non-expiring entries.
    pub fn add_to_allowlist_with_expiry(
        env: Env, address: Address, expiry: Option<u64>, nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        let legacy_key = DataKey::Allowlisted(address.clone());
        let timed_key = DataKey::TimedAllowlisted(address.clone());
        if let Some(timestamp) = expiry {
            if timestamp <= env.ledger().timestamp() {
                return Err(BridgeError::InvalidReleaseTime);
            }
            env.storage().persistent().remove(&legacy_key);
            env.storage().persistent().set(&timed_key, &timestamp);
            extend_persistent_key(&env, &timed_key, MAX_ALLOWED_TTL);
        } else {
            env.storage().persistent().remove(&timed_key);
            env.storage().persistent().set(&legacy_key, &true);
            extend_persistent_key(&env, &legacy_key, MAX_ALLOWED_TTL);
        }
        env.events()
            .publish(("AddressAllowlisted", address), (admin,));
        extend_instance_ttl(&env);
        Ok(())
    }

    /// Removes `address` from the allowlist.
    ///
    /// If the contract is in allowlist mode, the address will no longer be
    /// able to receive funds until re-added.
    ///
    /// # Arguments
    ///
    /// * `address` (`Address`) — The address to remove from the allowlist.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    pub fn remove_from_allowlist(
        env: Env,
        address: Address,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;

        env.storage()
            .persistent()
            .remove(&DataKey::Allowlisted(address.clone()));
        env.storage().persistent().remove(&DataKey::TimedAllowlisted(address.clone()));
        env.events()
            .publish(("AddressUnallowlisted", address), (admin,));
        extend_instance_ttl(&env);

        Ok(())
    }

    /// Enables or disables allowlist mode.
    ///
    /// When `enabled` is `true`, only addresses that have been explicitly added
    /// via `add_to_allowlist` may receive tokens. When `false` (the default),
    /// any non-blocked address may receive tokens.
    ///
    /// The blocklist is **always** enforced regardless of this setting.
    ///
    /// # Arguments
    ///
    /// * `enabled` (`bool`) — `true` to enable allowlist mode, `false` to disable.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    pub fn set_allowlist_mode(
        env: Env,
        enabled: bool,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        let old_enabled = allowlist_mode(&env);
        set_allowlist_mode_flag(&env, enabled);
        env.events()
            .publish(("AllowlistModeChanged", old_enabled, enabled), (admin,));
        extend_instance_ttl(&env);
        Ok(())
    }

    /// Returns `true` if `address` is on the blocklist.
    pub fn query_is_blocked(env: Env, address: Address) -> bool {
        is_blocked(&env, &address)
    }

    /// Returns `true` if `address` is on the allowlist.
    pub fn query_is_allowlisted(env: Env, address: Address) -> bool {
        is_allowlisted(&env, &address)
    }

    /// Returns `true` if allowlist mode is currently enabled.
    pub fn query_allowlist_mode(env: Env) -> bool {
        allowlist_mode(&env)
    }

    // -----------------------------------------------------------------------
    // Token reclaim
    // -----------------------------------------------------------------------

    /// Allows the admin to recover tokens that were accidentally sent to the
    /// contract and are not owed as fees.
    ///
    /// The reclaimable amount is
    /// `contract_token_balance − accrued_fees − locked_timelock − crosschain_reserve`,
    /// including after an emergency migration. Existing timelocks remain
    /// reserved and may still be claimed after deactivation.
    ///
    /// # Arguments
    ///
    /// * `asset` (`Address`) — The token to reclaim.
    /// * `amount` (`i128`) — Amount to recover. Must be > 0 and ≤ reclaimable.
    /// * `destination` (`Address`) — Address to send the recovered tokens to.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::InvalidAmount`] — `amount` ≤ 0.
    /// * [`BridgeError::InsufficientReclaimable`] — `amount` exceeds
    ///   `contract_balance − accrued_fees − locked_timelock − crosschain_reserve`.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("TokensReclaimed", admin, asset)` — data: `(amount, destination)`
    ///
    /// # Security Considerations
    ///
    /// The check
    /// `reclaimable = balance − accrued_fees − locked_timelock − crosschain_reserve`
    /// ensures that fee reserves, unclaimed `TimelockEntry` deposits, and
    /// cross-chain liquidity remain ring-fenced, including after
    /// `emergency_migrate`. Existing timelocks can still be claimed after
    /// deactivation; unrevealed `CommitmentEntry` records never hold contract
    /// balance in the first place.
    pub fn reclaim_tokens(
        env: Env,
        asset: Address,
        amount: i128,
        destination: Address,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        if amount <= 0 {
            return Err(BridgeError::InvalidAmount);
        }
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        extend_instance_ttl(&env);

        let token_client = token::Client::new(&env, &asset);
        let reclaimable = reserved_balance(&env, &asset)?;

        if reclaimable < amount {
            return Err(BridgeError::InsufficientReclaimable);
        }

        token_client.transfer(&env.current_contract_address(), &destination, &amount);
        env.events()
            .publish(("TokensReclaimed", admin, asset), (amount, destination));
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Asset whitelist
    // -----------------------------------------------------------------------

    /// Adds `asset` to the token whitelist.
    ///
    /// Only whitelisted assets may be used in `fund_c_address`,
    /// `batch_fund_c_address`, and related funding functions. Adding an asset
    /// that is already whitelisted is idempotent.
    ///
    /// # Arguments
    ///
    /// * `asset` (`Address`) — The token contract address to whitelist.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    pub fn add_asset(env: Env, asset: Address, nonce: Option<u64>) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        extend_instance_ttl(&env);
        let was_whitelisted = set_asset_whitelisted(&env, &asset, true);
        env.events()
            .publish(("AssetAdded",), (admin, asset, was_whitelisted));
        Ok(())
    }

    /// Removes `asset` from the token whitelist.
    ///
    /// After removal, any funding call that references this asset returns
    /// [`BridgeError::AssetNotWhitelisted`]. Existing accrued fee counters
    /// and historical stats for the asset are retained in storage.
    ///
    /// # Arguments
    ///
    /// * `asset` (`Address`) — The token contract address to remove.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    pub fn remove_asset(env: Env, asset: Address, nonce: Option<u64>) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        extend_instance_ttl(&env);
        let was_present = set_asset_whitelisted(&env, &asset, false);
        env.storage().persistent().remove(&DataKey::AssetMetadata(asset.clone()));
        env.events().publish(("AssetRemoved",), (admin, asset, was_present));
        Ok(())
    }

    /// Returns `true` if `asset` is currently on the whitelist.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_is_asset_whitelisted(env: Env, asset: Address) -> Result<bool, BridgeError> {
        check_initialized(&env)?;
        Ok(is_asset_whitelisted(&env, &asset))
    }

    /// Returns a page of currently whitelisted asset addresses.
    ///
    /// The whitelist can grow without bound over the contract's lifetime, so
    /// results are paginated rather than returned in a single unbounded call.
    ///
    /// # Arguments
    ///
    /// * `offset` (`u32`) — Number of whitelist entries to skip.
    /// * `limit` (`u32`) — Maximum number of entries to return. Capped at
    ///   `MAX_BATCH_SIZE` (100); values above that are silently clamped.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_whitelisted_assets(
        env: Env,
        offset: u32,
        limit: u32,
    ) -> Result<Vec<Address>, BridgeError> {
        check_initialized(&env)?;
        let limit = if limit > MAX_BATCH_SIZE {
            MAX_BATCH_SIZE
        } else {
            limit
        };
        let mut out: Vec<Address> = Vec::new(&env);
        let len = asset_whitelist_len(&env);
        let mut i = offset;
        while i < len && out.len() < limit {
            if let Some(asset) = asset_whitelist_index(&env, i) {
                out.push_back(asset);
            }
            i += 1;
        }
        Ok(out)
    }

    // -----------------------------------------------------------------------
    // Swap pool whitelist
    // -----------------------------------------------------------------------

    /// Adds `pool` to the DEX swap-pool whitelist.
    ///
    /// Only whitelisted pool addresses may appear in the `swap_route` passed
    /// to `fund_c_address_with_swap`. Adding a pool that is already
    /// whitelisted is idempotent.
    ///
    /// # Arguments
    ///
    /// * `pool` (`Address`) — The DEX pool contract address to whitelist.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    pub fn add_swap_pool(env: Env, pool: Address, nonce: Option<u64>) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        extend_instance_ttl(&env);
        let was_present = set_pool_whitelisted(&env, &pool, true);
        env.events().publish(("SwapPoolAdded",), (admin, pool, was_present));
        Ok(())
    }

    /// Removes `pool` from the DEX swap-pool whitelist.
    ///
    /// After removal, any `fund_c_address_with_swap` call whose `swap_route`
    /// references this pool returns [`BridgeError::PoolNotWhitelisted`].
    ///
    /// # Arguments
    ///
    /// * `pool` (`Address`) — The DEX pool contract address to remove.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for the admin.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    pub fn remove_swap_pool(
        env: Env,
        pool: Address,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        extend_instance_ttl(&env);
        let was_present = set_pool_whitelisted(&env, &pool, false);
        env.events().publish(("SwapPoolRemoved",), (admin, pool, was_present));
        Ok(())
    }

    /// Returns `true` if `pool` is currently on the swap-pool whitelist.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_is_pool_whitelisted(env: Env, pool: Address) -> Result<bool, BridgeError> {
        check_initialized(&env)?;
        Ok(is_pool_whitelisted(&env, &pool))
    }

    // -----------------------------------------------------------------------
    // Loyalty token
    // -----------------------------------------------------------------------

    /// Configures the loyalty token and the proportional reward paid to the
    /// source on every successful funding call.
    ///
    /// The reward is `bridged_amount * reward_bps / 10_000`, where
    /// `bridged_amount` is the net amount actually delivered to the target
    /// (issue #1080). Self-funding (`source == target`) never earns a reward,
    /// and calls whose bridged amount is below `min_qualifying_amount` earn
    /// nothing, so 1-stroop funding loops cannot farm the reserve.
    ///
    /// The contract must already hold a balance of `token` equal to or greater
    /// than the rewards it intends to distribute. There is no automatic minting;
    /// the contract transfers from its own balance.
    ///
    /// # Arguments
    ///
    /// * `token` (`Address`) — The loyalty token contract address.
    /// * `reward_bps` (`u32`) — Reward rate in basis points of the bridged
    ///   amount. Use `0` to effectively disable rewards. Must be ≤ 10_000.
    /// * `min_qualifying_amount` (`i128`) — Minimum bridged amount required to
    ///   earn a reward. Use `0` for no minimum. Must be ≥ 0.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::InvalidAmount`] — `min_qualifying_amount` < 0.
    /// * [`BridgeError::InvalidFeeBps`] — `reward_bps` > 10_000.
    ///
    /// # Events
    ///
    /// * `("LoyaltyTokenSet", old_token, new_token)` — data:
    ///   `(admin, old_reward_bps, new_reward_bps, min_qualifying_amount)`.
    ///   `old_token` is `None` when no loyalty token was configured before
    ///   this call.
    pub fn set_loyalty_token(
        env: Env,
        token: Address,
        reward_bps: u32,
        min_qualifying_amount: i128,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        if min_qualifying_amount < 0 {
            return Err(BridgeError::InvalidAmount);
        }
        if reward_bps > FEE_DENOMINATOR as u32 {
            return Err(BridgeError::InvalidFeeBps);
        }
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        let old_token = read_loyalty_token(&env);
        let old_reward_bps = read_loyalty_reward_bps(&env);
        save_loyalty_token(&env, &token);
        save_loyalty_reward_bps(&env, &reward_bps);
        save_loyalty_min_qualifying_amount(&env, &min_qualifying_amount);
        extend_instance_ttl(&env);
        env.events().publish(
            ("LoyaltyTokenSet", old_token, token),
            (admin, old_reward_bps, reward_bps, min_qualifying_amount),
        );
        Ok(())
    }

    /// Returns the loyalty token address and its reward configuration.
    ///
    /// # Returns
    ///
    /// `(token_address, reward_bps, min_qualifying_amount)`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::LoyaltyTokenNotSet`] — No loyalty token has been configured.
    pub fn query_loyalty_token(env: Env) -> Result<(Address, u32, i128), BridgeError> {
        check_initialized(&env)?;
        let token = read_loyalty_token(&env).ok_or(BridgeError::LoyaltyTokenNotSet)?;
        Ok((
            token,
            read_loyalty_reward_bps(&env),
            read_loyalty_min_qualifying_amount(&env),
        ))
    }

    // -----------------------------------------------------------------------
    // Tiered fees
    // -----------------------------------------------------------------------

    /// Configures volume-based fee tiers for the bridge.
    ///
    /// Once tiers are set, the fee applied to a `fund_c_address` call is
    /// determined by the source address's cumulative bridged volume:
    ///
    /// ```text
    /// for each tier in tiers:
    ///     if source_volume ∈ [tier.min_volume, tier.max_volume]:
    ///         effective_fee_bps = min(global_fee_bps, tier.fee_bps)
    ///         break
    /// else:
    ///     effective_fee_bps = global_fee_bps  (fallback)
    /// ```
    ///
    /// The per-asset cap still applies on top of the tiered rate.
    ///
    /// # Arguments
    ///
    /// * `tiers` (`Vec<FeeTier>`) — Ordered list of fee tiers. Must contain at
    ///   most `MAX_FEE_TIERS` (50) entries. Each tier's `fee_bps` must be ≤ 1 000.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::TooManyFeeTiers`] — `tiers.len()` exceeds `MAX_FEE_TIERS` (50).
    /// * [`BridgeError::FeeTooHigh`] — Any tier's `fee_bps` exceeds 1 000.
    ///
    /// # Events
    ///
    /// * `("FeeTiersSet", old_tier_count, new_tier_count)` — data:
    ///   `(admin, tiers)` where `tiers` is the full `Vec<FeeTier>` now in force.
    pub fn set_fee_tiers(
        env: Env,
        tiers: Vec<FeeTier>,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        check_not_paused(&env)?;
        if tiers.len() > MAX_FEE_TIERS {
            return Err(BridgeError::TooManyFeeTiers);
        }
        let mut previous_max: Option<i128> = None;
        for tier in tiers.iter() {
            if tier.min_volume < 0
                || tier.max_volume < tier.min_volume
                || previous_max.is_some_and(|max| tier.min_volume <= max)
            {
                return Err(BridgeError::InvalidAmount);
            }
            if tier.fee_bps > MAX_FEE_BPS {
                return Err(BridgeError::FeeTooHigh);
            }
            previous_max = Some(tier.max_volume);
        }
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        let old_tier_count = read_fee_tiers(&env).map_or(0, |old| old.len());
        let new_tier_count = tiers.len();
        save_fee_tiers(&env, &tiers);
        env.storage().instance().remove(&DataKey::TierRewardMultipliers);
        extend_instance_ttl(&env);
        env.events().publish(
            ("FeeTiersSet", old_tier_count, new_tier_count),
            (admin, tiers),
        );
        Ok(())
    }

    /// Returns the configured fee tiers.
    ///
    /// If no tiers have been set, returns a single synthetic tier covering the
    /// full volume range `[0, i128::MAX]` at the current global fee rate.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_fee_tiers(env: Env) -> Result<Vec<FeeTier>, BridgeError> {
        check_initialized(&env)?;
        Ok(read_fee_tiers(&env).unwrap_or_else(|| {
            let mut default_tiers = Vec::new(&env);
            default_tiers.push_back(FeeTier {
                min_volume: 0,
                max_volume: i128::MAX,
                fee_bps: read_fee_bps(&env),
            });
            default_tiers
        }))
    }

    /// Returns the fee tier that currently applies to `source`, based on their
    /// cumulative bridged volume.
    ///
    /// The returned `min_volume`/`max_volume` describe the matched tier's
    /// boundaries (or the full range `[0, i128::MAX]` if no tier matches),
    /// but `fee_bps` is the *effective* rate actually charged by the funding
    /// paths — i.e. the tier's rate after the global fee floor and the
    /// per-asset fee cap are applied, identical to what [`Self::query_effective_fee`]
    /// would compute for this `source`/`asset` pair. The raw, unclamped tier
    /// rate is never returned here, since a caller displaying this value as
    /// "your fee" would otherwise see a number higher than what is actually
    /// charged whenever the global rate or the asset's fee cap is lower than
    /// the matched tier's own `fee_bps`.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The address to look up.
    /// * `asset` (`Address`) — The token asset to scope the volume lookup to.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_current_tier(
        env: Env,
        source: Address,
        asset: Address,
    ) -> Result<FeeTier, BridgeError> {
        check_initialized(&env)?;
        let global_fee_bps = read_fee_bps(&env);
        let tier = find_current_tier(&env, &source, &asset).unwrap_or(FeeTier {
            min_volume: 0,
            max_volume: i128::MAX,
            fee_bps: global_fee_bps,
        });
        let tiered_fee_bps = get_tiered_fee_bps(&env, &source, &asset, global_fee_bps);
        let cap = read_asset_fee_cap(&env, &asset);
        let effective_fee_bps = tiered_fee_bps.min(cap);
        Ok(FeeTier {
            min_volume: tier.min_volume,
            max_volume: tier.max_volume,
            fee_bps: effective_fee_bps,
        })
    }

    // -----------------------------------------------------------------------
    // Cross-chain onboarding
    // -----------------------------------------------------------------------

    /// Adds admin-funded tokens to the liquidity reserve used by
    /// `fund_c_address_crosschain`.
    ///
    /// The asset must be whitelisted. The admin authorizes both this call and
    /// the token transfer from their account into the bridge. Reserve deposits
    /// are not accrued fees.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::InvalidAmount`] — `amount` ≤ 0.
    /// * [`BridgeError::AssetNotWhitelisted`] — `asset` has not been added.
    /// * [`BridgeError::ContractDeactivated`] — Contract has been deactivated.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` does not match the admin's
    ///   current nonce.
    pub fn fund_crosschain_reserve(
        env: Env,
        asset: Address,
        amount: i128,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_deactivated(&env)?;
        if amount <= 0 {
            return Err(BridgeError::InvalidAmount);
        }
        check_asset_whitelisted(&env, &asset)?;

        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        let token_client = token::Client::new(&env, &asset);
        token_client.transfer(&admin, &env.current_contract_address(), &amount);
        increment_crosschain_reserve(&env, &asset, amount)?;
        extend_instance_ttl(&env);

        env.events()
            .publish(("CrossChainReserveFunded", asset), (admin, amount));
        Ok(())
    }

    /// Withdraws unused cross-chain liquidity from the reserve to the admin.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::InvalidAmount`] — `amount` ≤ 0.
    /// * [`BridgeError::InsufficientCrossChainReserve`] — `amount` exceeds the
    ///   reserve balance.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` does not match the admin's
    ///   current nonce.
    pub fn withdraw_crosschain_reserve(
        env: Env,
        asset: Address,
        amount: i128,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        if amount <= 0 {
            return Err(BridgeError::InvalidAmount);
        }

        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        decrement_crosschain_reserve(&env, &asset, amount)?;
        let token_client = token::Client::new(&env, &asset);
        token_client.transfer(&env.current_contract_address(), &admin, &amount);
        extend_instance_ttl(&env);

        env.events()
            .publish(("CrossChainReserveWithdrawn", asset), (admin, amount));
        Ok(())
    }

    /// Credits a C-address from a cross-chain event, verified by M-of-N relayer signatures.
    ///
    /// This function allows off-chain relayers to bridge tokens that arrived
    /// on another chain (e.g. Ethereum, Solana) to a Soroban C-address.
    /// The admin must first deposit sufficient `asset` liquidity through
    /// `fund_crosschain_reserve`. Payouts debit this reserve, not accrued fees
    /// or timelocked funds.
    ///
    /// ## Payload Construction
    ///
    /// Relayers must sign `sha256(payload)` where:
    ///
    /// ```text
    /// nonce   = sha256(chain_id_be4 || tx_hash)
    /// payload = b"onboarding_bridge_crosschain_v2"
    ///        || network_id
    ///        || sha256(contract_strkey_bytes)
    ///        || chain_id_be4
    ///        || tx_hash
    ///        || sha256(target_strkey_bytes)
    ///        || sha256(asset_strkey_bytes)
    ///        || amount_be16
    ///        || nonce
    /// ```
    ///
    /// The leading domain tag, `network_id` (`env.ledger().network_id()`) and
    /// the hash of this contract's own strkey bind the attestation to this
    /// deployment: a signature produced for another bridge contract or another
    /// Stellar network is rejected with
    /// [`BridgeError::MetaTxInvalidSignature`].
    ///
    /// ## Parameters
    ///
    /// * `chain_id` (`u32`) — Numeric source-chain ID (e.g. 1 = Ethereum mainnet,
    ///   101 = Solana mainnet).
    /// * `tx_hash` (`BytesN<32>`) — A 32-byte identifier that must be unique
    ///   per source-chain *deposit event*, not per source-chain transaction.
    ///   A single source-chain transaction can emit multiple deposit events
    ///   (several `BridgeFund` logs, or a batch), and the nonce below is keyed
    ///   on `(chain_id, tx_hash)` alone — passing the raw transaction hash for
    ///   every event in the same transaction would collide on the first
    ///   event's nonce and every later event in that transaction would fail
    ///   with [`BridgeError::ReplayedNonce`] and never be credited. The
    ///   reference relayer (`relayer/index.ts`) therefore does NOT pass the
    ///   raw transaction hash; it derives a per-event value as:
    ///   - EVM sources: `sha256(raw_tx_hash_bytes || log_index_be4)`, where
    ///     `raw_tx_hash_bytes` are the 32 raw bytes of the log's own
    ///     `transactionHash` and `log_index_be4` is the log's `logIndex` as a
    ///     4-byte big-endian integer.
    ///   - Solana sources: `sha256(raw_signature_bytes || line_index_be4)`,
    ///     where `raw_signature_bytes` are the 64 raw bytes of the
    ///     transaction's base58-decoded signature and `line_index_be4` is the
    ///     0-based index of that `bridge_fund` log line within the
    ///     transaction's logs, as a 4-byte big-endian integer.
    ///   Third-party integrators must replicate one of these derivations (or
    ///   an equivalent per-event-unique scheme) rather than passing a raw
    ///   on-chain transaction hash.
    /// * `target` (`Address`) — The Soroban C-address to credit.
    /// * `asset` (`Address`) — Whitelisted token contract address.
    /// * `amount` (`i128`) — Gross amount (fee is deducted before crediting
    ///   `target` and accrued to the fee collector).
    /// * `sigs` (`Vec<RelayerSig>`) — At least `threshold` distinct relayer Ed25519
    ///   signatures over the payload hash (see above).
    ///
    /// # Authorization
    ///
    /// No Soroban `require_auth` — authentication is via Ed25519 signatures from
    /// registered relayers. The caller may be any account.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::InvalidAmount`] — `amount` ≤ 0 or below the configured
    ///   minimum transfer amount.
    /// * [`BridgeError::AddressBlocked`] — `target` is on the blocklist.
    /// * [`BridgeError::AddressNotAllowlisted`] — Allowlist mode on and `target`
    ///   is not allowlisted.
    /// * [`BridgeError::AssetNotWhitelisted`] — `asset` has not been added.
    /// * [`BridgeError::ReplayedNonce`] — This `(chain_id, tx_hash)` combination
    ///   has already been processed.
    /// * [`BridgeError::NotRelayer`] — A signature's pubkey is not a registered relayer.
    /// * [`BridgeError::MetaTxInvalidSignature`] — A registered relayer's signature is invalid.
    /// * [`BridgeError::DuplicateRelayerSignature`] — The same relayer pubkey
    ///   appears more than once in `sigs`.
    /// * [`BridgeError::BelowThreshold`] — No active relayers, a zero threshold,
    ///   or fewer than `threshold` valid signatures.
    /// * [`BridgeError::InvalidAddress`] — A strkey exceeds `MAX_STRKEY_LEN` (64) bytes.
    /// * [`BridgeError::InsufficientCrossChainReserve`] — The reserve cannot
    ///   cover the gross `amount`.
    /// * [`BridgeError::CrosschainLimitNotConfigured`] — `asset` has no
    ///   per-event and/or daily cross-chain payout cap configured; an admin
    ///   must set both via `set_crosschain_max_per_event` and
    ///   `set_crosschain_daily_limit` before this asset can be paid out
    ///   cross-chain.
    /// * [`BridgeError::CrosschainMaxPerEventExceeded`] — `amount` exceeds
    ///   the asset's configured per-event cap.
    /// * [`BridgeError::CrosschainDailyLimitExceeded`] — This call would push
    ///   the asset's rolling 24-hour cross-chain payout total over its cap.
    ///
    /// # Events
    ///
    /// * `("CrossChainFunded", target)` — data: `(chain_id, tx_hash, amount, fee, asset)`.
    ///   `tx_hash` here is the caller-supplied per-event identifier described
    ///   in the `tx_hash` parameter doc above, not necessarily a real
    ///   on-chain transaction hash an explorer would recognize.
    ///
    /// # Security Considerations
    ///
    /// The nonce is derived deterministically from `(chain_id, tx_hash)` and
    /// marked used before the token transfer, preventing replay attacks.
    /// The reserve is debited by the gross `amount`; the fee portion is
    /// credited to `accrued_fees` and `total_fees_collected` so it is
    /// withdrawable only by the fee collector via `withdraw_fees`, never by the
    /// admin through `withdraw_crosschain_reserve`. The event reports the same
    /// `fee` that was accrued.
    /// Ed25519 signatures are verified strictly before the nonce is consumed;
    /// invalid signatures return [`BridgeError::MetaTxInvalidSignature`].
    /// The contract verifies that `sigs` contains distinct pubkeys — a relayer
    /// submitting the same signature twice only counts once toward the
    /// threshold; duplicates are rejected with
    /// [`BridgeError::DuplicateRelayerSignature`].
    /// Every call is bounded by a per-event maximum and a rolling 24-hour
    /// aggregate cap on this asset's total cross-chain payout volume (see
    /// `set_crosschain_max_per_event` / `set_crosschain_daily_limit`), so a
    /// compromised or colluding relayer quorum cannot empty an asset's
    /// entire reserve in a single call or a short burst of calls. These caps
    /// must be explicitly configured per asset — an asset with no cap set is
    /// rejected rather than treated as unlimited. This does not add a
    /// time-delay for large payouts; it only bounds their size and rate.
    pub fn fund_c_address_crosschain(
        env: Env,
        chain_id: u32,
        tx_hash: BytesN<32>,
        target: Address,
        asset: Address,
        amount: i128,
        sigs: Vec<RelayerSig>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_paused(&env)?;
        if amount <= 0 || amount < read_asset_minimum_amount(&env, &asset) {
            return Err(BridgeError::InvalidAmount);
        }
        check_access(&env, &target)?;
        check_asset_whitelisted(&env, &asset)?;
        // Issue #1165: bound this path's exposure before doing any signature
        // verification work — a quorum of valid relayer signatures alone
        // previously had no limit beyond the reserve balance.
        check_crosschain_payout_limits(&env, &asset, amount)?;
        let threshold = relayer_threshold(&env);
        if threshold == 0 || relayer_count(&env) == 0 {
            return Err(BridgeError::BelowThreshold);
        }

        let tx_hash_bytes: soroban_sdk::Bytes = tx_hash.clone().into();
        let nonce = derive_crosschain_nonce(&env, chain_id, &tx_hash);
        if is_nonce_used(&env, &nonce) {
            return Err(BridgeError::ReplayedNonce);
        }

        let mut addr_buf = [0u8; MAX_STRKEY_LEN];
        let tgt_str = target.clone().to_string();
        let tlen = tgt_str.len() as usize;
        if tlen > MAX_STRKEY_LEN {
            return Err(BridgeError::InvalidAddress);
        }
        tgt_str.copy_into_slice(&mut addr_buf[..tlen]);
        let tgt_raw = soroban_sdk::Bytes::from_slice(&env, &addr_buf[..tlen]);
        let tgt_hash: soroban_sdk::Bytes = env.crypto().sha256(&tgt_raw).into();

        let ast_str = asset.clone().to_string();
        let alen = ast_str.len() as usize;
        if alen > MAX_STRKEY_LEN {
            return Err(BridgeError::InvalidAddress);
        }
        ast_str.copy_into_slice(&mut addr_buf[..alen]);
        let ast_raw = soroban_sdk::Bytes::from_slice(&env, &addr_buf[..alen]);
        let ast_hash: soroban_sdk::Bytes = env.crypto().sha256(&ast_raw).into();

        let nonce_bytes: soroban_sdk::Bytes = nonce.clone().into();

        let contract_str = env.current_contract_address().to_string();
        let clen = contract_str.len() as usize;
        if clen > MAX_STRKEY_LEN {
            return Err(BridgeError::InvalidAddress);
        }
        contract_str.copy_into_slice(&mut addr_buf[..clen]);
        let contract_raw = soroban_sdk::Bytes::from_slice(&env, &addr_buf[..clen]);
        let contract_hash: soroban_sdk::Bytes = env.crypto().sha256(&contract_raw).into();

        let mut payload = soroban_sdk::Bytes::new(&env);
        payload.extend_from_slice(CROSSCHAIN_DOMAIN_TAG);
        payload.append(&env.ledger().network_id());
        payload.append(&contract_hash);
        payload.extend_from_array(&chain_id.to_be_bytes());
        payload.append(&tx_hash_bytes);
        payload.append(&tgt_hash);
        payload.append(&ast_hash);
        payload.extend_from_array(&amount.to_be_bytes());
        payload.append(&nonce_bytes);
        let payload_hash: BytesN<32> = env.crypto().sha256(&payload).into();

        let mut seen: Vec<BytesN<32>> = Vec::new(&env);
        for sig in sigs.iter() {
            if !is_relayer(&env, &sig.pubkey) {
                return Err(BridgeError::NotRelayer);
            }
            if seen.contains(&sig.pubkey) {
                return Err(BridgeError::DuplicateRelayerSignature);
            }
            seen.push_back(sig.pubkey.clone());
            // Issue #1164 considered switching this to the host's
            // `env.crypto().ed25519_verify`, which is metered (unlike this
            // guest-side dalek call) and so would show up correctly in gas
            // benchmarks. It is intentionally NOT used here: that host
            // function panics on an invalid signature rather than returning
            // a `Result` (see `soroban_sdk::crypto::Crypto::ed25519_verify`'s
            // own "Panics" doc), which is exactly the unrecoverable-trap
            // behavior issue #796 moved this contract away from. A single
            // bad signature in `sigs` would abort the whole call with a
            // generic host trap instead of this `MetaTxInvalidSignature`
            // error. Benchmarking this call accurately therefore requires
            // measuring the compiled contract WASM (see `benchmarks.rs`'s
            // `register_bridge_wasm`), not switching verification backends.
            let verifying_key = VerifyingKey::from_bytes(&sig.pubkey.to_array())
                .map_err(|_| BridgeError::MetaTxInvalidSignature)?;
            let signature = Signature::from_bytes(&sig.signature.to_array());
            verifying_key
                .verify_strict(&payload_hash.to_array(), &signature)
                .map_err(|_| BridgeError::MetaTxInvalidSignature)?;
        }
        if seen.len() < threshold {
            return Err(BridgeError::BelowThreshold);
        }

        // Cross-chain payouts spend pre-funded reserve liquidity, so the fee is
        // charged against the reserve and accrued to the fee collector rather
        // than left in the reserve for the admin to withdraw.
        let global_fee_bps = read_fee_bps(&env);
        let effective_fee_bps = get_effective_fee_bps(&env, &asset, global_fee_bps);
        let fee = calculate_fee(amount, effective_fee_bps)?;
        let net_amount = safe_math::safe_sub(amount, fee)?;
        decrement_crosschain_reserve(&env, &asset, amount)?;
        mark_nonce_used(&env, &nonce);

        if net_amount > 0 {
            let token_client = token::Client::new(&env, &asset);
            token_client.transfer(&env.current_contract_address(), &target, &net_amount);
        }
        update_asset_counters_split(&env, &asset, fee, fee, net_amount)?;
        let remaining = read_crosschain_reserve(&env, &asset);
        let watermark_key = DataKey::ReserveLowWatermark(asset.clone());
        let watermark: i128 = env.storage().persistent().get(&watermark_key).unwrap_or(0);
        if env.storage().persistent().has(&watermark_key) {
            extend_persistent_key(&env, &watermark_key, read_max_persistent_ttl(&env));
        }
        // Gross amount was just debited; a refill naturally re-arms this crossing.
        if remaining < watermark && safe_math::safe_add(remaining, amount)? >= watermark {
            env.events().publish(("ReserveLow", asset.clone()), (remaining, watermark));
        }
        mint_loyalty_tokens(&env, &target, &asset, net_amount);
        extend_instance_ttl(&env);

        env.events().publish(
            ("CrossChainFunded", target),
            (chain_id, tx_hash, amount, fee, asset),
        );
        Ok(())
    }

    /// Returns whether a cross-chain `(chain_id, tx_hash)` event has already
    /// been processed by `fund_c_address_crosschain`.
    ///
    /// The nonce is derived exactly as in `fund_c_address_crosschain`:
    /// `sha256(chain_id_be4 || tx_hash)`. Relayers can use this to skip
    /// re-submitting an event that has already been credited.
    ///
    /// # Arguments
    ///
    /// * `chain_id` (`u32`) — Numeric source-chain ID.
    /// * `tx_hash` (`BytesN<32>`) — The same per-event identifier that was (or
    ///   would be) passed to `fund_c_address_crosschain` — see that
    ///   function's `tx_hash` parameter doc; this is NOT necessarily the raw
    ///   on-chain transaction hash.
    ///
    /// # Authorization
    ///
    /// None — read-only.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_crosschain_processed(
        env: Env,
        chain_id: u32,
        tx_hash: BytesN<32>,
    ) -> Result<bool, BridgeError> {
        check_initialized(&env)?;
        let nonce = derive_crosschain_nonce(&env, chain_id, &tx_hash);
        Ok(is_nonce_used(&env, &nonce))
    }

    /// Registers an Ed25519 public key as a trusted relayer.
    ///
    /// Registered relayers may contribute signatures to `fund_c_address_crosschain`.
    /// Adding the same public key twice is idempotent.
    ///
    /// # Arguments
    ///
    /// * `pubkey` (`BytesN<32>`) — Ed25519 public key of the relayer.
    /// * `nonce` (`Option<u64>`) — Optional sequential admin nonce.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` does not match the stored
    ///   admin nonce.
    /// * [`BridgeError::InvalidPubkey`] — `pubkey` is not a valid, non-weak
    ///   Ed25519 public key.
    ///
    /// # Events
    ///
    /// * `("RelayerAdded",)` — data: `(admin, pubkey)`
    pub fn add_relayer(
        env: Env,
        pubkey: BytesN<32>,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        extend_instance_ttl(&env);
        add_relayer(&env, &pubkey)?;
        env.events().publish(("RelayerAdded",), (admin, pubkey));
        Ok(())
    }

    /// Removes a relayer from the trusted set.
    ///
    /// The removal is rejected if it would remove the last active relayer or
    /// reduce the relayer count below the current threshold.
    ///
    /// # Arguments
    ///
    /// * `pubkey` (`BytesN<32>`) — Ed25519 public key of the relayer to remove.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::BelowThreshold`] — Removing this relayer would remove
    ///   the last relayer or drop the count below the required threshold.
    ///
    /// Removing a `pubkey` that is not a registered relayer is a no-op: it
    /// succeeds and emits no event.
    ///
    /// # Events
    ///
    /// * `("RelayerRemoved",)` — data: `(admin, pubkey)`, emitted only when
    ///   `pubkey` was a registered relayer.
    pub fn remove_relayer(
        env: Env,
        pubkey: BytesN<32>,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        let was_registered = is_relayer(&env, &pubkey);
        if was_registered {
            let count = relayer_count(&env);
            if count <= 1 || count.saturating_sub(1) < relayer_threshold(&env) {
                return Err(BridgeError::BelowThreshold);
            }
        }
        remove_relayer(&env, &pubkey);
        extend_instance_ttl(&env);
        if was_registered {
            env.events().publish(("RelayerRemoved",), (admin, pubkey));
        }
        Ok(())
    }

    /// Sets the minimum number of relayer signatures required to process a
    /// cross-chain funding event.
    ///
    /// # Arguments
    ///
    /// * `threshold` (`u32`) — Must be greater than zero and ≤ the current number
    ///   of registered relayers.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ThresholdExceedsRelayers`] — `threshold` is zero or
    ///   greater than the number of registered relayers.
    pub fn set_relayer_threshold(
        env: Env,
        threshold: u32,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        if threshold == 0 || threshold > relayer_count(&env) {
            return Err(BridgeError::ThresholdExceedsRelayers);
        }
        let old_threshold = relayer_threshold(&env);
        save_relayer_threshold(&env, threshold);
        extend_instance_ttl(&env);
        env.events()
            .publish(("RelayerThresholdChanged", old_threshold, threshold), (admin,));
        Ok(())
    }

    /// Returns the current M-of-N relayer signature threshold.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_relayer_threshold(env: Env) -> Result<u32, BridgeError> {
        check_initialized(&env)?;
        Ok(relayer_threshold(&env))
    }

    pub fn replace_relayer(env: Env, old_pubkey: BytesN<32>, new_pubkey: BytesN<32>) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        if !is_relayer(&env, &old_pubkey) { return Err(BridgeError::NotRelayer); }
        validate_pubkey(&new_pubkey)?;
        if old_pubkey == new_pubkey || is_relayer(&env, &new_pubkey) {
            return Err(BridgeError::Unauthorized);
        }
        remove_relayer(&env, &old_pubkey);
        add_relayer(&env, &new_pubkey)?;
        extend_persistent_key(&env, &DataKey::Relayer(new_pubkey.clone()), read_max_persistent_ttl(&env));
        extend_instance_ttl(&env);
        env.events().publish(("RelayerReplaced",), (admin, old_pubkey, new_pubkey));
        Ok(())
    }

    pub fn set_fee_tiers_with_rewards(env: Env, tiers: Vec<FeeTier>, multipliers: Vec<u32>, nonce: Option<u64>) -> Result<(), BridgeError> {
        if tiers.len() != multipliers.len() { return Err(BridgeError::MismatchedArrays); }
        for multiplier in multipliers.iter() {
            if multiplier > 100_000 { return Err(BridgeError::InvalidFeeBps); }
        }
        Self::set_fee_tiers(env.clone(), tiers, nonce)?;
        env.storage().instance().set(&DataKey::TierRewardMultipliers, &multipliers);
        env.events().publish(("TierRewardsSet",), multipliers);
        Ok(())
    }

    pub fn query_loyalty_multiplier(env: Env, source: Address, asset: Address) -> u32 {
        loyalty_multiplier(&env, &source, &asset)
    }

    pub fn set_reserve_low_watermark(env: Env, asset: Address, amount: i128) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        if amount < 0 { return Err(BridgeError::InvalidAmount); }
        let key = DataKey::ReserveLowWatermark(asset.clone());
        env.storage().persistent().set(&key, &amount);
        extend_persistent_key(&env, &key, read_max_persistent_ttl(&env));
        extend_instance_ttl(&env);
        env.events().publish(("ReserveWatermarkSet", asset), (admin, amount));
        Ok(())
    }

    pub fn query_reserve_low_watermark(env: Env, asset: Address) -> i128 {
        let key = DataKey::ReserveLowWatermark(asset);
        let amount = env.storage().persistent().get(&key).unwrap_or(0);
        if env.storage().persistent().has(&key) {
            extend_persistent_key(&env, &key, read_max_persistent_ttl(&env));
        }
        amount
    }

    /// No refund is needed: commit_fund holds a hash, not a token deposit.
    pub fn purge_expired_commitment(env: Env, id: u64) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        let entry = read_commitment(&env, id).ok_or(BridgeError::CommitmentNotFound)?;
        if entry.revealed { return Err(BridgeError::CommitmentAlreadyRevealed); }
        if env.ledger().timestamp() <= entry.deadline { return Err(BridgeError::CommitmentNotMatured); }
        env.storage().persistent().remove(&DataKey::Commitment(id));
        extend_instance_ttl(&env);
        env.events().publish(("CommitmentPurged",), (id, entry.source));
        Ok(())
    }

    /// Returns `true` if `pubkey` is a registered relayer.
    ///
    /// # Arguments
    ///
    /// * `pubkey` (`BytesN<32>`) — Ed25519 public key to check.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_is_relayer(env: Env, pubkey: BytesN<32>) -> Result<bool, BridgeError> {
        check_initialized(&env)?;
        Ok(is_relayer(&env, &pubkey))
    }

    // -----------------------------------------------------------------------
    // Timelocked funding
    // -----------------------------------------------------------------------

    /// Creates a time-gated funding record.
    ///
    /// Transfers `amount` from `source` into the contract immediately. The
    /// tokens remain locked until `release_time`, at which point `target` may
    /// call `claim_timelocked` to receive the net amount (after fee deduction).
    /// This entry point releases the full amount in one claim; use
    /// `fund_c_address_timelocked_with_vesting` for linear vesting.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The address depositing the tokens. Must authorise.
    /// * `target` (`Address`) — The address that may claim the tokens after
    ///   `release_time`.
    /// * `asset` (`Address`) — The whitelisted token contract.
    /// * `amount` (`i128`) — Gross amount to lock. Must be > 0.
    /// * `release_time` (`u64`) — Unix timestamp (seconds) after which the
    ///   tokens may be claimed. Must be strictly in the future.
    /// * `cliff_time` (`u64`) — Unix timestamp (seconds) before which nothing
    ///   may be claimed. Pass `0` for no cliff (vesting starts at deposit
    ///   time). If > 0 it must be ≤ `release_time`.
    /// * `nonce` (`Option<u64>`) — Optional sequential nonce for `source`.
    /// * `deadline` (`Option<u64>`) — Optional Unix timestamp (seconds) after
    ///   which the call is rejected. Pass `None` for no expiry.
    ///
    /// # Vesting
    ///
    /// The legacy entry point retains its one-time release behavior.
    ///
    /// # Authorization
    ///
    /// Requires `source.require_auth()`.
    ///
    /// # Returns
    ///
    /// The numeric ID of the newly created timelock entry. Use this ID with
    /// `claim_timelocked` and `query_timelocked`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::TransactionExpired`] — `deadline` is in the past.
    /// * [`BridgeError::InvalidAmount`] — `amount` ≤ 0 or below the configured
    ///   minimum transfer amount.
    /// * [`BridgeError::DailyLimitExceeded`] — Transfer would exceed `source`'s
    ///   daily limit for this asset.
    /// * [`BridgeError::InvalidReleaseTime`] — `release_time` ≤ current timestamp,
    ///   `release_time` > current timestamp + `MAX_TIMELOCK_DELAY_SECONDS`
    ///   (~10 years), or `cliff_time > release_time`.
    /// * [`BridgeError::AddressBlocked`] — `target` is on the blocklist.
    /// * [`BridgeError::AddressNotAllowlisted`] — Allowlist mode on and `target`
    ///   is not allowlisted.
    /// * [`BridgeError::AssetNotWhitelisted`] — `asset` has not been added.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` mismatch.
    ///
    /// # Events
    ///
    /// * `("TimelockCreated", source, target)` — data:
    ///   `(id, amount, asset, release_time, cliff_time)`
    ///
    /// # Security Considerations
    ///
    /// The fee rate applied is the rate at **claim time**, not deposit time.
    /// If the global fee rate changes between deposit and claim, the net amount
    /// received by `target` may differ from the amount at deposit time.
    /// The deposit credits `source`'s bridged volume for `asset`, so the
    /// volume fee tier in effect at claim time applies to the claim.
    pub fn fund_c_address_timelocked(
        env: Env,
        source: Address,
        target: Address,
        asset: Address,
        amount: i128,
        release_time: u64,
        cliff_time: u64,
        nonce: Option<u64>,
        deadline: Option<u64>,
    ) -> Result<u64, BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        fund_timelocked_inner(
            &env,
            source,
            target,
            asset,
            amount,
            release_time,
            cliff_time,
            None,
            nonce,
            deadline,
        )
    }

    /// Creates a linear vesting entry whose gross amount vests between
    /// `cliff_time` (or deposit time when zero) and `vesting_end`.
    ///
    /// Claims may begin at the vesting start, but cannot release more than has
    /// vested. `release_time` remains the cancellation boundary; reclaim grace
    /// starts at `vesting_end`.
    pub fn fund_c_address_timelocked_with_vesting(
        env: Env,
        source: Address,
        target: Address,
        asset: Address,
        amount: i128,
        release_time: u64,
        cliff_time: u64,
        vesting_end: u64,
        nonce: Option<u64>,
        deadline: Option<u64>,
    ) -> Result<u64, BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        fund_timelocked_inner(
            &env,
            source,
            target,
            asset,
            amount,
            release_time,
            cliff_time,
            Some(vesting_end),
            nonce,
            deadline,
        )
    }

    /// Claims the newly vested portion of a timelock entry, releasing net
    /// tokens to `target`.
    ///
    /// The effective fee at the time of claiming is deducted from the released
    /// gross amount. Partial claims update `claimed_amount`; the entry is marked
    /// `claimed = true` once its full amount has been released.
    ///
    /// # Arguments
    ///
    /// * `id` (`u64`) — The timelock entry ID returned by `fund_c_address_timelocked`.
    ///
    /// # Authorization
    ///
    /// Requires `target.require_auth()` (the recipient of the timelock entry).
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused and not deactivated.
    /// * [`BridgeError::TimelockNotFound`] — No entry exists for `id`.
    /// * [`BridgeError::TimelockNotMatured`] — No newly vested amount is
    ///   available to claim.
    /// * [`BridgeError::Unauthorized`] — The entry has already been claimed.
    ///
    /// # Events
    ///
    /// * `("TimelockClaimed", target)` — data: `(id, net_amount, fee, asset)`
    ///
    /// # Security Considerations
    ///
    /// The updated claimed amount is persisted before the token transfer. Because
    /// Soroban execution is single-threaded within a ledger, this effectively
    /// prevents re-entrancy. The fee rate is the **current** global rate at
    /// claim time, which may differ from the rate at deposit time, reduced by
    /// `entry.source`'s volume fee tier (if any) and capped by the asset fee cap.
    /// Claims remain available after emergency deactivation so existing
    /// timelock deposits are not stranded.
    pub fn claim_timelocked(env: Env, id: u64) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        claim_timelocked_inner(&env, id)
    }

    /// Claims several matured timelock entries atomically.
    ///
    /// At most `MAX_TIMELOCK_CLAIM_BATCH_SIZE` (25) IDs may be supplied. A
    /// failure in any entry reverts the entire batch.
    pub fn batch_claim_timelocked(env: Env, ids: Vec<u64>) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        if ids.len() > MAX_TIMELOCK_CLAIM_BATCH_SIZE {
            return Err(BridgeError::TimelockClaimBatchTooLarge);
        }
        for id in ids.iter() {
            claim_timelocked_inner(&env, id)?;
        }
        Ok(())
    }

    /// Cancels a timelock entry before its `release_time` and refunds the
    /// remaining gross amount to `source`.
    ///
    /// # Arguments
    ///
    /// * `id` (`u64`) — The timelock entry ID returned by `fund_c_address_timelocked`.
    ///
    /// # Authorization
    ///
    /// Requires `source.require_auth()` (the depositor of the entry).
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused and not deactivated.
    /// * [`BridgeError::TimelockNotFound`] — No entry exists for `id`.
    /// * [`BridgeError::Unauthorized`] — The entry was already claimed or cancelled.
    /// * [`BridgeError::TimelockNotMatured`] — `release_time` has already passed;
    ///   use `reclaim_timelocked` after the grace period instead.
    ///
    /// # Events
    ///
    /// * `("TimelockCancelled", source)` — data: `(id, amount, asset)`
    pub fn cancel_timelocked(env: Env, id: u64) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_recovery_allowed(&env)?;

        let mut entry = read_timelock_entry(&env, id).ok_or(BridgeError::TimelockNotFound)?;
        if entry.claimed || entry.cancelled {
            return Err(BridgeError::Unauthorized);
        }
        if env.ledger().timestamp() >= entry.release_time {
            return Err(BridgeError::TimelockNotMatured);
        }
        entry.source.require_auth();
        let refund_amount = safe_math::safe_sub(entry.amount, entry.claimed_amount)?;

        entry.cancelled = true;
        save_timelock_entry(&env, id, &entry);
        env.storage()
            .persistent()
            .remove(&DataKey::TimelockVesting(id));

        decrement_locked_timelock(&env, &entry.asset, refund_amount)?;
        if refund_amount > 0 {
            let token_client = token::Client::new(&env, &entry.asset);
            token_client.transfer(&env.current_contract_address(), &entry.source, &refund_amount);
        }
        extend_instance_ttl(&env);

        env.events().publish(
            ("TimelockCancelled", entry.source.clone()),
            (id, refund_amount, entry.asset.clone()),
        );
        Ok(())
    }

    /// Reclaims the remaining gross amount after the reclaim grace period.
    /// For linear entries, the period starts at `vesting_end`; for legacy
    /// entries, it starts at `release_time`.
    ///
    /// # Arguments
    ///
    /// * `id` (`u64`) — The timelock entry ID returned by `fund_c_address_timelocked`.
    ///
    /// # Authorization
    ///
    /// Requires `source.require_auth()` (the depositor of the entry).
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused and not deactivated.
    /// * [`BridgeError::TimelockNotFound`] — No entry exists for `id`.
    /// * [`BridgeError::Unauthorized`] — The entry was already claimed or cancelled.
    /// * [`BridgeError::TimelockNotMatured`] — The grace period has not elapsed yet.
    ///
    /// # Events
    ///
    /// * `("TimelockReclaimed", source)` — data: `(id, amount, asset)`
    pub fn reclaim_timelocked(env: Env, id: u64) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_recovery_allowed(&env)?;

        let mut entry = read_timelock_entry(&env, id).ok_or(BridgeError::TimelockNotFound)?;
        if entry.claimed || entry.cancelled {
            return Err(BridgeError::Unauthorized);
        }
        let reclaimable_at = read_timelock_vesting(&env, id)
            .map(|(_, end)| end)
            .unwrap_or(entry.release_time)
            .saturating_add(RECLAIM_GRACE_SECONDS);
        if env.ledger().timestamp() < reclaimable_at {
            return Err(BridgeError::TimelockNotMatured);
        }
        entry.source.require_auth();
        let refund_amount = safe_math::safe_sub(entry.amount, entry.claimed_amount)?;

        entry.cancelled = true;
        save_timelock_entry(&env, id, &entry);
        env.storage()
            .persistent()
            .remove(&DataKey::TimelockVesting(id));

        decrement_locked_timelock(&env, &entry.asset, refund_amount)?;
        if refund_amount > 0 {
            let token_client = token::Client::new(&env, &entry.asset);
            token_client.transfer(&env.current_contract_address(), &entry.source, &refund_amount);
        }
        extend_instance_ttl(&env);

        env.events().publish(
            ("TimelockReclaimed", entry.source.clone()),
            (id, refund_amount, entry.asset.clone()),
        );
        Ok(())
    }

    /// Returns the timelock entry for `id`.
    ///
    /// # Arguments
    ///
    /// * `id` (`u64`) — The timelock entry ID.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::TimelockNotFound`] — No entry exists for `id`.
    pub fn query_timelocked(env: Env, id: u64) -> Result<TimelockEntry, BridgeError> {
        read_timelock_entry(&env, id).ok_or(BridgeError::TimelockNotFound)
    }

    /// Configure the depositor's cancellation grace window in ledgers.
    pub fn set_timelock_cancel_window(env: Env, ledgers: u32, nonce: Option<u64>) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        if ledgers > MAX_TIMELOCK_CANCEL_WINDOW_LEDGERS { return Err(BridgeError::InvalidTtl); }
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        env.storage().instance().set(&DataKey::TimelockCancelWindow, &ledgers);
        extend_instance_ttl(&env);
        Ok(())
    }

    /// Returns the configured cancellation grace window in ledgers.
    pub fn query_timelock_cancel_window(env: Env) -> u32 { read_timelock_cancel_window(&env) }

    // -----------------------------------------------------------------------
    // TTL management
    // -----------------------------------------------------------------------

    /// Extends the instance-storage TTL to ensure contract state does not expire.
    ///
    /// `ttl` is capped at `MAX_ALLOWED_TTL` (3 110 400 ledgers, ~180 days),
    /// which matches the network's `max_entry_ttl`.
    /// The instance entry is always extended to the requested TTL, and the
    /// emitted `actual_ttl` is the resulting TTL read back from storage.
    ///
    /// # Arguments
    ///
    /// * `ttl` (`u32`) — Desired TTL in ledgers. Values below
    ///   `MIN_ALLOWED_TTL` are rejected; larger values are capped at the
    ///   configured `MaxInstanceTtl`.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    ///
    /// # Events
    ///
    /// * `("InstanceTtlExtended",)` — data: `(admin, actual_ttl)`
    pub fn extend_instance_ttl(
        env: Env,
        ttl: u32,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        let max_ttl = persistent_ttl_request(ttl, read_max_instance_ttl(&env))?;
        env.storage().instance().extend_ttl(max_ttl, max_ttl);
        let actual_ttl = env.storage().instance().get_ttl();
        env.events()
            .publish(("InstanceTtlExtended",), (admin, actual_ttl));
        Ok(())
    }

    /// Extends the persistent-storage TTL for the per-asset counters and
    /// cross-chain reserve entry associated with `key_asset`.
    ///
    /// Only keys that already exist in storage are extended; missing keys are
    /// silently skipped.
    ///
    /// # Arguments
    ///
    /// * `key_asset` (`Address`) — The asset whose persistent counters should
    ///   have their TTL extended.
    /// * `ttl` (`u32`) — Desired TTL in ledgers. Values below
    ///   `MIN_ALLOWED_TTL` are rejected; larger values are capped at the
    ///   configured `MaxPersistentTtl`.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    ///
    /// # Events
    ///
    /// * `("PersistentTtlExtended",)` — data: `(admin, key_asset, actual_ttl)`
    pub fn extend_persistent_ttl(
        env: Env,
        key_asset: Address,
        ttl: u32,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        let max_ttl = persistent_ttl_request(ttl, read_max_persistent_ttl(&env))?;
        let key = DataKey::AssetStats(key_asset.clone());
        let mut actual_ttl = max_ttl;
        if env.storage().persistent().has(&key) {
            actual_ttl = extend_persistent_key(&env, &key, max_ttl);
        }
        let reserve_key = DataKey::CrossChainReserve(key_asset.clone());
        if env.storage().persistent().has(&reserve_key) {
            actual_ttl = extend_persistent_key(&env, &reserve_key, max_ttl);
        }
        let fee_cap_key = DataKey::AssetFeeCap(key_asset.clone());
        if env.storage().persistent().has(&fee_cap_key) {
            actual_ttl = extend_persistent_key(&env, &fee_cap_key, max_ttl);
        }
        env.events()
            .publish(("PersistentTtlExtended",), (admin, key_asset, actual_ttl));
        Ok(())
    }

    /// Extends the persistent-storage TTL for a specific timelock entry.
    ///
    /// `extend_persistent_ttl` only ever covered per-asset counter keys, so a
    /// long-dated `TimelockEntry` (see `fund_c_address_timelocked`) had no way
    /// to have its TTL refreshed and could be archived by the network before
    /// `release_time`, making it permanently unclaimable. Call this
    /// periodically for any timelock whose `release_time` is far in the future.
    ///
    /// # Arguments
    ///
    /// * `id` (`u64`) — The timelock entry ID, as returned by
    ///   `fund_c_address_timelocked`.
    /// * `ttl` (`u32`) — Desired TTL in ledgers. Values below
    ///   `MIN_ALLOWED_TTL` are rejected; larger values are capped at the
    ///   configured `MaxPersistentTtl`.
    ///
    /// # Authorization
    ///
    /// No authorization is required because this operation only pays rent and
    /// does not change contract state.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::TimelockNotFound`] — No entry exists for `id`.
    ///
    /// # Events
    ///
    /// * `("TimelockTtlExtended",)` — data: `(id, actual_ttl)`
    pub fn extend_timelock_ttl(env: Env, id: u64, ttl: u32) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        let key = DataKey::Timelock(id);
        if !env.storage().persistent().has(&key) {
            return Err(BridgeError::TimelockNotFound);
        }
        let max_ttl = persistent_ttl_request(ttl, read_max_persistent_ttl(&env))?;
        let mut actual_ttl = extend_persistent_key(&env, &key, max_ttl);
        let vesting_key = DataKey::TimelockVesting(id);
        if env.storage().persistent().has(&vesting_key) {
            actual_ttl = extend_persistent_key(&env, &vesting_key, max_ttl);
        }
        env.events()
            .publish(("TimelockTtlExtended",), (id, actual_ttl));
        Ok(())
    }

    /// Extends the persistent-storage TTL for a specific commit-reveal entry.
    ///
    /// # Arguments
    ///
    /// * `id` (`u64`) — The commitment ID, as returned by `commit_fund`.
    /// * `ttl` (`u32`) — Desired TTL in ledgers, capped at `MaxPersistentTtl`.
    ///
    /// # Authorization
    ///
    /// No authorization is required because this operation only pays rent and
    /// does not change contract state.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::CommitmentNotFound`] — No entry exists for `id`.
    ///
    /// # Events
    ///
    /// * `("CommitmentTtlExtended",)` — data: `(id, actual_ttl)`
    pub fn extend_commitment_ttl(env: Env, id: u64, ttl: u32) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        let key = DataKey::Commitment(id);
        if !env.storage().persistent().has(&key) {
            return Err(BridgeError::CommitmentNotFound);
        }
        let max_ttl = persistent_ttl_request(ttl, read_max_persistent_ttl(&env))?;
        let actual_ttl = extend_persistent_key(&env, &key, max_ttl);
        touch_owner_index(&env, false, id, max_ttl);
        let delay = DataKey::CommitmentDelay(id);
        if env.storage().persistent().has(&delay) { extend_persistent_key(&env, &delay, max_ttl); }
        env.events()
            .publish(("CommitmentTtlExtended",), (id, actual_ttl));
        Ok(())
    }

    /// Extends the persistent-storage TTL for a registered relayer's entry.
    ///
    /// # Arguments
    ///
    /// * `pubkey` (`BytesN<32>`) — The relayer's Ed25519 public key.
    /// * `ttl` (`u32`) — Desired TTL in ledgers (capped at `MAX_ALLOWED_TTL`).
    ///
    /// # Authorization
    ///
    /// No authorization is required because this operation only pays rent and
    /// does not change contract state.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::NotRelayer`] — `pubkey` is not a registered relayer.
    ///
    /// # Events
    ///
    /// * `("RelayerTtlExtended",)` — data: `(pubkey, actual_ttl)`
    pub fn extend_relayer_ttl(env: Env, pubkey: BytesN<32>, ttl: u32) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        let key = DataKey::Relayer(pubkey.clone());
        if !env.storage().persistent().has(&key) {
            return Err(BridgeError::NotRelayer);
        }
        let max_ttl = persistent_ttl_request(ttl, read_max_persistent_ttl(&env))?;
        let actual_ttl = extend_persistent_key(&env, &key, max_ttl);
        env.events()
            .publish(("RelayerTtlExtended",), (pubkey, actual_ttl));
        Ok(())
    }

    /// Extends the persistent-storage TTL for all per-`(source, asset)` and
    /// per-`source` keys used by the core funding paths: `SourceDailyLimit`,
    /// `UserDeposit`, `SourceBridgedVolume`, the sequential `Nonce`, and the
    /// auth-entry `AuthNonce` counter.
    ///
    /// `DailyUsage` is intentionally excluded: it lives in temporary storage
    /// and expires on its own once the window it tracks has passed.
    ///
    /// Only keys that already exist in storage are extended; missing keys are
    /// silently skipped, mirroring `extend_persistent_ttl`.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The address whose per-source entries should
    ///   have their TTL extended.
    /// * `asset` (`Address`) — The asset half of the `(source, asset)` keys.
    /// * `ttl` (`u32`) — Desired TTL in ledgers (capped at `MAX_ALLOWED_TTL`).
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    ///
    /// # Events
    ///
    /// * `("SourcePersistentTtlExtended",)` — data: `(admin, source, asset, actual_ttl)`
    pub fn extend_source_persistent_ttl(
        env: Env,
        source: Address,
        asset: Address,
        ttl: u32,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        let max_ttl = persistent_ttl_request(ttl, read_max_persistent_ttl(&env))?;
        let mut actual_ttl = max_ttl;
        for key in [
            DataKey::SourceDailyLimit(source.clone(), asset.clone()),
            DataKey::UserDeposit(source.clone(), asset.clone()),
            DataKey::SourceBridgedVolume(source.clone(), asset.clone()),
            DataKey::Nonce(source.clone()),
            DataKey::AuthNonce(source.clone()),
            DataKey::Blocked(source.clone()),
            DataKey::Allowlisted(source.clone()),
            DataKey::MetaSigner(source.clone()),
        ] {
            if env.storage().persistent().has(&key) {
                actual_ttl = extend_persistent_key(&env, &key, max_ttl);
            }
        }
        env.events().publish(
            ("SourcePersistentTtlExtended",),
            (admin, source, asset, actual_ttl),
        );
        Ok(())
    }

    /// Overrides the maximum instance-storage TTL used by the internal
    /// `extend_instance_ttl` helper called on every mutating operation.
    ///
    /// Values above `MAX_ALLOWED_TTL` are silently capped. Values below
    /// `MIN_ALLOWED_TTL` are rejected outright: a max of `0` (or any very
    /// small value) would make the internal extension threshold `0` too,
    /// effectively disabling TTL extension and risking near-term expiry of all
    /// instance data.
    ///
    /// # Arguments    ///
    /// * `ttl` (`u32`) — New maximum in ledgers. Must be ≥ `MIN_ALLOWED_TTL`.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::InvalidTtl`] — `ttl` is below `MIN_ALLOWED_TTL`.
    pub fn set_max_instance_ttl(
        env: Env,
        ttl: u32,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;
        if ttl < MIN_ALLOWED_TTL {
            return Err(BridgeError::InvalidTtl);
        }
        let capped = if ttl > MAX_ALLOWED_TTL {
            MAX_ALLOWED_TTL
        } else {
            ttl
        };
        let old_ttl = read_max_instance_ttl(&env);
        env.storage()
            .instance()
            .set(&DataKey::MaxInstanceTtl, &capped);
        extend_instance_ttl(&env);
        env.events()
            .publish(("MaxInstanceTtlChanged", old_ttl, capped), (admin,));
        Ok(())
    }

    /// Overrides the maximum persistent-storage TTL used by `extend_persistent_ttl`.
    ///
    /// Values above `MAX_ALLOWED_TTL` are silently capped. Values below
    /// `MIN_ALLOWED_TTL` are rejected for the same reason as
    /// `set_max_instance_ttl`: a near-zero max would collapse the internal
    /// extension threshold to zero and disable TTL extension entirely.
    ///
    /// # Arguments
    ///
    /// * `ttl` (`u32`) — New maximum in ledgers. Must be ≥ `MIN_ALLOWED_TTL`.
    ///
    /// # Authorization
    ///
    /// Requires the current admin's `require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::InvalidTtl`] — `ttl` is below `MIN_ALLOWED_TTL`.
    pub fn set_max_persistent_ttl(
        env: Env,
        ttl: u32,
        nonce: Option<u64>,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;

        if ttl < MIN_ALLOWED_TTL {
            return Err(BridgeError::InvalidTtl);
        }

        let admin = read_admin(&env);
        admin.require_auth();
        consume_nonce(&env, &admin, nonce)?;

        let capped = ttl.min(MAX_ALLOWED_TTL);
        let old_ttl = read_max_persistent_ttl(&env);
        env.storage()
            .instance()
            .set(&DataKey::MaxPersistentTtl, &capped);
        extend_instance_ttl(&env);
        env.events()
            .publish(("MaxPersistentTtlChanged", old_ttl, capped), (admin,));

        Ok(())
    }

    /// Returns the four TTL configuration values.
    ///
    /// # Returns
    ///
    /// `(max_instance_ttl, max_persistent_ttl, hard_ceiling, critical_threshold)`
    /// where:
    /// - `max_instance_ttl` — current configurable max for instance storage
    /// - `max_persistent_ttl` — current configurable max for persistent storage
    /// - `hard_ceiling` — `MAX_ALLOWED_TTL` constant (3 110 400 ledgers)
    /// - `critical_threshold` — `CRITICAL_ENTRY_TTL_THRESHOLD` (100 000 ledgers)
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_ttl_config(env: Env) -> Result<(u32, u32, u32, u32), BridgeError> {
        check_initialized(&env)?;
        Ok((
            read_max_instance_ttl(&env),
            read_max_persistent_ttl(&env),
            MAX_ALLOWED_TTL,
            CRITICAL_ENTRY_TTL_THRESHOLD,
        ))
    }

    /// Returns contract-wide settings that are also available through
    /// individual configuration queries. Asset- and address-scoped settings
    /// remain available through their parameterized query methods.
    pub fn query_config(env: Env) -> Result<ConfigSnapshot, BridgeError> {
        check_initialized(&env)?;
        let fee_tiers = read_fee_tiers(&env).unwrap_or_else(|| {
            let mut tiers = Vec::new(&env);
            tiers.push_back(FeeTier {
                min_volume: 0,
                max_volume: i128::MAX,
                fee_bps: read_fee_bps(&env),
            });
            tiers
        });

        Ok(ConfigSnapshot {
            fee_bps: read_fee_bps(&env),
            referral_rate_bps: read_referral_rate(&env),
            minimum_amount: read_minimum_amount(&env),
            max_withdraw_per_tx: read_max_withdraw_per_tx(&env),
            max_withdraw_per_window: read_max_withdraw_per_window(&env),
            max_instance_ttl: read_max_instance_ttl(&env),
            max_persistent_ttl: read_max_persistent_ttl(&env),
            max_allowed_ttl: MAX_ALLOWED_TTL,
            critical_entry_ttl_threshold: CRITICAL_ENTRY_TTL_THRESHOLD,
            relayer_threshold: relayer_threshold(&env),
            fee_tiers,
            loyalty_token: read_loyalty_token(&env),
            loyalty_reward_bps: read_loyalty_reward_bps(&env),
            loyalty_min_qualifying_amount: read_loyalty_min_qualifying_amount(&env),
            paused: read_paused(&env),
            allowlist_mode: allowlist_mode(&env),
        })
    }

    // -----------------------------------------------------------------------
    // Auth-entry replay protection (issue #95)
    // -----------------------------------------------------------------------

    /// Validates and permanently consumes a Soroban authorization-entry nonce.
    ///
    /// This prevents Soroban authorization-entry reuse attacks by:
    ///
    /// 1. Requiring the current ledger sequence to be within
    ///    `[valid_after_ledger, valid_before_ledger)`.
    /// 2. Checking that `nonce` equals the source's current auth nonce counter.
    /// 3. Advancing the counter, which permanently burns the pair.
    /// 4. Emitting `AuthUsed(source, nonce)` for off-chain tracking.
    ///
    /// The nonce is scoped to this contract's own persistent storage, so the
    /// same numeric nonce may be used with a different contract without conflict.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The address whose authorization entry is consumed.
    /// * `nonce` (`u64`) — The nonce to burn. Must equal the current counter.
    /// * `valid_after_ledger` (`u32`) — Inclusive lower bound on the current
    ///   ledger sequence number.
    /// * `valid_before_ledger` (`u32`) — Exclusive upper bound on the current
    ///   ledger sequence number.
    ///
    /// # Authorization
    ///
    /// Requires `source.require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::AuthNonceExpired`] — Current ledger sequence is outside
    ///   the `[valid_after_ledger, valid_before_ledger)` window.
    /// * [`BridgeError::AuthNonceAlreadyUsed`] — `nonce` is below the current
    ///   counter, i.e. this `(source, nonce)` pair has already been consumed.
    /// * [`BridgeError::DuplicateNonce`] — `nonce` is above the current counter.
    ///
    /// # Events
    ///
    /// * `("AuthUsed", source)` — data: `(nonce,)`
    ///
    /// # Security Considerations
    ///
    /// The window `[valid_after_ledger, valid_before_ledger)` should be kept
    /// narrow (e.g. current ledger ± a few hundred blocks) to minimise the
    /// replay window. Once consumed, a `(source, nonce)` pair can never be
    /// re-used regardless of how much time passes.
    ///
    /// # Examples
    ///
    /// ```rust,no_run
    /// // let nonce = bridge.query_auth_nonce(&source);
    /// // let seq = env.ledger().sequence();
    /// // bridge.verify_auth_entry(&source, &nonce, &seq, &(seq + 100));
    /// ```
    pub fn verify_auth_entry(
        env: Env,
        source: Address,
        nonce: u64,
        valid_after_ledger: u32,
        valid_before_ledger: u32,
    ) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        check_not_paused(&env)?;
        source.require_auth();
        let result = consume_auth_nonce(
            &env,
            &source,
            nonce,
            valid_after_ledger,
            valid_before_ledger,
        );
        if result.is_ok() {
            extend_instance_ttl(&env);
        }
        result
    }

    /// Returns the next unused auth nonce for `source`.
    ///
    /// This is the lowest nonce value that has not yet been consumed for this
    /// address. Callers should use this value when constructing a new
    /// authorization entry to pass to `verify_auth_entry`.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The address to query.
    pub fn query_auth_nonce(env: Env, source: Address) -> u64 {
        read_auth_nonce(&env, &source)
    }

    /// Returns `true` if a specific auth nonce has already been consumed for `source`.
    ///
    /// A nonce is considered used when it is below the source's current auth
    /// nonce counter.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The address to query.
    /// * `nonce` (`u64`) — The nonce to check.
    pub fn query_auth_nonce_used(env: Env, source: Address, nonce: u64) -> bool {
        is_auth_nonce_used(&env, &source, nonce)
    }

    /// Returns `true` if `nonce` has already been consumed by a successful
    /// `execute_meta_fund` call for `source`.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The address the meta-tx was signed for.
    /// * `nonce` (`u64`) — The meta-tx nonce to check.
    pub fn query_meta_tx_nonce_used(env: Env, source: Address, nonce: u64) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::MetaTxNonce(source, nonce))
            .unwrap_or(false)
    }

    /// Returns the accrued (pending, not yet withdrawn) fee balance for `asset`.
    ///
    /// Accrued fees accumulate on every `fund_c_address` call and are
    /// decremented when `withdraw_fees` is called. This value is always
    /// ≤ `query_contract_balance` (the contract's actual token balance).
    ///
    /// # Arguments
    ///
    /// * `asset` (`Address`) — The token to query.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    pub fn query_accrued_fees(env: Env, asset: Address) -> Result<i128, BridgeError> {
        check_initialized(&env)?;
        Ok(read_accrued_fees(&env, &asset))
    }

    /// Returns the token value held by the bridge and its accounting buckets.
    /// Commitments are included as zero because commit_fund does not transfer
    /// tokens until reveal_fund; `total` therefore reconciles with the token
    /// balance reserved for timelocks, fees, and the cross-chain reserve.
    pub fn query_tvl(env: Env, asset: Address) -> Result<TvlBreakdown, BridgeError> {
        check_initialized(&env)?;
        let c = read_asset_counters(&env, &asset);
        let reserve = read_crosschain_reserve(&env, &asset);
        let total = safe_math::safe_add(
            safe_math::safe_add(c.locked_timelock, c.accrued_fees)?,
            reserve,
        )?;
        Ok(TvlBreakdown { timelocked: c.locked_timelock, commitments: 0, crosschain_reserve: reserve, accrued_fees: c.accrued_fees, total })
    }

    // -----------------------------------------------------------------------
    // Commit-reveal funding (issue #30)
    // -----------------------------------------------------------------------

    /// Stores a blinded funding commitment without revealing the amount.
    ///
    /// The caller commits to a specific `(source, target, asset, amount)` by
    /// providing a domain-separated `amount_hash`. The actual amount stays
    /// hidden until `reveal_fund` is called, preventing
    /// front-runners from observing the value before the commitment is settled.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The account that will supply the tokens.
    /// * `target` (`Address`) — The C-address that will receive the net amount.
    /// * `asset` (`Address`) — Whitelisted token contract address.
    /// * `amount_hash` (`BytesN<32>`) — hash of the commitment domain,
    ///   contract, network, source, target, asset, amount, and nonce.
    /// * `deadline` (`u64`) — Unix timestamp; `reveal_fund` must be called
    ///   before this time.
    ///
    /// # Authorization
    ///
    /// Requires `source.require_auth()`.
    ///
    /// # Returns
    ///
    /// A numeric commitment ID used to reference this entry in `reveal_fund`
    /// and `query_commitment`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::TransactionExpired`] — `deadline` is in the past.
    /// * [`BridgeError::DeadlineTooSoon`] — `deadline` does not leave enough
    ///   time for `COMMIT_REVEAL_MIN_DELAY_LEDGERS` to elapse before it passes.
    /// * [`BridgeError::AddressBlocked`] — `target` is on the blocklist.
    /// * [`BridgeError::AddressNotAllowlisted`] — Allowlist mode on and `target`
    ///   is not allowlisted.
    /// * [`BridgeError::AssetNotWhitelisted`] — `asset` has not been added.
    ///
    /// # Events
    ///
    /// * `("CommitFund", source, target)` — data: `(id, amount_hash, asset, deadline)`
    pub fn commit_fund(
        env: Env,
        source: Address,
        target: Address,
        asset: Address,
        amount_hash: BytesN<32>,
        deadline: u64,
    ) -> Result<u64, BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_paused(&env)?;
        if env.ledger().timestamp() >= deadline {
            return Err(BridgeError::TransactionExpired);
        }
        // reveal_fund additionally requires COMMIT_REVEAL_MIN_DELAY_LEDGERS to
        // elapse before it will accept a reveal. A deadline that doesn't leave
        // room for that delay would create a commitment that can never be
        // revealed: every attempt fails CommitmentNotMatured until the
        // deadline passes, then immediately starts failing CommitmentExpired.
        // Reject such deadlines up front instead.
        let min_reveal_window =
            (COMMIT_REVEAL_MIN_DELAY_LEDGERS as u64).saturating_mul(APPROX_LEDGER_CLOSE_TIME_SECS);
        if deadline < env.ledger().timestamp().saturating_add(min_reveal_window) {
            return Err(BridgeError::DeadlineTooSoon);
        }
        check_access(&env, &target)?;
        check_asset_whitelisted(&env, &asset)?;
        source.require_auth();
        extend_instance_ttl(&env);

        let id = next_commitment_id(&env);
        let committed_at_ledger = env.ledger().sequence();
        let delay: u32 = env.storage().instance().get(&DataKey::CommitRevealDelay)
            .unwrap_or(COMMIT_REVEAL_MIN_DELAY_LEDGERS);
        let delay_key = DataKey::CommitmentDelay(id);
        env.storage().persistent().set(&delay_key, &delay);
        extend_persistent_key(&env, &delay_key, read_max_persistent_ttl(&env));

        save_commitment(
            &env,
            id,
            &CommitmentEntry {
                source: source.clone(),
                target: target.clone(),
                asset: asset.clone(),
                amount_hash: amount_hash.clone(),
                deadline,
                committed_at_ledger,
                revealed: false,
            },
        );

        env.events().publish(
            ("CommitFund", source, target),
            (id, amount_hash, asset, deadline),
        );
        Ok(id)
    }

    /// Executes a previously committed fund transfer after the minimum delay.
    ///
    /// Verifies the domain-separated commitment hash before transferring
    /// tokens, ensuring the caller cannot substitute a different amount or
    /// commitment context.
    ///
    /// # Arguments
    ///
    /// * `commitment_id` (`u64`) — ID returned by `commit_fund`.
    /// * `source` (`Address`) — Must match the committed source.
    /// * `target` (`Address`) — Must match the committed target.
    /// * `asset` (`Address`) — Must match the committed asset.
    /// * `amount` (`i128`) — Actual gross amount; must satisfy the hash.
    /// * `nonce` (`u64`) — Blinding nonce used when computing `amount_hash`.
    ///
    /// # Authorization
    ///
    /// Requires `source.require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::CommitmentNotFound`] — No entry for `commitment_id`.
    /// * [`BridgeError::CommitmentAlreadyRevealed`] — Already revealed.
    /// * [`BridgeError::CommitmentExpired`] — At or past the reveal deadline.
    /// * [`BridgeError::CommitmentNotMatured`] — Minimum delay not yet elapsed.
    /// * [`BridgeError::Unauthorized`] — `source`, `target`, or `asset` do not
    ///   match the commitment.
    /// * [`BridgeError::CommitmentHashMismatch`] — Hash does not match.
    /// * [`BridgeError::InvalidAmount`] — `amount` ≤ 0.
    /// * [`BridgeError::Overflow`] — Fee arithmetic overflowed.
    ///
    /// # Events
    ///
    /// * `("CommitRevealFunded", asset, source, target)` — data:
    ///   `(commitment_id, amount, fee)`
    pub fn reveal_fund(
        env: Env,
        commitment_id: u64,
        source: Address,
        target: Address,
        asset: Address,
        amount: i128,
        nonce: u64,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_paused(&env)?;

        let mut entry =
            read_commitment(&env, commitment_id).ok_or(BridgeError::CommitmentNotFound)?;

        if entry.revealed {
            return Err(BridgeError::CommitmentAlreadyRevealed);
        }

        if env.ledger().timestamp() >= entry.deadline {
            return Err(BridgeError::CommitmentExpired);
        }

        if env.ledger().sequence()
            < entry
                .committed_at_ledger
                .saturating_add(env.storage().persistent().get(&DataKey::CommitmentDelay(commitment_id))
                    .unwrap_or(COMMIT_REVEAL_MIN_DELAY_LEDGERS))
        {
            return Err(BridgeError::CommitmentNotMatured);
        }

        if entry.source != source || entry.target != target || entry.asset != asset {
            return Err(BridgeError::Unauthorized);
        }

        // Verify the domain-separated commitment before moving funds. The daily
        // limit is checked only here because the amount is hidden at commit time.
        let mut preimage = Bytes::new(&env);
        preimage.extend_from_array(b"onboarding_bridge_commitment_v1");
        append_address_to_bytes(&env, &mut preimage, &env.current_contract_address());
        let network_id: Bytes = env.ledger().network_id().into();
        preimage.append(&network_id);
        append_address_to_bytes(&env, &mut preimage, &source);
        append_address_to_bytes(&env, &mut preimage, &target);
        append_address_to_bytes(&env, &mut preimage, &asset);
        preimage.extend_from_array(&amount.to_be_bytes());
        preimage.extend_from_array(&nonce.to_be_bytes());
        let computed_hash: BytesN<32> = env.crypto().sha256(&preimage).into();
        if computed_hash != entry.amount_hash {
            return Err(BridgeError::CommitmentHashMismatch);
        }

        if amount <= 0 {
            return Err(BridgeError::InvalidAmount);
        }
        let minimum_amount = read_asset_minimum_amount(&env, &asset);
        if amount < minimum_amount {
            return Err(BridgeError::InvalidAmount);
        }

        check_access(&env, &target)?;
        check_asset_whitelisted(&env, &asset)?;
        check_daily_limit(&env, &source, &asset, amount)?;
        source.require_auth();

        // Mark revealed before the transfer to prevent re-entrancy replay.
        entry.revealed = true;
        save_commitment(&env, commitment_id, &entry);

        let token_client = token::Client::new(&env, &asset);
        let contract_addr = env.current_contract_address();
        token_client.transfer(&source, &contract_addr, &amount);

        let global_fee_bps = read_fee_bps(&env);
        let tiered_fee_bps = get_tiered_fee_bps(&env, &source, &asset, global_fee_bps);
        let effective_fee_bps = get_effective_fee_bps(&env, &asset, tiered_fee_bps);
        let fee = calculate_fee(amount, effective_fee_bps)?;
        let net_amount = safe_math::safe_sub(amount, fee)?;

        if net_amount > 0 {
            token_client.transfer(&contract_addr, &target, &net_amount);
        }

        update_asset_counters(&env, &asset, fee, net_amount)?;
        increment_user_deposit(&env, &source, &asset, amount)?;
        increment_source_bridged_volume(&env, &source, &asset, amount)?;
        extend_instance_ttl(&env);

        if source != target {
            mint_loyalty_tokens(&env, &source, &asset, net_amount);
        }

        env.events().publish(
            ("CommitRevealFunded", asset, source, target),
            (commitment_id, amount, fee),
        );
        Ok(())
    }

    /// Cancels an unrevealed commitment and removes its persistent entry.
    ///
    /// The committed source may cancel at any time, including after the
    /// reveal deadline has passed. This lets abandoned commitments be cleaned
    /// up without waiting for storage TTL expiry.
    ///
    /// Deliberately not gated on the pause flag: it only removes the caller's
    /// own unrevealed record, so it stays available during a pause.
    pub fn cancel_commitment(env: Env, commitment_id: u64) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;

        let entry = read_commitment(&env, commitment_id).ok_or(BridgeError::CommitmentNotFound)?;
        if entry.revealed {
            return Err(BridgeError::CommitmentAlreadyRevealed);
        }

        entry.source.require_auth();
        remove_owner_index(&env, false, commitment_id);
        env.storage().persistent().remove(&DataKey::CommitmentDelay(commitment_id));
        env.storage()
            .persistent()
            .remove(&DataKey::Commitment(commitment_id));
        extend_instance_ttl(&env);
        env.events()
            .publish(("CommitmentCancelled",), (commitment_id, entry.source));
        Ok(())
    }

    /// Returns a commitment entry by ID.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::CommitmentNotFound`] — No entry for `id`.
    pub fn query_commitment(env: Env, id: u64) -> Result<CommitmentEntry, BridgeError> {
        read_commitment(&env, id).ok_or(BridgeError::CommitmentNotFound)
    }

    pub fn set_commit_reveal_delay(env: Env, ledgers: u32) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        read_admin(&env).require_auth();
        if ledgers < 1 || ledgers > 17_280 { return Err(BridgeError::InvalidAmount); }
        env.storage().instance().set(&DataKey::CommitRevealDelay, &ledgers);
        extend_instance_ttl(&env);
        env.events().publish(("CommitRevealDelaySet",), ledgers);
        Ok(())
    }

    pub fn query_commit_reveal_delay(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::CommitRevealDelay).unwrap_or(COMMIT_REVEAL_MIN_DELAY_LEDGERS)
    }

    pub fn query_timelocked_by_beneficiary(env: Env, addr: Address, start: u32, limit: u32) -> Vec<(u64, TimelockEntry)> {
        let mut result = Vec::new(&env);
        for id in owner_index_ids(&env, true, &addr, start, limit).iter() {
            if let Some(entry) = read_timelock_entry(&env, id) {
                if entry.target == addr && !entry.claimed && !entry.cancelled {
                    extend_persistent_key(&env, &DataKey::Timelock(id), read_max_persistent_ttl(&env));
                    result.push_back((id, entry));
                }
            }
        }
        result
    }

    pub fn query_commitments_by_source(env: Env, source: Address, start: u32, limit: u32) -> Vec<(u64, CommitmentEntry)> {
        let mut result = Vec::new(&env);
        for id in owner_index_ids(&env, false, &source, start, limit).iter() {
            if let Some(entry) = read_commitment(&env, id) {
                if entry.source == source && !entry.revealed {
                    let ttl = read_max_persistent_ttl(&env);
                    extend_persistent_key(&env, &DataKey::Commitment(id), ttl);
                    let delay = DataKey::CommitmentDelay(id);
                    if env.storage().persistent().has(&delay) { extend_persistent_key(&env, &delay, ttl); }
                    result.push_back((id, entry));
                }
            }
        }
        result
    }

    /// Scan until this slot count, advancing by min(requested limit, 10).
    pub fn query_owner_index_slots(env: Env, timelocks: bool, owner: Address) -> u32 {
        env.storage().persistent().get(&DataKey::OwnerIndexCount(timelocks, owner)).unwrap_or(0)
    }

    /// Bounded, permissionless backfill for entries created before the indexes.
    pub fn index_existing_entries(env: Env, timelocks: bool, ids: Vec<u64>) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        if ids.len() > OWNER_PAGE_CAP { return Err(BridgeError::InvalidAmount); }
        for id in ids.iter() {
            if timelocks {
                let entry = read_timelock_entry(&env, id).ok_or(BridgeError::TimelockNotFound)?;
                if !entry.claimed && !entry.cancelled { save_timelock_entry(&env, id, &entry); }
            } else {
                let entry = read_commitment(&env, id).ok_or(BridgeError::CommitmentNotFound)?;
                if !entry.revealed { save_commitment(&env, id, &entry); }
            }
        }
        Ok(())
    }

    pub fn transfer_timelocked(env: Env, id: u64, new_beneficiary: Address) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_recovery_allowed(&env)?;
        let mut entry = read_timelock_entry(&env, id).ok_or(BridgeError::TimelockNotFound)?;
        if entry.claimed || entry.cancelled || entry.claimed_amount > 0 { return Err(BridgeError::Unauthorized); }
        entry.target.require_auth();
        check_access(&env, &new_beneficiary)?;
        let old = entry.target.clone();
        entry.target = new_beneficiary.clone();
        save_timelock_entry(&env, id, &entry);
        extend_instance_ttl(&env);
        env.events().publish(("TimelockBeneficiaryTransferred", old, new_beneficiary), id);
        Ok(())
    }

    pub fn purge_expired_commitment(env: Env, id: u64) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        let entry = read_commitment(&env, id).ok_or(BridgeError::CommitmentNotFound)?;
        if entry.revealed { return Err(BridgeError::CommitmentAlreadyRevealed); }
        if env.ledger().timestamp() <= entry.deadline { return Err(BridgeError::CommitmentNotMatured); }
        remove_owner_index(&env, false, id);
        env.storage().persistent().remove(&DataKey::CommitmentDelay(id));
        env.storage().persistent().remove(&DataKey::Commitment(id));
        extend_instance_ttl(&env);
        env.events().publish(("CommitmentPurged",), (id, entry.source));
        Ok(())
    }

    pub fn add_asset_with_metadata(env: Env, asset: Address, metadata: Option<AssetMetadata>, nonce: Option<u64>) -> Result<(), BridgeError> {
        Self::add_asset(env.clone(), asset.clone(), nonce)?;
        if let Some(value) = metadata { Self::set_asset_metadata(env, asset, Some(value))?; }
        Ok(())
    }

    pub fn set_asset_metadata(env: Env, asset: Address, metadata: Option<AssetMetadata>) -> Result<(), BridgeError> {
        check_initialized(&env)?;
        read_admin(&env).require_auth();
        check_asset_whitelisted(&env, &asset)?;
        let key = DataKey::AssetMetadata(asset.clone());
        if let Some(value) = &metadata {
            if value.symbol.len() == 0 || value.symbol.len() > 32 || value.decimals > 18 {
                return Err(BridgeError::InvalidAmount);
            }
            env.storage().persistent().set(&key, value);
            extend_persistent_key(&env, &key, read_max_persistent_ttl(&env));
        } else { env.storage().persistent().remove(&key); }
        extend_instance_ttl(&env);
        env.events().publish(("AssetMetadataSet", asset), metadata);
        Ok(())
    }

    pub fn query_asset_metadata(env: Env, asset: Address) -> Option<AssetMetadata> {
        if !is_asset_whitelisted(&env, &asset) { return None; }
        let key = DataKey::AssetMetadata(asset);
        let metadata = env.storage().persistent().get(&key);
        if env.storage().persistent().has(&key) { extend_persistent_key(&env, &key, read_max_persistent_ttl(&env)); }
        metadata
    }

    // -----------------------------------------------------------------------
    // Swap-and-bridge (#100)
    // -----------------------------------------------------------------------

    /// Fund a C-address by swapping `source_asset` into `target_asset` first.
    ///
    /// Flow:
    /// 1. Pull `source_amount` of `source_asset` from `source` into the contract.
    /// 2. Invoke the single whitelisted pool in `swap_route` using the standard
    ///    two-token `swap(min_amount_out, to)` interface.
    /// 3. Deduct the fee (in `target_asset`) from the swap output.
    /// 4. Verify the post-fee net amount is ≥ `min_target_amount`, then
    ///    transfer it to `target`.
    ///
    /// # Arguments
    ///
    /// * `source` — Account providing `source_asset`. Must authorise.
    /// * `target` — Destination C-address to receive `target_asset`.
    /// * `source_asset` — Token contract the source holds (e.g. USDC).
    /// * `target_asset` — Token contract the target should receive (e.g. XLM).
    /// * `source_amount` — Gross amount of `source_asset` to pull from source.
    /// * `min_target_amount` — Slippage guard on the amount `target` actually
    ///   receives: revert if the swap output minus the fee is less.
    /// * `swap_route` — Must contain exactly one DEX pool contract address,
    ///   and that address must be on the swap-pool whitelist (see
    ///   `add_swap_pool`). The pool must implement:
    ///   `swap(min_amount_out: i128, to: Address) -> i128`.
    ///
    /// # Authorization
    ///
    /// Requires `source.require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::InvalidAmount`] — `source_amount` or `min_target_amount` ≤ 0,
    ///   `source_amount` is below the configured minimum, or `source_asset`
    ///   equals `target_asset` (a same-asset swap is rejected).
    /// * [`BridgeError::AddressBlocked`] — `target` is on the blocklist.
    /// * [`BridgeError::AddressNotAllowlisted`] — Allowlist mode is on and `target` is not listed.
    /// * [`BridgeError::AssetNotWhitelisted`] — `source_asset` or `target_asset`
    ///   is not whitelisted.
    /// * [`BridgeError::MultiHopNotSupported`] — `swap_route` does not contain
    ///   exactly one pool.
    /// * [`BridgeError::PoolNotWhitelisted`] — The pool in `swap_route` is not
    ///   on the swap-pool whitelist.
    /// * [`BridgeError::DailyLimitExceeded`] — `source_amount` exceeds the
    ///   source's daily limit for `source_asset`, or the gross amount received
    ///   from the swap exceeds the source's daily limit for `target_asset`.
    /// * [`BridgeError::SwapFailed`] — The pool returned a non-positive
    ///   `amount_out` or transferred no target tokens.
    /// * [`BridgeError::SlippageExceeded`] — The pool reported a positive
    ///   `amount_out` below `min_target_amount`, or the post-fee net amount
    ///   delivered to the target is below `min_target_amount`.
    ///
    /// # Security Considerations
    ///
    /// `swap_route` addresses are invoked with `env.invoke_contract` after
    /// the contract has already transferred tokens to them. Without a
    /// whitelist, a malicious or unvetted pool could keep the transferred
    /// tokens and return a fabricated `amount_out`, effectively stealing
    /// from the source. Every address in `swap_route` is therefore required
    /// to be present in the admin-managed pool whitelist (`add_swap_pool` /
    /// `remove_swap_pool`), which mirrors the existing asset whitelist
    /// pattern. Only the admin should whitelist pools, and only after
    /// auditing their `swap` implementation and token-return behavior.
    ///
    /// Multi-hop routes are intentionally out of scope: the contract cannot
    /// generally know which token an intermediate pool actually returns, and
    /// assuming it equals `target_asset` mid-route can cause the contract to
    /// transfer the wrong token into the next pool. `swap_route` is therefore
    /// restricted to exactly one hop; longer routes return
    /// [`BridgeError::MultiHopNotSupported`] rather than silently
    /// miscomputing the swap.
    pub fn fund_c_address_with_swap(
        env: Env,
        source: Address,
        target: Address,
        source_asset: Address,
        target_asset: Address,
        source_amount: i128,
        min_target_amount: i128,
        swap_route: Vec<Address>,
        nonce: Option<u64>,
        deadline: Option<u64>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_paused(&env)?;
        if let Some(d) = deadline {
            if env.ledger().timestamp() > d {
                return Err(BridgeError::TransactionExpired);
            }
        }

        if source_amount <= 0 || min_target_amount <= 0 {
            return Err(BridgeError::InvalidAmount);
        }
        if source_amount < read_asset_minimum_amount(&env, &source_asset) {
            return Err(BridgeError::InvalidAmount);
        }
        // A swap into the same asset is a no-op that would still charge the
        // bridge fee and consume a nonce; reject it before `require_auth`.
        if source_asset == target_asset {
            return Err(BridgeError::InvalidAmount);
        }

        check_access(&env, &target)?;
        check_asset_whitelisted(&env, &source_asset)?;
        check_asset_whitelisted(&env, &target_asset)?;
        check_daily_limit(&env, &source, &source_asset, source_amount)?;

        // Multi-hop routes are out of scope: the contract cannot verify which
        // token an intermediate pool returns, so only a single, whitelisted
        // pool is permitted. See "Security Considerations" above.
        if swap_route.len() != 1 {
            return Err(BridgeError::MultiHopNotSupported);
        }
        let pool = swap_route.get(0).unwrap();
        check_pool_whitelisted(&env, &pool)?;

        source.require_auth();
        consume_nonce(&env, &source, nonce)?;
        extend_instance_ttl(&env);

        let contract_addr = env.current_contract_address();

        // Step 1: pull source_asset into the contract.
        let source_token = token::Client::new(&env, &source_asset);
        source_token.transfer(&source, &contract_addr, &source_amount);

        // Step 2: invoke the single whitelisted pool.
        // Each pool must implement: swap(min_amount_out: i128, to: Address) -> i128
        // The contract uses a push model: transfer source_amount to the pool
        // first, then call swap. The pool detects its received balance and
        // performs the swap, transferring target_asset back to `to`.
        source_token.transfer(&contract_addr, &pool, &source_amount);

        let target_token = token::Client::new(&env, &target_asset);
        let balance_before = target_token.balance(&contract_addr);
        let swap_sym = soroban_sdk::Symbol::new(&env, "swap");
        let swap_args: Vec<soroban_sdk::Val> = soroban_sdk::vec![
            &env,
            min_target_amount.into_val(&env),
            contract_addr.into_val(&env),
        ];
        let amount_out: i128 = env.invoke_contract(&pool, &swap_sym, swap_args);

        // A non-positive `amount_out` means the pool did not perform a swap at
        // all (e.g. it failed or returned nothing), which is a pool failure
        // rather than a slippage condition.
        if amount_out <= 0 {
            return Err(BridgeError::SwapFailed);
        }

        // A positive `amount_out` below the caller's minimum is the pool
        // under-delivering: report it as slippage, not as a pool failure.
        if amount_out < min_target_amount {
            return Err(BridgeError::SlippageExceeded);
        }

        let balance_after = target_token.balance(&contract_addr);
        if balance_after < balance_before {
            return Err(BridgeError::SwapFailed);
        }
        let received_amount = safe_math::safe_sub(balance_after, balance_before)?;
        if received_amount <= 0 {
            return Err(BridgeError::SwapFailed);
        }

        // Enforce the (source, target_asset) daily limit on the gross amount
        // received from the swap, so a target_asset limit cannot be bypassed
        // by swapping into it. The source_asset check above still applies.
        check_daily_limit(&env, &source, &target_asset, received_amount)?;

        // Step 3: deduct fee in target_asset and forward net to target.
        let global_fee_bps = read_fee_bps(&env);
        let tiered_fee_bps = get_tiered_fee_bps(&env, &source, &target_asset, global_fee_bps);
        let effective_fee_bps = get_effective_fee_bps(&env, &target_asset, tiered_fee_bps);
        let fee = calculate_fee(received_amount, effective_fee_bps)?;
        let net_amount = safe_math::safe_sub(received_amount, fee)?;

        // Step 4: slippage check on the amount the target actually receives.
        if net_amount < min_target_amount {
            return Err(BridgeError::SlippageExceeded);
        }

        if net_amount > 0 {
            target_token.transfer(&contract_addr, &target, &net_amount);
        }

        update_asset_counters(&env, &target_asset, fee, net_amount)?;
        increment_source_bridged_volume(&env, &source, &target_asset, received_amount)?;

        if source != target {
            mint_loyalty_tokens(&env, &source, &target_asset, net_amount);
        }

        env.events().publish(
            ("SwapAndFunded", source_asset, target_asset, source, target),
            (source_amount, received_amount, fee),
        );

        Ok(())
    }

    // -----------------------------------------------------------------------
    // Issue #35: EIP-712-style meta-transaction (gasless / relayer-submitted)
    // -----------------------------------------------------------------------

    /// Binds an Ed25519 public key to `source` for use with `execute_meta_fund`.
    ///
    /// `execute_meta_fund` authenticates purely via an Ed25519 signature check —
    /// it never calls `require_auth`. Without this registry, verifying that
    /// *some* keypair signed the payload proves nothing about whose funds are
    /// being moved: any keypair holder could submit a validly-signed meta-tx
    /// naming an arbitrary `params.source`. Calling this once (authorised by
    /// `source` itself) establishes the binding that `execute_meta_fund` then
    /// enforces on every subsequent call.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The account this pubkey is allowed to sign for.
    /// * `pubkey` (`BytesN<32>`) — The Ed25519 public key to bind to `source`.
    ///
    /// # Authorization
    ///
    /// Requires `source.require_auth()`.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not yet initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::InvalidPubkey`] — `pubkey` is not a valid, non-weak
    ///   Ed25519 public key.
    ///
    /// # Events
    ///
    /// * `("MetaSignerRegistered", source)` — data: `(pubkey,)`
    pub fn register_meta_signer(
        env: Env,
        source: Address,
        pubkey: BytesN<32>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_paused(&env)?;
        source.require_auth();
        validate_pubkey(&pubkey)?;
        save_meta_signer(&env, &source, &pubkey);
        extend_instance_ttl(&env);
        env.events()
            .publish(("MetaSignerRegistered", source), (pubkey,));
        Ok(())
    }

    /// Removes the meta-transaction signing key bound to `source`.
    ///
    /// Requires `source.require_auth()`. Subsequent meta-transactions for the
    /// source are rejected until a new key is registered.
    ///
    /// Deliberately not gated on the pause flag: a leaked meta-tx key must be
    /// revocable during a pause or after `emergency_migrate`.
    pub fn unregister_meta_signer(env: Env, source: Address) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        source.require_auth();
        clear_meta_signer(&env, &source);
        extend_instance_ttl(&env);
        env.events().publish(("MetaSignerUnregistered", source), ());
        Ok(())
    }

    /// Returns the Ed25519 public key currently bound to `source` via
    /// `register_meta_signer`, or `None` if no key has been registered.
    ///
    /// # Arguments
    ///
    /// * `source` (`Address`) — The address to query.
    pub fn query_meta_signer(env: Env, source: Address) -> Option<BytesN<32>> {
        read_meta_signer(&env, &source)
    }

    /// Execute a fund_c_address on behalf of a user who signed the parameters
    /// off-chain.
    ///
    /// Pattern (EIP-712-style adapted for Stellar / Soroban):
    ///
    /// 1. The *user* constructs a `MetaFundParams` struct, serialises it as:
    ///    ```text
    ///    payload = sha256(
    ///        "meta_fund"           (9 bytes, ASCII)
    ///        || network_id         (32 bytes)
    ///        || current_contract_address (sha256 of strkey bytes, 32 bytes)
    ///        || source_strkey      (sha256 of strkey bytes, 32 bytes)
    ///        || target_strkey      (sha256 of strkey bytes, 32 bytes)
    ///        || asset_strkey       (sha256 of strkey bytes, 32 bytes)
    ///        || amount_be16        (i128 big-endian, 16 bytes)
    ///        || nonce_be8          (u64 big-endian,  8 bytes)
    ///        || deadline_be8       (u64 big-endian,  8 bytes)
    ///    )
    ///    ```
    /// 2. The user signs `payload` with their Ed25519 key and gives
    ///    `(signature, pubkey, params)` to a relayer.
    /// 3. The relayer calls `execute_meta_fund` — it verifies the signature,
    ///    checks the deadline and nonce, then performs the same token-transfer
    ///    flow as `fund_c_address`.
    ///
    /// The source must approve this bridge contract to spend the requested
    /// asset amount before signing the meta-transaction. This allowance lets
    /// the bridge use `transfer_from` without requiring a Soroban
    /// authorization entry from the source in the relayer's transaction.
    ///
    /// # Arguments
    ///
    /// * `params` — Funding parameters signed by the user.
    /// * `pubkey` — The user's Ed25519 public key (`BytesN<32>`). Must already be
    ///   bound to `params.source` via `register_meta_signer`.
    /// * `signature` — Ed25519 signature over the canonical payload hash.
    ///
    /// # Authorization
    ///
    /// No `require_auth()` — authentication is via the registered Ed25519
    /// signature, and token spending is authorized by the source's allowance
    /// to this bridge contract.
    ///
    /// # Errors
    ///
    /// * [`BridgeError::NotInitialized`] — Contract not initialised.
    /// * [`BridgeError::ContractPaused`] — Contract is paused.
    /// * [`BridgeError::MetaTxExpired`] — `params.deadline` is in the past.
    /// * [`BridgeError::MetaTxNonceAlreadyUsed`] — Nonce already consumed.
    /// * [`BridgeError::MetaTxInvalidSignature`] — Signature verification failed.
    /// * [`BridgeError::InvalidAmount`] — `params.amount` ≤ 0.
    /// * [`BridgeError::AddressBlocked`] — `params.target` is blocked.
    /// * [`BridgeError::AddressNotAllowlisted`] — Allowlist mode and target not listed.
    /// * [`BridgeError::AssetNotWhitelisted`] — Asset not whitelisted.
    /// * [`BridgeError::DailyLimitExceeded`] — Daily limit exceeded.
    /// * [`BridgeError::InvalidAddress`] — A strkey exceeds `MAX_STRKEY_LEN` (64) bytes.
    /// * [`BridgeError::MetaTxPubkeySourceMismatch`] — `pubkey` is not the key
    ///   `params.source` registered via `register_meta_signer`.
    ///
    /// # Events
    ///
    /// * `("MetaFundExecuted", asset, source, target)` — data: `(amount, fee, nonce)`
    pub fn execute_meta_fund(
        env: Env,
        params: MetaFundParams,
        pubkey: BytesN<32>,
        signature: BytesN<64>,
    ) -> Result<(), BridgeError> {
        let _guard = ReentrancyGuard::enter(&env)?;
        check_initialized(&env)?;
        check_not_paused(&env)?;

        // 1. Deadline check
        if env.ledger().timestamp() > params.deadline {
            return Err(BridgeError::MetaTxExpired);
        }

        // 2. Nonce replay check
        let nonce_key = DataKey::MetaTxNonce(params.source.clone(), params.nonce);
        let already_used: bool = env.storage().persistent().get(&nonce_key).unwrap_or(false);
        if already_used {
            return Err(BridgeError::MetaTxNonceAlreadyUsed);
        }

        // 3. Validate amount before touching storage
        if params.amount <= 0 {
            return Err(BridgeError::InvalidAmount);
        }
        let minimum_amount = read_asset_minimum_amount(&env, &params.asset);
        if params.amount < minimum_amount {
            return Err(BridgeError::InvalidAmount);
        }

        // 4. Access / whitelist checks
        check_access(&env, &params.target)?;
        check_asset_whitelisted(&env, &params.asset)?;
        check_daily_limit(&env, &params.source, &params.asset, params.amount)?;

        // 4b. Bind the signature to `params.source`: verifying the Ed25519
        //     signature alone only proves *some* keypair signed the payload,
        //     not that it belongs to `params.source`. Require `pubkey` to be
        //     the one `params.source` registered via `register_meta_signer`.
        match read_meta_signer(&env, &params.source) {
            Some(registered) if registered == pubkey => {}
            _ => return Err(BridgeError::MetaTxPubkeySourceMismatch),
        }

        let network_id = env.ledger().network_id();
        if params.network_id != network_id {
            return Err(BridgeError::MetaTxInvalidSignature);
        }

        // 5. Build canonical payload hash and verify signature
        //    payload = sha256(domain || network_id || contract_address ||
        //                     source_hash || target_hash || asset_hash ||
        //                     amount_be16 || nonce_be8 || deadline_be8)
        let domain: soroban_sdk::Bytes = soroban_sdk::Bytes::from_slice(&env, b"meta_fund");
        let mut addr_buf = [0u8; MAX_STRKEY_LEN];
        let contract_address = env.current_contract_address();
        let contract_str = contract_address.to_string();
        let contract_len = contract_str.len() as usize;
        if contract_len > MAX_STRKEY_LEN {
            return Err(BridgeError::InvalidAddress);
        }
        contract_str.copy_into_slice(&mut addr_buf[..contract_len]);
        let contract_raw = soroban_sdk::Bytes::from_slice(&env, &addr_buf[..contract_len]);
        let contract_hash: BytesN<32> = env.crypto().sha256(&contract_raw).into();

        let src_str = params.source.clone().to_string();
        let slen = src_str.len() as usize;
        if slen > MAX_STRKEY_LEN {
            return Err(BridgeError::InvalidAddress);
        }
        src_str.copy_into_slice(&mut addr_buf[..slen]);
        let src_raw = soroban_sdk::Bytes::from_slice(&env, &addr_buf[..slen]);
        let src_hash: BytesN<32> = env.crypto().sha256(&src_raw).into();

        let tgt_str = params.target.clone().to_string();
        let tlen = tgt_str.len() as usize;
        if tlen > MAX_STRKEY_LEN {
            return Err(BridgeError::InvalidAddress);
        }
        tgt_str.copy_into_slice(&mut addr_buf[..tlen]);
        let tgt_raw = soroban_sdk::Bytes::from_slice(&env, &addr_buf[..tlen]);
        let tgt_hash: BytesN<32> = env.crypto().sha256(&tgt_raw).into();

        let ast_str = params.asset.clone().to_string();
        let alen = ast_str.len() as usize;
        if alen > MAX_STRKEY_LEN {
            return Err(BridgeError::InvalidAddress);
        }
        ast_str.copy_into_slice(&mut addr_buf[..alen]);
        let ast_raw = soroban_sdk::Bytes::from_slice(&env, &addr_buf[..alen]);
        let ast_hash: BytesN<32> = env.crypto().sha256(&ast_raw).into();

        let mut payload = soroban_sdk::Bytes::new(&env);
        payload.append(&domain);
        payload.append(&network_id.clone().into());
        payload.append(&contract_hash.into());
        payload.append(&src_hash.into());
        payload.append(&tgt_hash.into());
        payload.append(&ast_hash.into());
        payload.extend_from_array(&params.amount.to_be_bytes());
        payload.extend_from_array(&params.nonce.to_be_bytes());
        payload.extend_from_array(&params.deadline.to_be_bytes());

        let payload_hash: BytesN<32> = env.crypto().sha256(&payload).into();

        // See the matching comment in `fund_c_address_crosschain`: this stays
        // on guest-side dalek rather than the host's `ed25519_verify`
        // intentionally, because that host function panics on an invalid
        // signature instead of returning a `Result` (issue #1164 /  #796).
        let verifying_key = VerifyingKey::from_bytes(&pubkey.to_array())
            .map_err(|_| BridgeError::MetaTxInvalidSignature)?;
        let signature = Signature::from_bytes(&signature.to_array());
        verifying_key
            .verify_strict(&payload_hash.to_array(), &signature)
            .map_err(|_| BridgeError::MetaTxInvalidSignature)?;

        // 6. Mark nonce used (before any transfer to prevent re-entrancy)
        env.storage().persistent().set(&nonce_key, &true);

        // 7. Execute the transfer (same logic as fund_c_address)
        let token_client = token::Client::new(&env, &params.asset);
        let contract_addr = env.current_contract_address();
        token_client.transfer_from(
            &contract_addr,
            &params.source,
            &contract_addr,
            &params.amount,
        );

        let global_fee_bps = read_fee_bps(&env);
        let tiered_fee_bps =
            get_tiered_fee_bps(&env, &params.source, &params.asset, global_fee_bps);
        let effective_fee_bps = get_effective_fee_bps(&env, &params.asset, tiered_fee_bps);
        let fee = calculate_fee(params.amount, effective_fee_bps)?;
        let net_amount = safe_math::safe_sub(params.amount, fee)?;

        if net_amount > 0 {
            token_client.transfer(&contract_addr, &params.target, &net_amount);
        }

        increment_user_deposit(&env, &params.source, &params.asset, params.amount)?;
        update_asset_counters(&env, &params.asset, fee, net_amount)?;
        increment_source_bridged_volume(&env, &params.source, &params.asset, params.amount)?;

        extend_instance_ttl(&env);

        // execute_meta_fund replays the same transfer flow as fund_c_address on
        // the user's behalf, so it earns the same loyalty reward.
        if params.source != params.target {
            mint_loyalty_tokens(&env, &params.source, &params.asset, net_amount);
        }

        env.events().publish(
            (
                "MetaFundExecuted",
                params.asset,
                params.source,
                params.target,
            ),
            (params.amount, fee, params.nonce),
        );
        Ok(())
    }

    /// Returns `true` if the given meta-transaction nonce has already been used
    /// for `source`.
    ///
    /// Nonces are *not* sequential: any unused `u64` is accepted for a source
    /// and ordering is not enforced, so there is no "next nonce" to query.
    /// Call this to check whether a specific nonce is still free before
    /// constructing a `MetaFundParams`, or to verify a pending meta-tx has not
    /// been replayed.
    ///
    /// # Arguments
    ///
    /// * `source` — The user's Stellar address.
    /// * `nonce` — The nonce to check.
    pub fn query_meta_tx_nonce_used(env: Env, source: Address, nonce: u64) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::MetaTxNonce(source, nonce))
            .unwrap_or(false)
    }
}

/// Parameters for an EIP-712-style meta-transaction fund request.
///
/// The user fills this struct, signs the canonical payload hash off-chain,
/// and hands `(params, pubkey, signature)` to a relayer who submits
/// `execute_meta_fund` on-chain.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MetaFundParams {
    /// Network identifier provided by the ledger (SHA-256 of its passphrase).
    pub network_id: BytesN<32>,
    /// The user's Stellar address (source of funds). `pubkey` must be the key
    /// registered for this address via `register_meta_signer` — enforced by
    /// `execute_meta_fund`, not merely documented here.
    pub source: Address,
    /// Destination C-address.
    pub target: Address,
    /// Whitelisted token contract address.
    pub asset: Address,
    /// Gross amount to transfer (fee deducted from this).
    pub amount: i128,
    /// Per-source replay-prevention nonce. Any unused `u64` is accepted;
    /// ordering is not enforced (nonces need not be sequential or increasing).
    pub nonce: u64,
    /// Unix timestamp (seconds) after which this meta-tx is rejected.
    pub deadline: u64,
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod admin_auth_matrix_tests;

#[cfg(test)]
mod boundary_ledger_tests;

#[cfg(test)]
mod relayer_quorum_fuzz_tests;

#[cfg(test)]
mod overflow_accumulator_tests;

#[cfg(test)]
mod fee_fuzz_tests;

#[cfg(test)]
mod fund_amount_fuzz_tests;

#[cfg(test)]
mod benchmarks;

#[cfg(test)]
mod integration_tests;

#[cfg(test)]
mod explicit_auth_tests;

#[cfg(test)]
mod smoke_tests;

#[cfg(test)]
mod commit_reveal_fuzz_tests;

#[cfg(test)]
mod ttl_expiry_tests;
