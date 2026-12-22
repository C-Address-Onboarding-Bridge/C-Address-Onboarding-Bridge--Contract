# Commitments by source (#1255)

`query_commitments_by_source(source, start, limit)` returns `(id, CommitmentEntry)`
pairs for unrevealed commitments. Expired records remain visible until cancelled
or purged. Each call scans at most **10 slots**; zero returns nothing and an
oversized limit is clamped. Other sources' commitments are never returned.

Use `query_owner_index_slots(false, source)` as the high-water slot count. Advance
`start` by `min(limit, 10)`, including after short or empty pages. Removal leaves
tombstones, so returned count is not a cursor. The index stores count/slot/reverse
position separately: each append or removal has constant index work. A page
touches at most ten slots, ten reverse positions, ten records and ten delay
entries, plus its counter/configuration; it never reads the whole history.

Commit adds the index, reveal and cancellation remove it, and permissionless
`purge_expired_commitment(id)` removes it strictly after the timestamp deadline.
Purge follows cancellation's balance semantics: there is no deposit at commit,
so no tokens are transferred. It rejects missing, revealed and unexpired entries
and emits `("CommitmentPurged",)` with `(id, source)`.

Queries and `extend_commitment_ttl` renew active index and delay TTL. Existing
commitment layouts stay compatible. Backfill legacy unrevealed IDs with
`index_existing_entries(false, ids)` in batches of at most 10; it is permissionless
and idempotent and reads the source from canonical storage. Restore archived
entries first. See [timelock indexing](timelock-beneficiary-index.md) for the
shared pagination and migration model. Regenerate clients on each upgraded network.

Regression source: `contracts/onboarding-bridge/src/tests/issue_1255.rs`.
