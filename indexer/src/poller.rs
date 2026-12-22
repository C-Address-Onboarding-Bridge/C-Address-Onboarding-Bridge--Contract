#![deny(unreachable_patterns)]

use crate::events::{BridgeEventType, IndexedEvent};
use crate::AppState;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

const POLL_INTERVAL_MS: u64 = 5000;
const MAX_EVENTS_PER_POLL: usize = 100;
/// Default number of ledgers to look back on first run when no persisted
/// `last_ledger` exists.  Real Soroban RPC servers enforce a retention window
/// (typically 17280 ledgers ~= 24 hours on mainnet); requesting from ledger 0
/// would be rejected.  This default is conservative (~= 1 hour of ledgers at
/// ~5 s per ledger) and can be overridden via the `LOOKBACK_LEDGERS` env var.
pub const DEFAULT_LOOKBACK_LEDGERS: i64 = 720;
/// Version of the JSON event data envelope emitted by the indexer.
/// Increment this when the shape or meaning of an event field changes.
pub const EVENT_SCHEMA_VERSION: u16 = 1;

/// Runs the poll loop until `token` is cancelled. Cancellation is observed
/// between iterations (via `select!` on the inter-poll sleep) so an
/// in-flight `poll_once` always finishes cleanly before the worker returns.
/// See #646.
pub async fn run_poller(state: Arc<AppState>, token: CancellationToken) {
    tracing::info!("Starting event poller for contract {}", state.contract_id);

    loop {
        if let Err(e) = poll_once(&state).await {
            // #638: distinguish timeout errors so operators can tune RPC_REQUEST_TIMEOUT_SECS
            if e.to_string().contains("timed out") || e.to_string().contains("timeout") {
                tracing::warn!(
                    "Poller RPC timeout (configure via RPC_REQUEST_TIMEOUT_SECS / RPC_CONNECT_TIMEOUT_SECS): {}",
                    e
                );
            } else {
                tracing::error!("Poller error: {}", e);
            }
        }

        tokio::select! {
            _ = tokio::time::sleep(tokio::time::Duration::from_millis(POLL_INTERVAL_MS)) => {}
            _ = token.cancelled() => {
                tracing::info!("Poller received shutdown signal, exiting");
                return;
            }
        }
    }
}

/// Fetch the latest ledger sequence from the RPC using `getLatestLedger`.
async fn fetch_latest_ledger(state: &AppState) -> Result<i64, Box<dyn std::error::Error>> {
    let request = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "getLatestLedger",
        "params": []
    });

    let response = state
        .rpc_client
        .post(&state.rpc_url)
        .json(&request)
        .send()
        .await?;

    let body: serde_json::Value = response.json().await?;

    // #637 - surface JSON-RPC errors instead of silently treating them as
    // missing fields.
    if let Some(err) = body.get("error") {
        return Err(format!("getLatestLedger RPC error: {}", err).into());
    }

    let seq = body
        .get("result")
        .and_then(|r| r.get("sequence"))
        .and_then(|s| s.as_i64())
        .ok_or("getLatestLedger: missing result.sequence")?;

    Ok(seq)
}

/// True when a `getEvents` error message indicates the requested
/// `startLedger` has fallen *behind* the RPC's retention window (too old),
/// as opposed to other `startLedger`-related validation errors (e.g. a
/// lagging RPC node rejecting a `startLedger` that is briefly ahead of its
/// own view of the latest ledger). See #1147: the previous bare
/// `message.contains("startLedger")` check matched both cases and could
/// trigger a destructive "recover to tip" on a transient lag error.
///
/// Soroban RPC does not return a distinct JSON-RPC error *code* for this
/// condition (both cases surface as a generic `-32602` invalid-params
/// error), so this is still a best-effort substring match on the message
/// text - just a narrower one than before.
fn is_retention_window_error(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("beforeoldestledger")
        || lower.contains("before oldest")
        || lower.contains("before the oldest")
        || lower.contains("out of range")
}

/// Probe `getEvents` at the current ledger tip (always within retention) to
/// read the RPC's `oldestLedger` retention-window boundary, if the node
/// exposes one. Returns `Ok(None)` - rather than fabricating a value -
/// when the field is absent or the probe itself fails, so callers can fall
/// back honestly instead of assuming a specific retention length. See
/// #1147.
async fn fetch_oldest_retained_ledger(
    state: &AppState,
    latest: i64,
) -> Result<Option<i64>, Box<dyn std::error::Error>> {
    let request = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "getEvents",
        "params": {
            "startLedger": latest,
            "filters": [{
                "type": "contract",
                "contractIds": [state.contract_id],
            }],
            "pagination": { "limit": 1 },
        }
    });

    let response = state
        .rpc_client
        .post(&state.rpc_url)
        .json(&request)
        .send()
        .await?;
    let body: serde_json::Value = response.json().await?;

    if body.get("error").is_some() {
        // The tip itself should always be within retention; if this
        // best-effort probe still fails, report "unknown" instead of
        // failing the whole recovery path over a diagnostic call.
        return Ok(None);
    }

    Ok(body
        .get("result")
        .and_then(|r| r.get("oldestLedger"))
        .and_then(|o| o.as_i64()))
}

/// Send one `getEvents` request and persist every event it returns.
///
/// Pagination contract (`getEvents`):
/// - The first request uses `startLedger`; subsequent requests use the opaque
///   `cursor` from the previous response. `startLedger` and `cursor` are
///   mutually exclusive per the Soroban RPC spec, so the request body only
///   carries the one that applies.
/// - `result.events` holds the page. `result.cursor` points at the next page.
///   `result.latestLedger` is the RPC node's tip - used for logging.
/// - The ledger cursor is persisted **after** the whole page is stored, so a
///   crash mid-page causes the next poll to replay that page (safe: inserts
///   are `INSERT OR IGNORE`).
async fn poll_once(state: &AppState) -> Result<(), Box<dyn std::error::Error>> {
    let start_ledger = match state.db.get_last_ledger().await? {
        Some(last) => last + 1,
        None => {
            // First run - no persisted cursor.  Requesting from ledger 0 would
            // be rejected by any real (non-quickstart) Soroban RPC endpoint
            // because it falls outside the node's retention window.
            // Instead, fetch the current tip and subtract a configurable
            // lookback so operators get recent events immediately without
            // having to pre-seed the database.
            let latest = fetch_latest_ledger(state).await?;
            let lookback = state.lookback_ledgers;
            let fallback = (latest - lookback).max(0);
            tracing::info!(
                "No persisted ledger cursor - starting from ledger {} \
                 (latest={} minus lookback={}). \
                 Set LOOKBACK_LEDGERS=0 to start from the current tip. \
                 POST /api/replay only re-delivers already-indexed events \
                 and cannot backfill older history.",
                fallback,
                latest,
                lookback,
            );
            fallback
        }
    };

    // #635 - page through all results using the RPC cursor so that more than
    // MAX_EVENTS_PER_POLL events in a single poll window are never silently
    // dropped.  We persist the ledger position after each page completes so
    // the next poll resumes exactly where we left off.
    //
    // #882 - resume from the persisted RPC cursor when one exists.  The cursor
    // and `startLedger` are mutually exclusive in `getEvents`, so only one of
    // them is ever sent.
    let mut cursor: Option<String> = state.db.get_last_cursor().await?;
    let mut max_ledger = start_ledger;

    loop {
        let params = match cursor {
            Some(ref c) => serde_json::json!({
                "filters": [{
                    "type": "contract",
                    "contractIds": [state.contract_id],
                }],
                "pagination": {
                    "cursor": c,
                    "limit": MAX_EVENTS_PER_POLL,
                },
            }),
            None => serde_json::json!({
                "startLedger": start_ledger,
                "filters": [{
                    "type": "contract",
                    "contractIds": [state.contract_id],
                }],
                "pagination": {
                    "limit": MAX_EVENTS_PER_POLL,
                },
            }),
        };

        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "getEvents",
            "params": params,
        });

        // #635/#850 - exactly one request per page (the pre-merge code sent it
        // twice and never parsed the body).
        let response = state
            .rpc_client
            .post(&state.rpc_url)
            .json(&request)
            .send()
            .await?;
        let body: serde_json::Value = response.json().await?;

        // #637 - surface JSON-RPC errors instead of treating them as no events.
        if let Some(err) = body.get("error") {
            let message = err.to_string();

            // #882 - a persisted cursor can expire server-side.  Drop it and
            // let the next poll fall back to `startLedger`.
            if cursor.is_some()
                && (message.contains("cursor")
                    || message.contains("Cursor")
                    || message.contains("expired"))
            {
                tracing::warn!(
                    "Persisted RPC cursor is no longer valid ({}). \
                     Clearing it and falling back to startLedger.",
                    message
                );
                state.db.clear_last_cursor().await?;
                return Ok(());
            }

            // #636/#1147 - recover when the requested start ledger is
            // outside the RPC's retention window.  Only the very first
            // request (startLedger-based) can hit this; cursor requests past
            // page 1 don't reference a ledger.
            //
            // Rather than jumping straight to the current tip (which
            // silently discards every event the RPC still retains between
            // its oldest retained ledger and the tip), probe for the RPC's
            // `oldestLedger` boundary and resume from there instead, so the
            // next poll backfills as much of the gap as the RPC can still
            // serve. If the node doesn't expose that field, fall back to
            // the tip as before (some history is unavoidably lost in that
            // case).
            if cursor.is_none() && is_retention_window_error(&message) {
                let latest = fetch_latest_ledger(state).await?;
                let oldest = fetch_oldest_retained_ledger(state, latest)
                    .await
                    .unwrap_or(None);

                match oldest {
                    Some(oldest_ledger) if oldest_ledger < latest => {
                        tracing::warn!(
                            "Cursor ledger {} is outside RPC retention window ({}). \
                             Recovering to the RPC's oldest retained ledger {} \
                             (tip is {}) to backfill as much of the gap as possible.",
                            start_ledger,
                            message,
                            oldest_ledger,
                            latest
                        );
                        state.db.set_ledger_progress(oldest_ledger - 1, None).await?;
                    }
                    _ => {
                        tracing::warn!(
                            "Cursor ledger {} is outside RPC retention window ({}). \
                             RPC did not expose an oldestLedger boundary; \
                             recovering to latest ledger tip {} (some history is lost).",
                            start_ledger,
                            message,
                            latest
                        );
                        state.db.set_ledger_progress(latest, None).await?;
                    }
                }
                return Ok(());
            }

            return Err(format!("getEvents RPC error: {}", message).into());
        }

        let result = body
            .get("result")
            .ok_or("getEvents: missing result")?;

        let events: Vec<serde_json::Value> = result
            .get("events")
            .and_then(|e| e.as_array())
            .cloned()
            .unwrap_or_default();

        let next_cursor: Option<String> = result
            .get("cursor")
            .and_then(|c| c.as_str())
            .map(str::to_string);

        let latest_ledger_from_rpc = result
            .get("latestLedger")
            .and_then(|l| l.as_i64())
            .unwrap_or(0);

        let mut events_seen_per_tx: HashMap<&str, usize> = HashMap::new();
        for raw_event in &events {
            let ledger = raw_event
                .get("ledger")
                .and_then(|l| l.as_i64())
                .unwrap_or(0);
            if ledger > max_ledger {
                max_ledger = ledger;
            }

            let tx_hash = raw_event
                .get("txHash")
                .and_then(|t| t.as_str())
                .unwrap_or("");
            let counter = events_seen_per_tx.entry(tx_hash).or_insert(0);
            let event_index = *counter;
            *counter += 1;

            if let Some(indexed) = parse_contract_event(raw_event, &state.contract_id, event_index) {
                // Insert the event and queue its webhook deliveries atomically
                // (one SQLite transaction) so a crash between the two can never
                // leave an indexed event with no deliveries queued. See #647.
                if state.db.insert_event_and_queue_deliveries(&indexed).await? {
                    tracing::info!(
                        "Indexed event: {} at ledger {}",
                        indexed.event_type,
                        indexed.ledger_sequence
                    );
                } else {
                    tracing::debug!("Skipping already-indexed event {}", indexed.id);
                }
            }
        }

        // #850 - persist progress only after the whole page is stored.
        // Advancing past the page mid-loop would lose events on a crash.
        // `INSERT OR IGNORE` makes the worst case (full replay of the page
        // after a crash) safe and idempotent.
        //
        // #1146 - `last_ledger` and `last_cursor` are now persisted together
        // in a single transaction (`set_ledger_progress`), not as two
        // separate awaits.  Previously a crash between the two calls could
        // commit the advanced `last_ledger` without the matching
        // `last_cursor`; the next poll would then recompute `start_ledger`
        // from `last_ledger + 1` and skip whatever remained of that ledger
        // beyond the lost cursor.
        if !events.is_empty() || max_ledger > start_ledger {
            state.db.set_ledger_progress(max_ledger, next_cursor.as_deref()).await?;
        } else if events.is_empty() && latest_ledger_from_rpc > max_ledger {
            // #1147 - a quiet contract returned zero events for this
            // request. Advance the cursor to the RPC's current tip anyway,
            // so it keeps pace with the chain instead of staying frozen at
            // the same stale ledger poll after poll until it eventually
            // falls out of the retention window entirely. There is no
            // pagination cursor to preserve here (nothing was scanned past
            // `max_ledger`), so clear it and resume via `startLedger` next
            // time.
            state.db.set_ledger_progress(latest_ledger_from_rpc, None).await?;
            max_ledger = latest_ledger_from_rpc;
        } else if let Some(ref c) = next_cursor {
            // No ledger progress to report yet (and no usable `latestLedger`
            // either), but the RPC did return a pagination cursor - persist
            // it alone so this doesn't need to be re-derived from scratch.
            state.db.set_last_cursor(c).await?;
        }

        // #850 - break when the page wasn't full (no more events to page
        // through) or when the RPC didn't provide a cursor for the next page.
        if events.len() < MAX_EVENTS_PER_POLL {
            if max_ledger > start_ledger {
                tracing::debug!(
                    "Poller advanced to ledger {} (rpc latest={})",
                    max_ledger,
                    latest_ledger_from_rpc
                );
            }
            break;
        }

        match next_cursor {
            Some(c) => cursor = Some(c),
            None => {
                tracing::warn!(
                    "Full page of {} events but no cursor returned; stopping pagination",
                    events.len()
                );
                break;
            }
        }
    }

    Ok(())
}

/// Build an [`IndexedEvent`] from a raw `getEvents` entry.
///
/// The id is `sha256(rpc_event_id)` (#885). `event_index` is only used as a
/// fallback when the raw event carries no RPC `id` (older fixtures).
///
/// An event whose `inSuccessfulContractCall` field is explicitly `false` is
/// skipped (returns `None`): it came from a contract call that did not
/// succeed, so it must not be indexed/delivered as if real funding happened.
/// Real `getEvents` entries always carry this field; it is only treated as
/// optional so older/unit-test fixtures that omit it still parse.
fn parse_contract_event(
    raw: &serde_json::Value,
    contract_id: &str,
    event_index: usize,
) -> Option<IndexedEvent> {
    if raw.get("inSuccessfulContractCall") == Some(&serde_json::Value::Bool(false)) {
        return None;
    }

    let topics = raw.get("topic")?.as_array()?;
    if topics.is_empty() {
        return None;
    }

    let decoded_topics: Vec<serde_json::Value> = topics.iter().map(decode_rpc_scval).collect();
    let first_topic = decoded_topics
        .first()
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    let event_type = BridgeEventType::from_topic(first_topic)?;

    let ledger = raw.get("ledger").and_then(|l| l.as_i64()).unwrap_or(0);
    let tx_hash = raw
        .get("txHash")
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .to_string();
    // #1148 - real Soroban RPC `getEvents` entries carry `ledgerClosedAt` (the
    // time the ledger actually closed on-chain), not `createdAt` (which does
    // not exist on a `BaseEventResponse`). Falling back to the ingestion time
    // here would silently mislabel every backfilled/replayed event with the
    // time it happened to be polled rather than when the funding occurred;
    // the fallback below is kept only for fixtures/tests that omit the field.
    let timestamp = raw
        .get("ledgerClosedAt")
        .and_then(|t| t.as_str())
        .unwrap_or(&chrono::Utc::now().to_rfc3339())
        .to_string();

    let mut data = serde_json::Map::new();
    data.insert(
        "topics".to_string(),
        serde_json::Value::Array(decoded_topics.clone()),
    );
    if let Some(value) = raw.get("value") {
        data.insert("value".to_string(), decode_rpc_scval(value));
    }

    // Topic position of the asset/source/target/referrer party fields varies
    // by event: most events publish (name, source, target), but funding
    // paths sometimes interleave an asset (or two, for swaps) before the
    // parties. Map each event type to its actual topic layout so `data` gets
    // correctly labelled fields instead of a generic, sometimes-wrong
    // source/target. See #642 / #850.
    //
    // Layouts (as published by the contract, and exercised by this module's
    // tests):
    //   SwapAndFunded              -> (source_asset, target_asset, source, target)
    //   CAddressFunded             -> (asset, source, target)
    //   CommitRevealFunded         -> (asset, source, target)
    //   MetaFundExecuted           -> (asset, source, target)
    //   ReferralPaid               -> (source, referrer)
    //   FeesWithdrawn              -> (fee_collector)
    //   AdminProposed/Transferred  -> (from, to)
    //   FeeCollector*Proposed/...  -> (from, to)
    //   CrossChainFunded           -> (target)              (#1149)
    //   TimelockClaimed            -> (target)               (#1149)
    //   EmergencyWithdrawal (topic "TokensReclaimed")
    //                              -> (admin, asset)         (#1149)
    //   Initialized                -> (admin, fee_collector)  (#1149)
    //   MinimumAmountChanged / MaxWithdrawPerTxChanged
    //                              -> (old_amount, amount), i128 topics (#1149)
    //   CommitFund / BatchTransferFailed / TimelockCreated / BatchCompleted
    //   (single source topic only, no target) / remaining admin/config events
    //                              -> (source, target)
    //
    // Known pre-existing issue NOT fixed here (same root cause, out of scope
    // for #1149, which named only the six arms above): SourceDailyLimitChanged,
    // AssetFeeCapChanged, FeeBpsChanged, ReferralRateChanged,
    // MaxInstanceTtlChanged, MaxPersistentTtlChanged and AllowlistModeChanged
    // all publish two numeric (i128/u64/bool) topics that still fall into the
    // generic arm below and get mislabelled as "source"/"target".
    //
    // The generic arm must stay last: any arm after it would be unreachable
    // (see #891).
    match &event_type {
        BridgeEventType::SwapAndFunded => {
            insert_topic_str(&mut data, &decoded_topics, 1, "source_asset");
            insert_topic_str(&mut data, &decoded_topics, 2, "target_asset");
            insert_topic_str(&mut data, &decoded_topics, 3, "source");
            insert_topic_str(&mut data, &decoded_topics, 4, "target");
        }
        BridgeEventType::CAddressFunded
        | BridgeEventType::CommitRevealFunded
        | BridgeEventType::MetaFundExecuted => {
            insert_topic_str(&mut data, &decoded_topics, 1, "asset");
            insert_topic_str(&mut data, &decoded_topics, 2, "source");
            insert_topic_str(&mut data, &decoded_topics, 3, "target");
        }
        BridgeEventType::ReferralPaid => {
            insert_topic_str(&mut data, &decoded_topics, 1, "source");
            insert_topic_str(&mut data, &decoded_topics, 2, "referrer");
        }
        // ("FeesWithdrawn", fee_collector) - asset carried in value, not topics
        BridgeEventType::FeesWithdrawn => {
            insert_topic_str(&mut data, &decoded_topics, 1, "fee_collector");
        }
        // ("AdminProposed", admin, new_admin) / ("AdminTransferred", old_admin, pending)
        // ("AdminChanged", old_admin, new_admin) - one-step set_admin path
        BridgeEventType::AdminProposed
        | BridgeEventType::AdminTransferred
        | BridgeEventType::AdminChanged => {
            insert_topic_str(&mut data, &decoded_topics, 1, "from");
            insert_topic_str(&mut data, &decoded_topics, 2, "to");
        }
        // ("FeeCollectorTransferProposed", admin, new_collector) /
        // ("FeeCollectorTransferred", old, pending) /
        // ("FeeCollectorChanged", old_collector, new_collector)
        BridgeEventType::FeeCollectorTransferProposed
        | BridgeEventType::FeeCollectorTransferred
        | BridgeEventType::FeeCollectorChanged => {
            insert_topic_str(&mut data, &decoded_topics, 1, "from");
            insert_topic_str(&mut data, &decoded_topics, 2, "to");
        }
        // ("MetaSignerRegistered", source) / ("MetaSignerUnregistered", source)
        BridgeEventType::MetaSignerRegistered | BridgeEventType::MetaSignerUnregistered => {
            insert_topic_str(&mut data, &decoded_topics, 1, "source");
        }
        // ("RelayerAdded",) - admin and pubkey carried in value, not topics
        BridgeEventType::RelayerAdded => {}
        // ("CrossChainFunded", target) - recipient is the ONLY extra topic;
        // the rest (chain_id, tx_hash, amount, fee, asset) is carried in
        // value. Must be labelled "target", not "source" (#1149), or a
        // target_filter subscription never matches the address that was
        // actually paid.
        BridgeEventType::CrossChainFunded => {
            insert_topic_str(&mut data, &decoded_topics, 1, "target");
        }
        // ("TimelockClaimed", target) - same single-topic shape as
        // CrossChainFunded; (id, net_amount, fee, asset) is in value (#1149).
        BridgeEventType::TimelockClaimed => {
            insert_topic_str(&mut data, &decoded_topics, 1, "target");
        }
        // ("TokensReclaimed", admin, asset) - decodes to BridgeEventType::
        // EmergencyWithdrawal per BridgeEventType::from_topic. The asset must
        // be labelled "asset" (so asset_filter can match it), not "target"
        // (#1149).
        BridgeEventType::EmergencyWithdrawal => {
            insert_topic_str(&mut data, &decoded_topics, 1, "admin");
            insert_topic_str(&mut data, &decoded_topics, 2, "asset");
        }
        // ("Initialized", admin, fee_collector) - fee_bps is in value.
        // fee_collector must keep its own name, not be mislabelled "target"
        // (#1149).
        BridgeEventType::Initialized => {
            insert_topic_str(&mut data, &decoded_topics, 1, "admin");
            insert_topic_str(&mut data, &decoded_topics, 2, "fee_collector");
        }
        // ("MinimumAmountChanged", old_amount, amount) /
        // ("MaxWithdrawPerTxChanged", old_amount, amount) - both topics are
        // i128 amounts, not addresses; the generic arm's "source"/"target"
        // labels made no sense for these and left the raw base64 XDR
        // undecoded. Now decoded via decode_scval's U128/I128 support (#1149).
        BridgeEventType::MinimumAmountChanged | BridgeEventType::MaxWithdrawPerTxChanged => {
            insert_topic_str(&mut data, &decoded_topics, 1, "old_amount");
            insert_topic_str(&mut data, &decoded_topics, 2, "amount");
        }
        // ("AdminTransferCancelled",) / ("FeeCollectorTransferCancelled",) /
        // ("FeeTiersSet", admin) / ("LoyaltyTokenSet", admin) - admin in topics[1]
        BridgeEventType::AdminTransferCancelled
        | BridgeEventType::FeeCollectorTransferCancelled
        | BridgeEventType::FeeTiersSet
        | BridgeEventType::LoyaltyTokenSet => {
            insert_topic_str(&mut data, &decoded_topics, 1, "admin");
        }
        // ("CommitmentCancelled",) - commitment_id and source carried in value
        BridgeEventType::CommitmentCancelled => {}
        // CommitFund, BatchTransferFailed, and the remaining admin/config
        // events all publish (name, source, target).
        _ => {
            insert_topic_str(&mut data, &decoded_topics, 1, "source");
            insert_topic_str(&mut data, &decoded_topics, 2, "target");
        }
    }

    // #885 - Deterministic ID derived from the Soroban RPC event id.
    //
    // The RPC `id` is unique per event across the whole chain, so it is
    // stable across pages, polls and re-index runs. The previous scheme
    // folded a per-page event counter into the hash, which reset on every
    // page and made two events of the same transaction collide when a batch
    // spanned pages. `event_index` is only used as a fallback for fixtures
    // that predate the RPC `id` field.
    let rpc_id = raw.get("id").and_then(|v| v.as_str());
    let id = {
        let mut hasher = Sha256::new();
        match rpc_id {
            Some(rpc_id) => hasher.update(rpc_id.as_bytes()),
            None => {
                hasher.update(ledger.to_le_bytes());
                hasher.update(tx_hash.as_bytes());
                hasher.update(event_type.as_str().as_bytes());
                hasher.update(first_topic.as_bytes());
                hasher.update(event_index.to_le_bytes());
            }
        }
        hex::encode(hasher.finalize())
    };

    // #1150 - keep the RPC's own id (ledger-tx-op-event, lexicographically
    // sortable) separately from the sha256 dedup `id` above, which discards
    // its ordering information. This is what lets `/api/events` reconstruct
    // true on-chain order within a ledger and page with a stable keyset
    // cursor instead of OFFSET over a non-unique, newest-first order.
    let rpc_order = rpc_id.map(str::to_string);

    Some(IndexedEvent {
        id,
        event_type: event_type.as_str().to_string(),
        ledger_sequence: ledger,
        contract_id: contract_id.to_string(),
        tx_hash,
        timestamp,
        data: serde_json::Value::Object(data),
        rpc_order,
    })
}

/// Insert `topics[idx]` into `data[key]` as a string, if present. Used to
/// label the asset/source/target/referrer fields at their event-specific
/// topic position (see the `match event_type` above).
fn insert_topic_str(
    data: &mut serde_json::Map<String, serde_json::Value>,
    topics: &[serde_json::Value],
    idx: usize,
    key: &str,
) {
    if let Some(value) = topics.get(idx).and_then(serde_json::Value::as_str) {
        data.insert(key.to_string(), serde_json::Value::String(value.to_string()));
    }
}

/// Decode the base64 XDR representation returned by Soroban RPC. Older test
/// fixtures use already-decoded JSON strings, so those values are preserved.
fn decode_rpc_scval(value: &serde_json::Value) -> serde_json::Value {
    let Some(encoded) = value.as_str() else {
        return value.clone();
    };
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(encoded) else {
        return value.clone();
    };
    decode_scval(&bytes).unwrap_or_else(|_| value.clone())
}

fn decode_scval(bytes: &[u8]) -> Result<serde_json::Value, &'static str> {
    if bytes.len() < 4 {
        return Err("missing ScVal type");
    }
    let kind = u32::from_be_bytes(bytes[0..4].try_into().map_err(|_| "invalid type")?);
    let mut cursor = 4;
    match kind {
        0 => Ok(serde_json::Value::Bool(read_u32(bytes, &mut cursor)? != 0)),
        1 => Ok(serde_json::Value::Null),
        3 => Ok(serde_json::Value::Number(
            read_u32(bytes, &mut cursor)?.into(),
        )),
        4 => Ok(serde_json::Value::Number(
            (read_u32(bytes, &mut cursor)? as i32).into(),
        )),
        5 | 7 | 8 => {
            let number = read_u64(bytes, &mut cursor)?;
            Ok(serde_json::Value::Number(number.into()))
        }
        6 => Ok(serde_json::Value::Number(
            (read_u64(bytes, &mut cursor)? as i64).into(),
        )),
        // #1149 - ScVal::U128 / ScVal::I128: two big-endian 64-bit halves (hi,
        // lo). Represented as a decimal string, not a JSON number, since a
        // 128-bit value can exceed both i64/u64 and f64's exact-integer range.
        9 => {
            let hi = read_u64(bytes, &mut cursor)?;
            let lo = read_u64(bytes, &mut cursor)?;
            let value: u128 = ((hi as u128) << 64) | (lo as u128);
            Ok(serde_json::Value::String(value.to_string()))
        }
        10 => {
            let hi = read_u64(bytes, &mut cursor)?;
            let lo = read_u64(bytes, &mut cursor)?;
            let value: i128 = (((hi as i64) as i128) << 64) | (lo as i128);
            Ok(serde_json::Value::String(value.to_string()))
        }
        13..=15 => {
            let raw = read_opaque(bytes, &mut cursor)?;
            if kind == 15 || kind == 14 {
                Ok(serde_json::Value::String(
                    String::from_utf8(raw).map_err(|_| "invalid ScVal text")?,
                ))
            } else {
                Ok(serde_json::Value::String(format!("0x{}", hex::encode(raw))))
            }
        }
        18 => {
            let address_kind = read_u32(bytes, &mut cursor)?;
            match address_kind {
                // SC_ADDRESS_TYPE_ACCOUNT: the PublicKey union follows, whose
                // first field is the PUBLIC_KEY_TYPE_ED25519 discriminant.
                0 => {
                    let key_type = read_u32(bytes, &mut cursor)?;
                    if key_type != 0 {
                        return Err("unsupported PublicKey type");
                    }
                    let key = read_bytes(bytes, &mut cursor, 32)?;
                    Ok(serde_json::Value::String(encode_strkey(6 << 3, key)))
                }
                // SC_ADDRESS_TYPE_CONTRACT: raw 32-byte contract id.
                1 => {
                    let key = read_bytes(bytes, &mut cursor, 32)?;
                    Ok(serde_json::Value::String(encode_strkey(2 << 3, key)))
                }
                _ => Err("unsupported ScAddress type"),
            }
        }
        _ => Err("unsupported ScVal type"),
    }
}

/// Encode a 32-byte key as a Stellar strkey: version byte + payload + CRC16
/// XModem (little-endian), RFC 4648 base32 without padding. Version bytes are
/// `6 << 3` for ed25519 public keys (G...) and `2 << 3` for contracts (C...).
fn encode_strkey(version_byte: u8, payload: &[u8]) -> String {
    let mut data = Vec::with_capacity(1 + payload.len() + 2);
    data.push(version_byte);
    data.extend_from_slice(payload);
    let checksum = crc16_xmodem(&data);
    data.extend_from_slice(&checksum.to_le_bytes());
    base32_encode(&data)
}

fn crc16_xmodem(data: &[u8]) -> u16 {
    let mut crc: u16 = 0;
    for byte in data {
        crc ^= (*byte as u16) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 {
                (crc << 1) ^ 0x1021
            } else {
                crc << 1
            };
        }
    }
    crc
}

fn base32_encode(data: &[u8]) -> String {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut out = String::with_capacity((data.len() * 8).div_ceil(5));
    let mut buffer: u32 = 0;
    let mut bits: u32 = 0;
    for byte in data {
        buffer = (buffer << 8) | *byte as u32;
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPHABET[((buffer >> bits) & 0x1f) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(ALPHABET[((buffer << (5 - bits)) & 0x1f) as usize] as char);
    }
    out
}

fn read_u32(bytes: &[u8], cursor: &mut usize) -> Result<u32, &'static str> {
    let end = cursor.checked_add(4).ok_or("cursor overflow")?;
    let value = u32::from_be_bytes(
        bytes
            .get(*cursor..end)
            .ok_or("truncated u32")?
            .try_into()
            .map_err(|_| "invalid u32")?,
    );
    *cursor = end;
    Ok(value)
}

fn read_u64(bytes: &[u8], cursor: &mut usize) -> Result<u64, &'static str> {
    let end = cursor.checked_add(8).ok_or("cursor overflow")?;
    let value = u64::from_be_bytes(
        bytes
            .get(*cursor..end)
            .ok_or("truncated u64")?
            .try_into()
            .map_err(|_| "invalid u64")?,
    );
    *cursor = end;
    Ok(value)
}

fn read_bytes<'a>(
    bytes: &'a [u8],
    cursor: &mut usize,
    length: usize,
) -> Result<&'a [u8], &'static str> {
    let end = cursor.checked_add(length).ok_or("cursor overflow")?;
    let value = bytes.get(*cursor..end).ok_or("truncated bytes")?;
    *cursor = end;
    Ok(value)
}

fn read_opaque(bytes: &[u8], cursor: &mut usize) -> Result<Vec<u8>, &'static str> {
    let length = read_u32(bytes, cursor)? as usize;
    let value = read_bytes(bytes, cursor, length)?.to_vec();
    let padding = (4 - (length % 4)) % 4;
    read_bytes(bytes, cursor, padding)?;
    Ok(value)
}

/// Public-for-tests re-export of `parse_contract_event` so that `db.rs` tests
/// and external test modules can call it without making the private function
/// `pub` in the production API surface.
#[cfg(test)]
pub(crate) fn parse_contract_event_for_test(
    raw: &serde_json::Value,
    contract_id: &str,
) -> Option<IndexedEvent> {
    parse_contract_event(raw, contract_id, 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Helper: build a minimal raw event JSON with the given topics.
    fn raw_event(topics: serde_json::Value) -> serde_json::Value {
        serde_json::json!({
            "topic": topics,
            "ledger": 10,
            "txHash": "cafebabe00000000",
            "ledgerClosedAt": "2024-06-01T12:00:00Z",
            "value": null
        })
    }

    // -----------------------------------------------------------------------
    // Issue 4 - edge cases in parse_contract_event / BridgeEventType
    // -----------------------------------------------------------------------

    /// An empty topic array must return None (no event type to determine).
    #[test]
    fn test_parse_returns_none_for_empty_topics() {
        let raw = raw_event(serde_json::json!([]));
        assert!(
            parse_contract_event(&raw, "CONTRACT_A", 0).is_none(),
            "empty topics must yield None"
        );
    }

    /// A first topic that is not a known bridge event name must return None.
    #[test]
    fn test_parse_returns_none_for_unrecognized_topic() {
        let raw = raw_event(serde_json::json!(["UnknownEventXYZ"]));
        assert!(
            parse_contract_event(&raw, "CONTRACT_A", 0).is_none(),
            "unrecognized topic must yield None"
        );
    }

    /// Missing `ledger` field defaults to 0 without panicking.
    #[test]
    fn test_parse_defaults_ledger_to_zero_when_missing() {
        let raw = serde_json::json!({
            "topic": ["CAddressFunded"],
            "txHash": "aabbccdd",
            "ledgerClosedAt": "2024-01-01T00:00:00Z"
        });
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.ledger_sequence, 0, "missing ledger must default to 0");
    }

    /// Missing `txHash` field defaults to empty string without panicking.
    #[test]
    fn test_parse_defaults_tx_hash_to_empty_when_missing() {
        let raw = serde_json::json!({
            "topic": ["CAddressFunded"],
            "ledger": 5
        });
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(
            event.tx_hash, "",
            "missing txHash must default to empty string"
        );
    }

    /// Missing `ledgerClosedAt` field must not panic; a fallback timestamp is used.
    #[test]
    fn test_parse_uses_fallback_timestamp_when_ledger_closed_at_missing() {
        let raw = serde_json::json!({
            "topic": ["FeesWithdrawn"],
            "ledger": 99,
            "txHash": "1234"
        });
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        // The fallback is chrono::Utc::now().to_rfc3339(); just assert it's non-empty.
        assert!(
            !event.timestamp.is_empty(),
            "fallback timestamp must be non-empty"
        );
    }

    /// #1148: an event from a contract call that did not succeed must not be
    /// indexed/delivered as if real funding happened.
    #[test]
    fn test_parse_skips_event_when_contract_call_was_not_successful() {
        let mut raw = raw_event(serde_json::json!(["CAddressFunded", "A", "B", "C"]));
        raw["inSuccessfulContractCall"] = serde_json::json!(false);
        assert!(
            parse_contract_event(&raw, "C1", 0).is_none(),
            "inSuccessfulContractCall: false must yield None"
        );
    }

    /// #1148: a `true` (or absent, for older fixtures) inSuccessfulContractCall
    /// must not block parsing.
    #[test]
    fn test_parse_keeps_event_when_contract_call_was_successful() {
        let mut raw = raw_event(serde_json::json!(["CAddressFunded", "A", "B", "C"]));
        raw["inSuccessfulContractCall"] = serde_json::json!(true);
        assert!(
            parse_contract_event(&raw, "C1", 0).is_some(),
            "inSuccessfulContractCall: true must still parse"
        );
    }

    /// #639/#850: CAddressFunded layout is ("CAddressFunded", asset, source, target).
    #[test]
    fn test_parse_extracts_source_from_topics_index_1() {
        // NOTE: this test previously documented the pre-#639 layout. The
        // corrected layout is (name, asset, source, target), so the fields
        // land at the positions asserted below.
        let raw = raw_event(serde_json::json!([
            "CAddressFunded",
            "GASSETADDR",
            "GSOURCEADDR",
            "CTARGETADDR"
        ]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        // asset is at topics[1]
        assert_eq!(
            event.data["asset"].as_str(),
            Some("GASSETADDR"),
            "topics[1] must be stored as data.asset for CAddressFunded"
        );
        // source is at topics[2]
        assert_eq!(
            event.data["source"].as_str(),
            Some("GSOURCEADDR"),
            "topics[2] must be stored as data.source for CAddressFunded"
        );
    }

    /// topics[3] is extracted into `data["target"]` for CAddressFunded.
    #[test]
    fn test_parse_extracts_target_from_topics_index_2() {
        let raw = raw_event(serde_json::json!(["CAddressFunded", "GASSET", "GSOURCE", "CTARGET"]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(
            event.data["target"].as_str(),
            Some("CTARGET"),
            "topics[3] must be stored as data.target for CAddressFunded"
        );
    }

    /// #639: CAddressFunded topic layout is ("CAddressFunded", asset, source, target).
    /// Verify all three fields land in the correct data keys.
    #[test]
    fn test_c_address_funded_topic_mapping() {
        let raw = raw_event(serde_json::json!([
            "CAddressFunded",
            "CASSETCONTRACT",
            "GSOURCEADDR",
            "CTARGETADDR"
        ]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(
            event.data["asset"].as_str(),
            Some("CASSETCONTRACT"),
            "topics[1] must be the asset contract address"
        );
        assert_eq!(
            event.data["source"].as_str(),
            Some("GSOURCEADDR"),
            "topics[2] must be the source G-address"
        );
        assert_eq!(
            event.data["target"].as_str(),
            Some("CTARGETADDR"),
            "topics[3] must be the target C-address"
        );
    }

    /// #640: asset_filter requires data["asset"] to be present.
    /// Confirm parse_contract_event populates it for CAddressFunded.
    #[test]
    fn test_c_address_funded_populates_asset_field() {
        let raw = raw_event(serde_json::json!([
            "CAddressFunded",
            "CASSETADDR",
            "GSOURCEADDR",
            "CTARGETADDR"
        ]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert!(
            event.data.get("asset").is_some(),
            "data['asset'] must be present for CAddressFunded so asset_filter can match"
        );
    }

    /// #639/#640: FeesWithdrawn layout is ("FeesWithdrawn", fee_collector).
    /// No asset in topics - verify fee_collector is stored correctly.
    #[test]
    fn test_fees_withdrawn_topic_mapping() {
        let raw = raw_event(serde_json::json!(["FeesWithdrawn", "GCOLLECTOR"]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(
            event.data["fee_collector"].as_str(),
            Some("GCOLLECTOR"),
            "topics[1] must be stored as data.fee_collector for FeesWithdrawn"
        );
        assert!(
            event.data.get("asset").is_none(),
            "FeesWithdrawn has no asset topic - data['asset'] must be absent"
        );
    }

    /// #641: AdminProposed layout is ("AdminProposed", admin, new_admin).
    #[test]
    fn test_admin_proposed_topic_mapping() {
        let raw = raw_event(serde_json::json!(["AdminProposed", "GADMIN", "GNEWADMIN"]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.data["from"].as_str(), Some("GADMIN"));
        assert_eq!(event.data["to"].as_str(), Some("GNEWADMIN"));
    }

    /// #641: AdminTransferred layout is ("AdminTransferred", old_admin, pending).
    #[test]
    fn test_admin_transferred_topic_mapping() {
        let raw = raw_event(serde_json::json!(["AdminTransferred", "GOLDADMIN", "GNEWADMIN"]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.data["from"].as_str(), Some("GOLDADMIN"));
        assert_eq!(event.data["to"].as_str(), Some("GNEWADMIN"));
    }

    /// #641: FeeCollectorTransferProposed and FeeCollectorTransferred are now recognised.
    #[test]
    fn test_fee_collector_role_change_topics_are_recognised() {
        let proposed = raw_event(serde_json::json!([
            "FeeCollectorTransferProposed",
            "GADMIN",
            "GNEWCOLLECTOR"
        ]));
        let transferred = raw_event(serde_json::json!([
            "FeeCollectorTransferred",
            "GOLDCOLLECTOR",
            "GNEWCOLLECTOR"
        ]));
        assert!(
            parse_contract_event(&proposed, "C1", 0).is_some(),
            "FeeCollectorTransferProposed must be recognised"
        );
        assert!(
            parse_contract_event(&transferred, "C1", 0).is_some(),
            "FeeCollectorTransferred must be recognised"
        );
    }

    /// #641: The old incorrect topic strings AdminChanged / FeeCollectorChanged
    /// must NOT produce indexed events (contract never emits them).
    #[test]
    fn test_old_incorrect_role_change_topics_produce_no_event() {
        let raw_admin = raw_event(serde_json::json!(["AdminChanged", "GADMIN", "GNEWADMIN"]));
        let raw_fc = raw_event(serde_json::json!(["FeeCollectorChanged", "GCOL", "GNEWCOL"]));
        assert!(
            parse_contract_event(&raw_admin, "C1", 0).is_none(),
            "'AdminChanged' must yield None - contract never emits this"
        );
        assert!(
            parse_contract_event(&raw_fc, "C1", 0).is_none(),
            "'FeeCollectorChanged' must yield None - contract never emits this"
        );
    }

    #[test]
    fn test_parse_decodes_rpc_scval_topics_and_value() {
        // #639: CAddressFunded is ("CAddressFunded", asset, source, target) - 4 topics.
        // Base64-encoded XDR ScSymbol values for each field:
        //   "CAddressFunded" -> AAAADwAAAA5DQWRkcmVzc0Z1bmRlZAAA
        //   "CASSETADDR"     -> AAAADwAAAApDQVNTRVRBRERSAAA=
        //   "GSOURCEADDR"    -> AAAADwAAAAtHU09VUkNFQUREUgA=
        //   "CTARGETADDR"    -> AAAADwAAAAtDVEFSR0VUQUREUgA=
        let raw = serde_json::json!({
            "topic": [
                "AAAADwAAAA5DQWRkcmVzc0Z1bmRlZAAA",
                "AAAADwAAAApDQVNTRVRBRERSAAA=",
                "AAAADwAAAAtHU09VUkNFQUREUgA=",
                "AAAADwAAAAtDVEFSR0VUQUREUgA="
            ],
            "ledger": 10,
            "txHash": "cafebabe00000000",
            "ledgerClosedAt": "2024-06-01T12:00:00Z",
            "value": "AAAAAwAAACo="
        });
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.event_type, "CAddressFunded");
        assert_eq!(event.data["asset"].as_str(), Some("CASSETADDR"));
        assert_eq!(event.data["source"].as_str(), Some("GSOURCEADDR"));
        assert_eq!(event.data["target"].as_str(), Some("CTARGETADDR"));
        assert_eq!(event.data["value"], serde_json::json!(42));
    }

    /// When only one topic is present, `data["source"]` and `data["target"]`
    /// must be absent (no index-out-of-bounds or spurious entries).
    #[test]
    fn test_parse_no_source_target_when_only_one_topic() {
        let raw = raw_event(serde_json::json!(["FeesWithdrawn"]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert!(
            event.data["source"].is_null(),
            "source must be absent for single-topic event"
        );
        assert!(
            event.data["target"].is_null(),
            "target must be absent for single-topic event"
        );
    }

    /// Deterministic ID: same raw input -> same id on repeated calls.
    #[test]
    fn test_parse_deterministic_id_same_input_same_id() {
        let raw = raw_event(serde_json::json!(["CAddressFunded", "GSRC", "CTGT"]));
        let id1 = parse_contract_event(&raw, "C1", 0).unwrap().id;
        let id2 = parse_contract_event(&raw, "C1", 0).unwrap().id;
        assert_eq!(id1, id2, "IDs must be identical for the same raw event");
    }

    // -----------------------------------------------------------------------
    // Issue #642 - funding-path events (commit-reveal, swap, meta-tx, referral)
    // -----------------------------------------------------------------------

    /// `CommitFund` uses the generic (name, source, target) layout.
    #[test]
    fn test_parse_commit_fund_extracts_source_and_target() {
        let raw = raw_event(serde_json::json!(["CommitFund", "GSRC", "CTGT"]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.event_type, "CommitFund");
        assert_eq!(event.data["source"].as_str(), Some("GSRC"));
        assert_eq!(event.data["target"].as_str(), Some("CTGT"));
    }

    /// `CommitRevealFunded` publishes (name, asset, source, target) - the
    /// asset must not be mislabelled as the source.
    #[test]
    fn test_parse_commit_reveal_funded_extracts_asset_source_target() {
        let raw = raw_event(serde_json::json!([
            "CommitRevealFunded",
            "CASSET",
            "GSRC",
            "CTGT"
        ]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.event_type, "CommitRevealFunded");
        assert_eq!(event.data["asset"].as_str(), Some("CASSET"));
        assert_eq!(event.data["source"].as_str(), Some("GSRC"));
        assert_eq!(event.data["target"].as_str(), Some("CTGT"));
    }

    /// `MetaFundExecuted` shares the (name, asset, source, target) layout.
    #[test]
    fn test_parse_meta_fund_executed_extracts_asset_source_target() {
        let raw = raw_event(serde_json::json!([
            "MetaFundExecuted",
            "CASSET",
            "GSRC",
            "CTGT"
        ]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.event_type, "MetaFundExecuted");
        assert_eq!(event.data["asset"].as_str(), Some("CASSET"));
        assert_eq!(event.data["source"].as_str(), Some("GSRC"));
        assert_eq!(event.data["target"].as_str(), Some("CTGT"));
    }

    /// `SwapAndFunded` publishes (name, source_asset, target_asset, source,
    /// target) - five topics in total.
    #[test]
    fn test_parse_swap_and_funded_extracts_all_parties() {
        let raw = raw_event(serde_json::json!([
            "SwapAndFunded",
            "CSRCASSET",
            "CTGTASSET",
            "GSRC",
            "CTGT"
        ]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.event_type, "SwapAndFunded");
        assert_eq!(event.data["source_asset"].as_str(), Some("CSRCASSET"));
        assert_eq!(event.data["target_asset"].as_str(), Some("CTGTASSET"));
        assert_eq!(event.data["source"].as_str(), Some("GSRC"));
        assert_eq!(event.data["target"].as_str(), Some("CTGT"));
    }

    /// `ReferralPaid` publishes (name, source, referrer) - the second party
    /// is a referrer, not a funding target.
    #[test]
    fn test_parse_referral_paid_extracts_source_and_referrer() {
        let raw = raw_event(serde_json::json!(["ReferralPaid", "GSRC", "GREFERRER"]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.event_type, "ReferralPaid");
        assert_eq!(event.data["source"].as_str(), Some("GSRC"));
        assert_eq!(event.data["referrer"].as_str(), Some("GREFERRER"));
        assert!(event.data["target"].is_null());
    }

    /// `BatchTransferFailed` uses the generic (name, source, target) layout.
    #[test]
    fn test_parse_batch_transfer_failed_extracts_source_and_target() {
        let raw = raw_event(serde_json::json!([
            "BatchTransferFailed",
            "GSRC",
            "CTGT"
        ]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.event_type, "BatchTransferFailed");
        assert_eq!(event.data["source"].as_str(), Some("GSRC"));
        assert_eq!(event.data["target"].as_str(), Some("CTGT"));
    }

    /// #891: FeesWithdrawn must not fall through to the generic arm, which
    /// would mislabel the fee collector as `source`.
    #[test]
    fn test_fees_withdrawn_does_not_populate_source() {
        let raw = raw_event(serde_json::json!(["FeesWithdrawn", "GCOLLECTOR"]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert!(
            event.data["source"].is_null(),
            "FeesWithdrawn must not label topics[1] as source"
        );
    }

    /// #891: role-change events must not fall through to the generic arm.
    #[test]
    fn test_role_change_events_do_not_populate_source() {
        let raw = raw_event(serde_json::json!(["AdminProposed", "GADMIN", "GNEWADMIN"]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert!(
            event.data["source"].is_null(),
            "AdminProposed must not label topics[1] as source"
        );
    }

    // -----------------------------------------------------------------------
    // Issue #1149 - default topic mapping mislabelled several events' topics
    // -----------------------------------------------------------------------

    /// `CrossChainFunded` publishes (name, target). The recipient must land in
    /// `data["target"]` so a target_filter subscription matches it, not in
    /// `data["source"]` (the old, generic-arm behavior).
    #[test]
    fn test_cross_chain_funded_labels_target_not_source() {
        let raw = raw_event(serde_json::json!(["CrossChainFunded", "CRECIPIENT"]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.data["target"].as_str(), Some("CRECIPIENT"));
        assert!(
            event.data["source"].is_null(),
            "CrossChainFunded must not label topics[1] as source"
        );
    }

    /// `TimelockClaimed` publishes (name, target) - same shape as CrossChainFunded.
    #[test]
    fn test_timelock_claimed_labels_target_not_source() {
        let raw = raw_event(serde_json::json!(["TimelockClaimed", "CRECIPIENT"]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.data["target"].as_str(), Some("CRECIPIENT"));
        assert!(event.data["source"].is_null());
    }

    /// `TokensReclaimed` (BridgeEventType::EmergencyWithdrawal) publishes
    /// (name, admin, asset). The asset must land in `data["asset"]` so
    /// asset_filter can match it, not in `data["target"]`.
    #[test]
    fn test_tokens_reclaimed_labels_admin_and_asset() {
        let raw = raw_event(serde_json::json!(["TokensReclaimed", "GADMIN", "CASSET"]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.event_type, "EmergencyWithdrawal");
        assert_eq!(event.data["admin"].as_str(), Some("GADMIN"));
        assert_eq!(event.data["asset"].as_str(), Some("CASSET"));
        assert!(event.data["target"].is_null());
    }

    /// `Initialized` publishes (name, admin, fee_collector).
    #[test]
    fn test_initialized_labels_admin_and_fee_collector() {
        let raw = raw_event(serde_json::json!(["Initialized", "GADMIN", "GCOLLECTOR"]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.data["admin"].as_str(), Some("GADMIN"));
        assert_eq!(event.data["fee_collector"].as_str(), Some("GCOLLECTOR"));
        assert!(event.data["target"].is_null());
    }

    /// Encode a 128-bit value as the raw XDR bytes of `ScVal::I128` (kind 10).
    fn scval_i128(value: i128) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&10u32.to_be_bytes());
        let hi = (value >> 64) as i64;
        let lo = value as u64;
        bytes.extend_from_slice(&(hi as u64).to_be_bytes());
        bytes.extend_from_slice(&lo.to_be_bytes());
        bytes
    }

    /// `MinimumAmountChanged` publishes (name, old_amount, amount) as i128
    /// topics, not addresses - they must decode and land in "old_amount" /
    /// "amount", not be left as raw base64 XDR under "source"/"target".
    #[test]
    fn test_minimum_amount_changed_decodes_i128_topics() {
        let old_b64 = base64::engine::general_purpose::STANDARD.encode(scval_i128(100));
        let new_b64 = base64::engine::general_purpose::STANDARD.encode(scval_i128(250));
        let raw = raw_event(serde_json::json!([
            "MinimumAmountChanged",
            old_b64,
            new_b64
        ]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.data["old_amount"].as_str(), Some("100"));
        assert_eq!(event.data["amount"].as_str(), Some("250"));
        assert!(event.data["source"].is_null());
        assert!(event.data["target"].is_null());
    }

    /// `decode_scval` must decode ScVal::I128 (kind 10) for a negative value.
    #[test]
    fn test_decode_scval_i128_negative_value() {
        let bytes = scval_i128(-42);
        let decoded = decode_scval(&bytes).expect("must decode i128");
        assert_eq!(decoded.as_str(), Some("-42"));
    }

    /// Deterministic ID: different tx_hash -> different id.
    #[test]
    fn test_parse_deterministic_id_different_tx_hash_different_id() {
        let raw1 = serde_json::json!({
            "topic": ["CAddressFunded"],
            "ledger": 10,
            "txHash": "aaaa0000",
            "ledgerClosedAt": "2024-01-01T00:00:00Z"
        });
        let raw2 = serde_json::json!({
            "topic": ["CAddressFunded"],
            "ledger": 10,
            "txHash": "bbbb1111",
            "ledgerClosedAt": "2024-01-01T00:00:00Z"
        });
        let id1 = parse_contract_event(&raw1, "C1", 0).unwrap().id;
        let id2 = parse_contract_event(&raw2, "C1", 0).unwrap().id;
        assert_ne!(id1, id2, "different tx_hash must produce different IDs");
    }

    /// #885: a 150-event batch from a single transaction split over two pages
    /// must store 150 rows. The per-page counter used to reset, so the second
    /// page's events collided with the first page's ids.
    #[tokio::test]
    async fn test_poll_once_single_tx_batch_across_pages_stores_all_events() {
        use axum::routing::post;
        use std::sync::atomic::{AtomicU32, Ordering};

        fn make_event_json(ledger: i64, rpc_id: &str) -> serde_json::Value {
            serde_json::json!({
                "id": rpc_id,
                "topic": ["CAddressFunded", "CASSET", "GSOURCE", "CTARGET"],
                "ledger": ledger,
                "txHash": "same-tx-hash",
                "ledgerClosedAt": "2024-06-01T12:00:00Z",
                "value": null,
            })
        }

        let page1_events: Vec<_> = (0..MAX_EVENTS_PER_POLL)
            .map(|i| make_event_json(100, &format!("rpc-batch-{}", i)))
            .collect();
        let page2_events: Vec<_> = (MAX_EVENTS_PER_POLL..150)
            .map(|i| make_event_json(100, &format!("rpc-batch-{}", i)))
            .collect();

        let page1_response = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": { "events": page1_events, "cursor": "cursor-page-2", "latestLedger": 300 }
        });
        let page2_response = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": { "events": page2_events, "cursor": "cursor-page-3", "latestLedger": 300 }
        });

        let request_count = Arc::new(AtomicU32::new(0));
        let request_count_clone = Arc::clone(&request_count);

        let mock_router = axum::Router::new().route(
            "/",
            post(move || {
                let count = request_count_clone.fetch_add(1, Ordering::SeqCst);
                let response = if count == 0 {
                    page1_response.clone()
                } else {
                    page2_response.clone()
                };
                async move { axum::Json(response) }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, mock_router).await.unwrap();
        });

        let db = crate::db::Database::new("sqlite::memory:").await;
        db.migrate().await;
        db.set_last_ledger(99).await.unwrap();

        let state = crate::AppState {
            db: db.clone(),
            rpc_url: format!("http://{}", addr),
            contract_id: "C_TEST".to_string(),
            rpc_client: reqwest::Client::new(),
            webhook_client: reqwest::Client::new(),
            api_key_hash: String::new(),
            lookback_ledgers: 720,
        };

        tokio::time::timeout(std::time::Duration::from_secs(10), poll_once(&state))
            .await
            .expect("poll_once must terminate")
            .expect("poll_once must succeed");

        let events = db.list_events(1000, 0).await.expect("list events");
        assert_eq!(
            events.len(),
            150,
            "all 150 events of the single-tx batch must be stored"
        );
    }

    /// #885: the id is derived from the RPC event id, so the same event keeps
    /// its id regardless of its position within a page.
    #[test]
    fn test_parse_id_derives_from_rpc_event_id() {
        let raw = serde_json::json!({
            "id": "0000000123-0000000001",
            "topic": ["CAddressFunded", "CASSET", "GSOURCE", "CTARGET"],
            "ledger": 10,
            "txHash": "cafebabe00000000",
            "ledgerClosedAt": "2024-06-01T12:00:00Z",
        });
        let id_at_0 = parse_contract_event(&raw, "C1", 0).unwrap().id;
        let id_at_7 = parse_contract_event(&raw, "C1", 7).unwrap().id;
        assert_eq!(id_at_0, id_at_7, "id must not depend on the page counter");

        let expected = {
            let mut hasher = Sha256::new();
            hasher.update(b"0000000123-0000000001");
            hex::encode(hasher.finalize())
        };
        assert_eq!(id_at_0, expected, "id must be sha256(rpc event id)");
    }

    // -----------------------------------------------------------------------
    // Issue #879 - ScAddress decoding to Stellar strkeys
    // -----------------------------------------------------------------------

    /// Build the XDR bytes of `ScVal::Address` for the given address type and
    /// 32-byte key, as returned by Soroban RPC (base64 of these bytes).
    fn scval_address(address_type: u32, key: [u8; 32]) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&18u32.to_be_bytes()); // ScVal::Address
        bytes.extend_from_slice(&address_type.to_be_bytes());
        if address_type == 0 {
            bytes.extend_from_slice(&0u32.to_be_bytes()); // PUBLIC_KEY_TYPE_ED25519
        }
        bytes.extend_from_slice(&key);
        bytes
    }

    /// Account addresses must skip the PublicKey discriminant and encode as a
    /// G... strkey (version byte 6 << 3, CRC16-XModem, base32).
    #[test]
    fn test_decode_scval_account_address_encodes_g_strkey() {
        let bytes = scval_address(0, [1u8; 32]);
        let decoded = decode_scval(&bytes).expect("must decode account address");
        let strkey = decoded.as_str().expect("must be a string");
        assert!(strkey.starts_with('G'), "account strkey must start with G");
        assert_eq!(strkey.len(), 56, "strkey must be 56 chars");
        assert_eq!(
            strkey,
            encode_strkey(6 << 3, &[1u8; 32]),
            "must use the ed25519 public key version byte"
        );
    }

    /// Contract addresses encode as a C... strkey (version byte 2 << 3).
    #[test]
    fn test_decode_scval_contract_address_encodes_c_strkey() {
        let bytes = scval_address(1, [2u8; 32]);
        let decoded = decode_scval(&bytes).expect("must decode contract address");
        let strkey = decoded.as_str().expect("must be a string");
        assert!(strkey.starts_with('C'), "contract strkey must start with C");
        assert_eq!(strkey.len(), 56, "strkey must be 56 chars");
        assert_eq!(strkey, encode_strkey(2 << 3, &[2u8; 32]));
    }

    /// A target_filter must match the decoded strkey of a real XDR topic.
    #[test]
    fn test_target_filter_matches_decoded_strkey() {
        let target = encode_strkey(2 << 3, &[3u8; 32]);
        let encoded = base64::engine::general_purpose::STANDARD
            .encode(scval_address(1, [3u8; 32]));
        let raw = raw_event(serde_json::json!([
            "CAddressFunded",
            "CASSETADDR",
            "GSOURCEADDR",
            encoded
        ]));
        let event = parse_contract_event(&raw, "C1", 0).expect("must parse");
        assert_eq!(event.data["target"].as_str(), Some(target.as_str()));
    }

    // -----------------------------------------------------------------------
    // Issue #646 - cooperative shutdown
    // -----------------------------------------------------------------------

    /// Cancelling the token must make `run_poller` return instead of looping
    /// forever, so the background task can be joined on shutdown.
    #[tokio::test]
    async fn test_run_poller_returns_when_cancelled() {
        let db = crate::db::Database::new("sqlite::memory:").await;
        db.migrate().await;
        let state = Arc::new(crate::AppState {
            db,
            // Unroutable in test sandboxes / CI, so `poll_once` fails fast and
            // the loop reaches the cancellable sleep quickly.
            rpc_url: "http://127.0.0.1:1".to_string(),
            contract_id: "C_TEST".to_string(),
            rpc_client: reqwest::Client::new(),
            webhook_client: reqwest::Client::new(),
            api_key_hash: String::new(),
            lookback_ledgers: 720,
        });
        let token = CancellationToken::new();
        let worker_token = token.clone();

        let handle = tokio::spawn(run_poller(state, worker_token));

        token.cancel();

        tokio::time::timeout(std::time::Duration::from_secs(5), handle)
            .await
            .expect("worker must return promptly after cancellation")
            .expect("worker task must not panic");
    }

    // -----------------------------------------------------------------------
    // Issue #854 - RPC calls must use the timeout-configured `rpc_client`
    // -----------------------------------------------------------------------

    /// `fetch_latest_ledger` must honor the configured request timeout
    /// instead of hanging forever when the RPC node accepts a connection but
    /// never responds. This guards against #854's regression, where
    /// `AppState` had no `rpc_client` field and RPC calls fell back to an
    /// un-timed-out `reqwest::Client::new()`.
    #[tokio::test]
    async fn test_fetch_latest_ledger_times_out_on_unresponsive_rpc() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("must bind a local test listener");
        let addr = listener.local_addr().unwrap();

        // Accept the connection and then never write a response, simulating
        // a hung RPC node.
        tokio::spawn(async move {
            if let Ok((socket, _)) = listener.accept().await {
                // Hold the connection open without responding.
                let _ = socket;
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            }
        });

        let rpc_client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_millis(200))
            .timeout(std::time::Duration::from_millis(200))
            .build()
            .expect("failed to build timed-out RPC client");

        let db = crate::db::Database::new("sqlite::memory:").await;
        db.migrate().await;
        let state = crate::AppState {
            db,
            rpc_url: format!("http://{}", addr),
            contract_id: "C_TEST".to_string(),
            rpc_client,
            webhook_client: reqwest::Client::new(),
            api_key_hash: String::new(),
            lookback_ledgers: 720,
        };

        let result = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            fetch_latest_ledger(&state),
        )
        .await
        .expect("fetch_latest_ledger must return within the test's outer timeout window");

        assert!(
            result.is_err(),
            "an unresponsive RPC must surface a timeout error, not hang or succeed"
        );
    }

    // -----------------------------------------------------------------------
    // Issue #850 - poll_once pagination
    // -----------------------------------------------------------------------

    /// Mock `getEvents` that returns two pages of events, then (defensively)
    /// an empty page. The test asserts that:
    ///   - exactly two RPC requests were made (one per page),
    ///   - all 150 events across both pages are stored,
    ///   - the persisted cursor advanced to the last event's ledger.
    #[tokio::test]
    async fn test_poll_once_pages_two_pages_and_terminates() {
        use axum::routing::post;
        use std::sync::atomic::{AtomicU32, Ordering};

        fn make_event_json(ledger: i64, tx_hash: &str, rpc_id: &str) -> serde_json::Value {
            serde_json::json!({
                "id": rpc_id,
                "topic": ["CAddressFunded", "CASSET", "GSOURCE", "CTARGET"],
                "ledger": ledger,
                "txHash": tx_hash,
                "ledgerClosedAt": "2024-06-01T12:00:00Z",
                "value": null,
            })
        }

        // Page 1: MAX_EVENTS_PER_POLL events (full page).
        let page1_events: Vec<_> = (0..MAX_EVENTS_PER_POLL)
            .map(|i| make_event_json(100 + i as i64, &format!("tx-p1-{}", i), &format!("rpc-p1-{}", i)))
            .collect();
        // Page 2: 50 events (partial page -> must break).
        let page2_events: Vec<_> = (0..50)
            .map(|i| make_event_json(200 + i as i64, &format!("tx-p2-{}", i), &format!("rpc-p2-{}", i)))
            .collect();

        let page1_response = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": {
                "events": page1_events,
                "cursor": "cursor-page-2",
                "latestLedger": 300,
            }
        });
        let page2_response = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": {
                "events": page2_events,
                "cursor": "cursor-page-3",
                "latestLedger": 300,
            }
        });
        let empty_response = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": {
                "events": [],
                "cursor": "cursor-unused",
                "latestLedger": 300,
            }
        });

        let request_count = Arc::new(AtomicU32::new(0));
        let request_count_clone = Arc::clone(&request_count);

        let mock_router = axum::Router::new().route(
            "/",
            post(move || {
                let count = request_count_clone.fetch_add(1, Ordering::SeqCst);
                let response = match count {
                    0 => page1_response.clone(),
                    1 => page2_response.clone(),
                    _ => empty_response.clone(),
                };
                async move { axum::Json(response) }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, mock_router).await.unwrap();
        });

        let db = crate::db::Database::new("sqlite::memory:").await;
        db.migrate().await;
        // Seed a cursor so poll_once does NOT call fetch_latest_ledger.
        db.set_last_ledger(99).await.unwrap();

        let state = crate::AppState {
            db: db.clone(),
            rpc_url: format!("http://{}", addr),
            contract_id: "C_TEST".to_string(),
            rpc_client: reqwest::Client::new(),
            webhook_client: reqwest::Client::new(),
            api_key_hash: String::new(),
            lookback_ledgers: 720,
        };

        let result = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            poll_once(&state),
        )
        .await
        .expect("poll_once must terminate (no infinite loop)");

        result.expect("poll_once must succeed");

        let count = request_count.load(Ordering::SeqCst);
        assert_eq!(
            count, 2,
            "exactly two getEvents calls must be made (one per page)"
        );

        let events = db.list_events(1000, 0).await.expect("list events");
        assert_eq!(
            events.len(),
            150,
            "all 150 events across both pages must be stored"
        );

        let last_ledger = db.get_last_ledger().await.expect("get_last_ledger");
        assert_eq!(
            last_ledger,
            Some(249),
            "cursor must advance to the last event's ledger (200 + 49)"
        );
    }

    // -----------------------------------------------------------------------
    // Issue #882 - startLedger and pagination.cursor are mutually exclusive
    // -----------------------------------------------------------------------

    /// Mock RPC that rejects any `getEvents` request carrying both
    /// `startLedger` and `pagination.cursor`, and serves 250 events over three
    /// pages. All 250 events must be stored and the RPC cursor persisted.
    #[tokio::test]
    async fn test_poll_once_never_sends_start_ledger_with_cursor() {
        use axum::routing::post;
        use std::sync::atomic::{AtomicU32, Ordering};

        fn make_event_json(ledger: i64, tx_hash: &str) -> serde_json::Value {
            serde_json::json!({
                "topic": ["CAddressFunded", "CASSET", "GSOURCE", "CTARGET"],
                "ledger": ledger,
                "txHash": tx_hash,
                "ledgerClosedAt": "2024-06-01T12:00:00Z",
                "value": null,
            })
        }

        let page1: Vec<_> = (0..MAX_EVENTS_PER_POLL)
            .map(|i| make_event_json(100 + i as i64, &format!("tx-p1-{}", i)))
            .collect();
        let page2: Vec<_> = (0..MAX_EVENTS_PER_POLL)
            .map(|i| make_event_json(200 + i as i64, &format!("tx-p2-{}", i)))
            .collect();
        let page3: Vec<_> = (0..50)
            .map(|i| make_event_json(300 + i as i64, &format!("tx-p3-{}", i)))
            .collect();

        let responses = vec![
            serde_json::json!({
                "jsonrpc": "2.0", "id": 1,
                "result": { "events": page1, "cursor": "cursor-page-2", "latestLedger": 400 }
            }),
            serde_json::json!({
                "jsonrpc": "2.0", "id": 1,
                "result": { "events": page2, "cursor": "cursor-page-3", "latestLedger": 400 }
            }),
            serde_json::json!({
                "jsonrpc": "2.0", "id": 1,
                "result": { "events": page3, "cursor": "cursor-page-4", "latestLedger": 400 }
            }),
        ];

        let request_count = Arc::new(AtomicU32::new(0));
        let request_count_clone = Arc::clone(&request_count);

        let mock_router = axum::Router::new().route(
            "/",
            post(move |axum::Json(body): axum::Json<serde_json::Value>| {
                let count = request_count_clone.fetch_add(1, Ordering::SeqCst);
                let params = body.get("params").cloned().unwrap_or_default();
                let has_start = params.get("startLedger").is_some();
                let has_cursor = params
                    .get("pagination")
                    .and_then(|p| p.get("cursor"))
                    .is_some();
                let response = if has_start && has_cursor {
                    serde_json::json!({
                        "jsonrpc": "2.0", "id": 1,
                        "error": { "code": -32602, "message": "startLedger and cursor are mutually exclusive" }
                    })
                } else {
                    responses
                        .get(count as usize)
                        .cloned()
                        .unwrap_or_else(|| {
                            serde_json::json!({
                                "jsonrpc": "2.0", "id": 1,
                                "result": { "events": [], "cursor": "cursor-unused", "latestLedger": 400 }
                            })
                        })
                };
                async move { axum::Json(response) }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, mock_router).await.unwrap();
        });

        let db = crate::db::Database::new("sqlite::memory:").await;
        db.migrate().await;
        // Seed a ledger cursor so poll_once does NOT call fetch_latest_ledger.
        db.set_last_ledger(99).await.unwrap();

        let state = crate::AppState {
            db: db.clone(),
            rpc_url: format!("http://{}", addr),
            contract_id: "C_TEST".to_string(),
            rpc_client: reqwest::Client::new(),
            webhook_client: reqwest::Client::new(),
            api_key_hash: String::new(),
            lookback_ledgers: 720,
        };

        tokio::time::timeout(std::time::Duration::from_secs(10), poll_once(&state))
            .await
            .expect("poll_once must terminate")
            .expect("poll_once must succeed");

        assert_eq!(
            request_count.load(Ordering::SeqCst),
            3,
            "exactly three getEvents calls must be made (one per page)"
        );

        let events = db.list_events(1000, 0).await.expect("list events");
        assert_eq!(events.len(), 250, "all 250 events must be stored");

        assert_eq!(
            db.get_last_cursor().await.expect("get_last_cursor"),
            Some("cursor-page-4".to_string()),
            "the RPC cursor must be persisted for the next poll"
        );
    }
}
