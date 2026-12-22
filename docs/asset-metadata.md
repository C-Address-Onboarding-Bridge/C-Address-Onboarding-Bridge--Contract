# Optional asset metadata (#1256)

The original `add_asset(asset, nonce)` entrypoint remains unchanged. To opt in,
use `add_asset_with_metadata(asset, metadata, nonce)`, where metadata is either
`None` or `Some(AssetMetadata { symbol, decimals })`. Soroban does not support
overloaded entrypoints or omitted positional arguments; the companion entrypoint
preserves existing client calls and the stored whitelist format.

`symbol` is a Soroban String with 1–32 bytes; `decimals` is a u32 in 0–18 inclusive.
Invalid values return `InvalidAmount` and roll back the entire add operation.
`set_asset_metadata(asset, Some(value))` updates a whitelisted asset; `None`
clears it. Both operations require the current admin's authorization.
`query_asset_metadata(asset)` returns `Option<AssetMetadata>` and renews metadata
TTL. Unknown assets and legacy assets without metadata return `None`.

Metadata is optional, persistent and separate from the whitelist. Removing an
asset deletes its metadata, so re-adding does not resurrect stale settings.
Adding an already-whitelisted asset with metadata `None` leaves existing metadata
unchanged; use the explicit setter to clear it. `("AssetMetadataSet", asset)`
carries `Option<AssetMetadata>` for updates/clears; `AssetRemoved` also invalidates
metadata in consumer caches.

These are admin-supplied display hints, not token-contract attestation. They never
rescale stored balances or alter fees/minimums, which remain raw integers. Render
symbols as untrusted text and confirm token decimals independently before funding.
Existing deployments need no migration; refresh generated clients after upgrade.
Regression source: `contracts/onboarding-bridge/src/tests/issue_1256.rs`.
