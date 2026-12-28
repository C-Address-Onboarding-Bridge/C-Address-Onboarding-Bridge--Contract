# Cross-chain reserve low-watermarks (#1251)

Admin configures each asset using `set_reserve_low_watermark(asset, amount)`;
`query_reserve_low_watermark(asset)` returns its nonnegative raw-token amount.
Zero (also the default for existing deployments) disables the alert. Configuration
does not transfer tokens or emit a low-reserve alert retrospectively.

A successful cross-chain payout emits once when its gross debit changes the
reserve from `before >= watermark` to `after < watermark`. Landing exactly on
the watermark does not alert. Further payouts below it do not repeat the event.
A reserve top-up to or above the watermark naturally re-arms it. A failed payout
does not commit either a reserve change or an event. Administrative withdrawals
are outside this payout-only signal; operators should also monitor reserve queries.

## Indexer mapping

| Topic tuple | Data tuple | Meaning |
| --- | --- | --- |
| `("ReserveWatermarkSet", asset)` | `(admin, amount: i128)` | Replace the asset threshold; zero disables |
| `("ReserveLow", asset)` | `(remaining: i128, watermark: i128)` | Successful payout crossed below threshold |

The topic strings use the same encoding as existing bridge events. Decode asset
from topic 1, preserve i128 amounts as decimal strings in JSON, and deduplicate
with the RPC event ID/transaction-event position. Scope alerts by network and
contract ID, not just asset. Neither event contains signer secrets or raw signatures.
This documents the consumer mapping; it does not add an alert delivery service.

Storage is additive and persistent; configuration, queries and payouts maintain
threshold TTL. Existing reserve accounting and fee deductions are unchanged.
Regression source: `contracts/onboarding-bridge/src/tests/issue_1251.rs`.
