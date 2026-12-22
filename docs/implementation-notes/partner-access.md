# Partner access and referral accounting

`add_to_allowlist_with_expiry(address, expiry, nonce)` accepts an optional Unix
timestamp. Access ends when ledger time equals expiry. The original
`add_to_allowlist(address, nonce)` remains the permanent-access interface.
Timed entries remove the legacy permanent flag, so expiration or archival of
the timed entry cannot resurrect permanent access. Removing access clears both.

`add_to_blocklist_with_reason(address, reason, nonce)` emits
`("AddressBlocklisted", address)` with `(admin, reason)`. The legacy entrypoint
uses reason zero. Consumers must update their event decoder for the added field.

`register_referrer(referrer, bps)` requires admin authorization. Rates are shares
of the fee, bounded by 10,000 bps, with the global referral rate as fallback.
Existing source/target self-referral rejection remains enforced.
`query_referral_earnings(referrer, asset)` returns cumulative raw token units,
updated atomically with payout. It is not a withdrawable balance. Persistent
rate and earnings entries are extended on use; archived data requires restoration.
