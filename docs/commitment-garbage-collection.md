# Expired commitment garbage collection (#1252)

Anyone may call `purge_expired_commitment(id)` when the ledger timestamp is
**strictly greater** than the commitment deadline. At or before the deadline it
returns `CommitmentNotMatured`. Missing records return `CommitmentNotFound`;
revealed records return `CommitmentAlreadyRevealed`. Purge remains available
while paused, since it is recovery-only and cannot execute a payment.

The existing `commit_fund` stores a domain-separated hash and does not escrow a
token deposit. Tokens are pulled only during `reveal_fund`. Therefore purge, like
`cancel_commitment`, deletes the record without a refund or token transfer.
It must never transfer someone else's bridge reserve to the caller. If deposit
semantics are introduced later, both cancellation and purge must be updated together.

`("CommitmentPurged",)` carries `(id: u64, source: Address)` after successful
deletion. Indexers should remove it from active commitment listings and retain
the event for history. Calls are not automatically scheduled by the contract:
an operator or user must submit the transaction and pay its fee. Archived entries
must first be restored using the network's normal storage restoration flow.

No existing entry layout or cancellation authority changes. Regenerate clients
for the new entrypoint after deploying on each network. Regression source covers
before/at/after deadline, replay, revealed entries and unchanged token balances:
`contracts/onboarding-bridge/src/tests/issue_1252.rs`.
