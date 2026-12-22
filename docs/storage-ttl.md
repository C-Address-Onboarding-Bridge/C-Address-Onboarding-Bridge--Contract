# Storage footprint and TTL policy

This table is the contract's storage inventory. Instance entries hold
contract-wide configuration, persistent entries hold address/asset state, and
the temporary entry is deliberately short-lived. Mutating entry points refresh
instance state through `extend_instance_ttl`; persistent records are refreshed
by the helper or public extender named below.

| `DataKey` | Storage | TTL owner | Default |
|---|---|---|---|
| `Admin`, `FeeCollector`, `FeeBps`, `Initialized`, `Paused`, `AllowlistMode`, `AssetWhitelist`, `ReferralRate`, `RelayerCount`, `RelayerThreshold`, `FeeTiers`, `LoyaltyToken`, `LoyaltyAmountPerFund`, `LoyaltyRewardBps`, `LoyaltyMinQualifyingAmount`, `TimelockId`, `MaxInstanceTtl`, `MaxPersistentTtl`, `BridgeConfig`, `PendingUpgrade`, `CurrentWasmHash`, `PendingAdmin`, `PendingFeeCollector`, `PendingAdminProposer`, `PendingFeeCollectorProposer`, `MaxWithdrawPerTx`, `MaxWithdrawPerWindow`, `MaxWithdrawPerTxFor`, `Entered`, `MinimumAmount`, `MinimumAmountFor`, `CommitmentId`, `MetaSigner`, `Deactivated`, `MigratedTo`, `PoolWhitelist`, `RelayerSet`, `AssetWhitelistIndex`, `AssetWhitelistLen`, `PoolWhitelistIndex`, `PoolWhitelistLen`, `KnownAssets` | instance | `extend_instance_ttl` on mutating calls; explicit TTL setters for max values | `MAX_ALLOWED_TTL` (configured maxima); other keys are created by their feature |
| `Blocked(Address)`, `Allowlisted(Address)`, `SourceDailyLimit(Address, Address)`, `AssetFeeCap(Address)`, `Nonce(Address)`, `AssetStats(Address)`, `Relayer(BytesN<32>)`, `CrossChainNonce(BytesN<32>)`, `DailyUsage(Address, Address, u64)`, `FeeTiersFor(Address)`, `SourceBridgedVolume(Address, Address)`, `Timelock(u64)`, `UserDeposit(Address, Address)`, `AuthNonce(Address)`, `UsedAuthNonce(Address, u64)`, `WithdrawWindowUsage(Address)`, `Commitment(u64)`, `MetaTxNonce(Address, u64)`, `AssetWhitelistEntry(Address)`, `PoolWhitelistEntry(Address)`, `CrossChainReserve(Address)` | persistent | `persist` / feature-specific writer; public TTL extenders for timelocks, commitments, relayers and source entries | `MAX_ALLOWED_TTL` (feature writers); daily usage and rolling windows use their documented window |
| `WithdrawWindowUsage(Address)` | temporary | `save_withdraw_window_usage` | `WITHDRAW_WINDOW_SECONDS` |

The grouped rows are intentional: each name is still a distinct `DataKey`
variant and is checked by `test_every_storage_key_is_documented`.

See [CONTRIBUTING.md](../CONTRIBUTING.md) for the development workflow.
