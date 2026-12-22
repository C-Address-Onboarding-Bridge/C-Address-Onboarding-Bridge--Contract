# Atomic relayer rotation (#1250)

Admin calls `replace_relayer(old_pubkey, new_pubkey)`. The old key must be
registered; the replacement must be a valid, non-weak Ed25519 public key using
the same validator as `add_relayer`. An already registered replacement, including
the same key, is rejected. Missing old keys return `NotRelayer`; malformed keys
return `InvalidPubkey`; duplicate replacements return `Unauthorized`.

Removal and insertion occur in one Soroban transaction. Failure rolls back both,
the relayer count stays constant and the configured signature threshold is never
changed. Admin authentication is required; no new signing authority is introduced.
`("RelayerReplaced",)` carries `(admin, old_pubkey, new_pubkey)` so relayer-set
consumers must apply it as an atomic replacement. The replacement's persistent
TTL and contract instance TTL are renewed.

This is an additive entrypoint on all supported networks. Refresh generated
clients after upgrading, and coordinate the off-chain relayer key rotation with
the confirmed transaction. Old signatures no longer qualify after replacement.
Regression source: `contracts/onboarding-bridge/src/tests/issue_1250.rs`.
