# Storage TTL expiry: what happens and what can be restored

Every Soroban ledger entry has a TTL. When it runs out, what happens depends on
the storage type. The behaviour below is pinned by
`contracts/onboarding-bridge/src/ttl_expiry_tests.rs`, which reads each entry's
real TTL, moves the ledger past it, and asserts the outcome (#1278).

| Storage | Entries in this contract | Bumped by | Past its TTL | Restorable? |
|---|---|---|---|---|
| **Instance** | `Admin`, `FeeBps`, `FeeCollector`, `FeeTiers`, `Initialized`, `KnownAssets`, `LoyaltyToken`, `ReferralRate`, `PendingAdmin`, `PendingFeeCollector`, `PendingUpgrade`, `BridgeConfig`, `Deactivated`, `MigratedTo`, the ID counters and the TTL settings | Every state-changing call (`extend_instance_ttl`, once the remaining TTL is under a quarter of `MaxInstanceTtl`), and admin `extend_instance_ttl` | The whole contract is archived: **every** call fails | **Yes**: restore the instance (`stellar contract restore` / `RestoreFootprintOp`); no state is lost |
| **Persistent** | `Commitment`, `Timelock`, `TimelockVesting`, `Relayer`, `MetaSigner`, nonces, allow/blocklists, asset whitelist entries, `AssetStats`, `UserDeposit`, `SourceDailyLimit`, `SourceBridgedVolume`, `CrossChainReserve` | **Not** bumped on write: each entry starts at the network minimum. Use `extend_persistent_ttl`, `extend_commitment_ttl`, `extend_timelock_ttl`, `extend_relayer_ttl` or `extend_source_persistent_ttl` | That entry is archived: calls that read it fail, everything else keeps working | **Yes**: restore the entry's key; no state is lost |
| **Temporary** | `DailyUsage`, `AssetDailyUsage` (rolling daily limit), `WithdrawWindowUsage` (fee withdrawal window) | Set to the length of their window on every write | **Deleted** | **No**, by design: the counter's window is over, so losing it is the reset |

## Consequences worth knowing

- **Commitments** take no deposit at `commit_fund`, so an archived commitment
  strands no funds. It has to be restored (or recommitted) before
  `reveal_fund` can use it.
- **Timelocks** do hold funds. An archived timelock entry must be restored
  before `claim_timelocked`, `cancel_timelocked` or `reclaim_timelocked` can
  move them; the tokens stay in the contract meanwhile. Keep long timelocks
  alive with `extend_timelock_ttl`.
- An archived **instance** blocks everything, including admin recovery calls,
  until it is restored. Operators should watch the instance TTL.
- Temporary counters expiring early would reset a limit early. Their TTL
  (`DAILY_USAGE_TTL_LEDGERS` = one day of ledgers plus a margin) is therefore
  never shorter than the window they count.
