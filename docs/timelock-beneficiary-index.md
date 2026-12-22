# Timelocks by beneficiary (#1254)

`query_timelocked_by_beneficiary(addr, start, limit)` returns `(id, TimelockEntry)`
pairs for active entries. It scans at most **10 stable slots**, even for a larger
requested limit. Zero limit returns nothing. `query_owner_index_slots(true, addr)`
returns the high-water slot count, not the active entry count. Paginate by
`start += min(limit, 10)` until that count is reached; do not advance by the
number of returned records or stop on an empty page. Cancelled, claimed,
reclaimed and transferred entries leave tombstones, so pages can be short or empty.

Creation appends a slot. Claim, cancellation and reclaim remove the active slot.
`transfer_timelocked(id, new_beneficiary)` requires the current beneficiary's
authorization and checks the destination blocklist/allowlist. It rejects closed
or partially claimed entries and moves the index to the new beneficiary
atomically; only that beneficiary can subsequently claim. It emits
`("TimelockBeneficiaryTransferred", old, new)` with the entry ID as data.

Persistent storage uses a per-owner slot count, one entry per slot and one reverse
position per active ID. No historical vector is loaded or rewritten on append
or deletion. Queries, writes and `extend_timelock_ttl` maintain index TTL along
with the record. Storage remains proportional to active entries plus owner counters.

Existing entry layouts are unchanged, but old active entries are not indexed
automatically. After upgrading, submit known IDs in batches of at most 10 through
`index_existing_entries(true, ids)`. This permissionless, idempotent operation
derives the owner from canonical storage, never caller-supplied ownership.
Obtain IDs from historical creation events; restore archived canonical records
and their associated index storage before use. Wallets should display migration
progress rather than assume an empty page proves no legacy entries exist.

All networks use the same cap; generated clients need the upgraded spec.
Regression source: `contracts/onboarding-bridge/src/tests/issue_1254.rs`.
