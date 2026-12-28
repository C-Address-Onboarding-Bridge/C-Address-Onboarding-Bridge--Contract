# Loyalty tier multipliers (#1249)

Existing `set_loyalty_token(token, reward_bps, min_qualifying_amount, nonce)` and
`set_fee_tiers(tiers, nonce)` calls remain compatible. Existing deployments and
tiers without a multiplier earn 1x (10,000 bps).

Admin can configure tiers and their parallel multiplier vector atomically using
`set_fee_tiers_with_rewards(tiers, multipliers, nonce)`. The vectors must have the
same length; each multiplier is 0–100,000 bps (0x–10x). The existing tier cap,
ordering, fee-rate validation, authorization and optional nonce apply. Calling
the legacy `set_fee_tiers` resets multipliers to 1x to prevent stale positional
settings after a tier reorder. `query_loyalty_multiplier(source, asset)` returns
the currently applicable multiplier, including the 1x fallback outside a tier.

The reward is `floor(floor(rewardable_amount * reward_bps / 10000) * multiplier / 10000)`.
Tier selection uses the reward recipient's volume in the bridged asset when the
reward is paid (after volume credit on paths that credit volume). Cross-chain
payouts use the recipient's existing volume. Existing eligibility, minimums,
self-funding exclusions and rewardable-amount rules remain unchanged.

Rewards transfer from the pre-funded loyalty-token pool. Even if the reward
token is also a bridge asset, accrued fees, timelock deposits and cross-chain
reserves are excluded from available rewards. Insufficient reward funds skip
the reward without spending those reserves. Arithmetic overflow also skips the
reward, matching the existing best-effort reward behavior.

`("TierRewardsSet",)` carries `Vec<u32>` aligned with the accompanying
`FeeTiersSet` event. Storage is additive; `FeeTier`'s existing XDR shape is unchanged.
New contract clients must be generated from the upgraded WASM spec on each network.
Regression source: `contracts/onboarding-bridge/src/tests/issue_1249.rs`.
