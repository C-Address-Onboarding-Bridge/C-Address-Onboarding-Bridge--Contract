# Configurable commit-reveal delay (#1253)

`set_commit_reveal_delay(ledgers)` requires admin authorization and accepts
1–17,280 ledgers inclusive (roughly five seconds to one day at five seconds per
ledger; actual close times vary). Invalid values return `InvalidAmount`.
`query_commit_reveal_delay()` defaults to five for existing deployments.
`("CommitRevealDelaySet",)` carries the newly configured `u32` value.

Each new commitment snapshots the setting in a separate persistent entry.
Changing it cannot shorten or lengthen an already accepted commitment's delay.
Pre-upgrade commitments without that entry retain the original five-ledger delay.
Reveal is accepted starting at `committed_at_ledger + snapshotted_delay`, subject
to the existing timestamp deadline and all other validation. Operators should
choose deadlines long enough for their configured ledger delay.

The existing commitment XDR shape is unchanged. The dedicated commitment TTL
extension also renews the delay entry. These rules are network-independent;
regenerate clients from the new contract spec after upgrade. Boundary, exact
ledger, legacy-state and admin-auth regression source is in
`contracts/onboarding-bridge/src/tests/issue_1253.rs`.
