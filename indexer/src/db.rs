use crate::events::IndexedEvent;
use crate::webhook::{CreateSubscription, Subscription, WebhookDelivery};
use base64::Engine;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePool, SqlitePoolOptions};
use sqlx::{Sqlite, Transaction};
use std::str::FromStr;

/// Raw column tuple for an `events` row, in SELECT order:
/// id, event_type, ledger_sequence, contract_id, tx_hash, timestamp, data, rpc_order.
type EventRow = (
    String,
    String,
    i64,
    String,
    String,
    String,
    String,
    Option<String>,
);

/// Opaque keyset-pagination cursor for `/api/events` (#1150). Encodes the
/// full stable sort key `(ledger_sequence, rpc_order, id)` of the last row
/// already returned, so "give me the next page after this" is immune to the
/// OFFSET-based races a non-unique, newest-first order has under concurrent
/// inserts: an insert ahead of the cursor can't shift it, and `id` (unique)
/// breaks every tie `ledger_sequence`/`rpc_order` leave unresolved.
#[derive(serde::Serialize, serde::Deserialize)]
struct EventCursor {
    ledger_sequence: i64,
    rpc_order: String,
    id: String,
}

fn encode_event_cursor(ledger_sequence: i64, rpc_order: &Option<String>, id: &str) -> String {
    let cursor = EventCursor {
        ledger_sequence,
        rpc_order: rpc_order.clone().unwrap_or_default(),
        id: id.to_string(),
    };
    let json = serde_json::to_vec(&cursor).unwrap_or_default();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json)
}

fn decode_event_cursor(raw: &str) -> Option<EventCursor> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(raw)
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Raw column tuple for a `subscriptions` row, in SELECT order:
/// id, url, event_type, asset_filter, source_filter, target_filter, active, secret, created_at.
type SubscriptionRow = (
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    bool,
    String,
    String,
);

/// Raw column tuple for a `webhook_deliveries` row, in SELECT order:
/// id, subscription_id, event_id, status, attempts, next_retry_at, last_error, created_at.
type WebhookDeliveryRow = (
    String,
    String,
    String,
    String,
    i32,
    Option<String>,
    Option<String>,
    String,
);

#[derive(Clone)]
pub struct Database {
    pub(crate) pool: SqlitePool,
}

impl Database {
    pub async fn new(url: &str) -> Self {
        let options = SqliteConnectOptions::from_str(url)
            .expect("Failed to parse database connection URL")
            .foreign_keys(true)
            .create_if_missing(true);

        let pool = SqlitePoolOptions::new()
            .max_connections(5)
            .connect_with(options)
            .await
            .expect("Failed to connect to database");
        Self { pool }
    }

    pub async fn migrate(&self) {
        sqlx::migrate!("./migrations")
            .run(&self.pool)
            .await
            .expect("Failed to run migrations");
    }

    pub async fn get_last_ledger(&self) -> Result<Option<i64>, sqlx::Error> {
        let row: Option<(String,)> =
            sqlx::query_as("SELECT value FROM indexer_state WHERE key = 'last_ledger'")
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|(v,)| v.parse().unwrap_or(0)))
    }

    pub async fn set_last_ledger(&self, ledger: i64) -> Result<(), sqlx::Error> {
        sqlx::query(
            "INSERT INTO indexer_state (key, value) VALUES ('last_ledger', ?1)
             ON CONFLICT(key) DO UPDATE SET value = ?1",
        )
        .bind(ledger.to_string())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Read the persisted RPC pagination cursor (`indexer_state.last_cursor`).
    pub async fn get_last_cursor(&self) -> Result<Option<String>, sqlx::Error> {
        let row: Option<(String,)> =
            sqlx::query_as("SELECT value FROM indexer_state WHERE key = 'last_cursor'")
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|(v,)| v))
    }

    /// Persist the RPC pagination cursor so the next poll resumes from it.
    pub async fn set_last_cursor(&self, cursor: &str) -> Result<(), sqlx::Error> {
        sqlx::query(
            "INSERT INTO indexer_state (key, value) VALUES ('last_cursor', ?1)
             ON CONFLICT(key) DO UPDATE SET value = ?1",
        )
        .bind(cursor)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Drop the persisted RPC cursor (e.g. after it expired server-side) so the
    /// next poll falls back to `startLedger`.
    pub async fn clear_last_cursor(&self) -> Result<(), sqlx::Error> {
        sqlx::query("DELETE FROM indexer_state WHERE key = 'last_cursor'")
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Persist `last_ledger` and `last_cursor` together in one transaction.
    ///
    /// `set_last_ledger` and `set_last_cursor` used to be called back to
    /// back from the poller; a crash between the two could commit the
    /// advanced ledger without the matching cursor, which made the next
    /// poll resume from `last_ledger + 1` and skip whatever remained of
    /// that ledger beyond the lost cursor (#1146). Doing both writes in one
    /// transaction closes that window: either both land or neither does.
    ///
    /// `cursor = None` clears `last_cursor` (e.g. when progress is being
    /// recorded as a plain ledger number with no RPC pagination cursor to
    /// preserve, such as the #1147 quiet-contract catch-up and
    /// out-of-range-recovery paths).
    pub async fn set_ledger_progress(
        &self,
        ledger: i64,
        cursor: Option<&str>,
    ) -> Result<(), sqlx::Error> {
        let mut tx = self.pool.begin().await?;

        sqlx::query(
            "INSERT INTO indexer_state (key, value) VALUES ('last_ledger', ?1)
             ON CONFLICT(key) DO UPDATE SET value = ?1",
        )
        .bind(ledger.to_string())
        .execute(&mut *tx)
        .await?;

        match cursor {
            Some(c) => {
                sqlx::query(
                    "INSERT INTO indexer_state (key, value) VALUES ('last_cursor', ?1)
                     ON CONFLICT(key) DO UPDATE SET value = ?1",
                )
                .bind(c)
                .execute(&mut *tx)
                .await?;
            }
            None => {
                sqlx::query("DELETE FROM indexer_state WHERE key = 'last_cursor'")
                    .execute(&mut *tx)
                    .await?;
            }
        }

        tx.commit().await?;
        Ok(())
    }

    /// Insert an event, ignoring it if its id was already indexed.
    ///
    /// Returns `true` when a new row was written and `false` when the event was
    /// a duplicate. Callers use this to avoid re-queuing webhook deliveries for
    /// an event that has already been delivered.
    pub async fn insert_event(&self, event: &IndexedEvent) -> Result<bool, sqlx::Error> {
        let data_str = serde_json::to_string(&event.data).unwrap_or_default();
        let result = sqlx::query(
            "INSERT OR IGNORE INTO events (id, event_type, ledger_sequence, contract_id, tx_hash, timestamp, data, rpc_order)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        )
        .bind(&event.id)
        .bind(&event.event_type)
        .bind(event.ledger_sequence)
        .bind(&event.contract_id)
        .bind(&event.tx_hash)
        .bind(&event.timestamp)
        .bind(&data_str)
        .bind(&event.rpc_order)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    /// Inserts `event` and, if it was newly indexed (not a re-poll of an
    /// already-seen event), queues its webhook deliveries -- both inside one
    /// SQLite transaction.
    ///
    /// `insert_event` and `queue_webhook_deliveries` used to run as two
    /// separate statements. If the process died (or `queue_webhook_deliveries`
    /// errored) between them, the event was committed but its deliveries were
    /// not; the next poll would then see the event as a duplicate
    /// (`insert_event` returns false) and never queue it, permanently losing
    /// those webhooks. Doing both under one transaction means either both
    /// happen or neither does. See #647.
    pub async fn insert_event_and_queue_deliveries(
        &self,
        event: &IndexedEvent,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.pool.begin().await?;

        let data_str = serde_json::to_string(&event.data).unwrap_or_default();
        let result = sqlx::query(
            "INSERT OR IGNORE INTO events (id, event_type, ledger_sequence, contract_id, tx_hash, timestamp, data, rpc_order)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        )
        .bind(&event.id)
        .bind(&event.event_type)
        .bind(event.ledger_sequence)
        .bind(&event.contract_id)
        .bind(&event.tx_hash)
        .bind(&event.timestamp)
        .bind(&data_str)
        .bind(&event.rpc_order)
        .execute(&mut *tx)
        .await?;
        let inserted = result.rows_affected() > 0;

        if inserted {
            Self::queue_webhook_deliveries_tx(&mut tx, event, None).await?;
        }

        tx.commit().await?;
        Ok(inserted)
    }

    /// Same subscription-matching and insert logic as
    /// [`Database::queue_webhook_deliveries`], but run against an open
    /// transaction so callers can commit it atomically alongside another
    /// write (see [`Database::insert_event_and_queue_deliveries`]).
    ///
    /// `only_subscription` restricts matching to a single subscription id.
    /// Returns the number of deliveries inserted.
    async fn queue_webhook_deliveries_tx(
        tx: &mut Transaction<'_, Sqlite>,
        event: &IndexedEvent,
        only_subscription: Option<&str>,
    ) -> Result<u64, sqlx::Error> {
        let subs: Vec<SubscriptionRow> = sqlx::query_as(
            "SELECT id, url, event_type, asset_filter, source_filter, target_filter, active, secret, created_at
             FROM subscriptions WHERE active = 1",
        )
        .fetch_all(&mut *tx)
        .await?;

        let now = chrono::Utc::now().to_rfc3339();
        let data = &event.data;
        let mut enqueued = 0u64;

        for (sub_id, _url, event_type, asset_filter, source_filter, target_filter, _active, _secret, _created_at) in
            subs
        {
            if let Some(only) = only_subscription {
                if only != sub_id {
                    continue;
                }
            }
            if let Some(ref et) = event_type {
                if et != &event.event_type {
                    continue;
                }
            }
            if let Some(ref af) = asset_filter {
                match data.get("asset").and_then(|v| v.as_str()) { Some(asset) if asset == af => {}, _ => continue }
            }
            if let Some(ref sf) = source_filter {
                match data.get("source").and_then(|v| v.as_str()) { Some(source) if source == sf => {}, _ => continue }
            }
            if let Some(ref tf) = target_filter {
                match data.get("target").and_then(|v| v.as_str()) { Some(target) if target == tf => {}, _ => continue }
            }

            let delivery_id = uuid::Uuid::new_v4().to_string();
            // A replay of an already-queued (subscription, event) pair re-arms
            // the existing row instead of inserting a duplicate, keeping its
            // delivery_id. See #894.
            sqlx::query(
                "INSERT INTO webhook_deliveries (id, subscription_id, event_id, status, attempts, next_retry_at, created_at)
                 VALUES (?1, ?2, ?3, 'pending', 0, ?4, ?4)
                 ON CONFLICT(subscription_id, event_id) DO UPDATE SET
                     status = 'pending',
                     next_retry_at = excluded.next_retry_at",
            )
            .bind(&delivery_id)
            .bind(&sub_id)
            .bind(&event.id)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
            enqueued += 1;
        }
        Ok(enqueued)
    }

    /// Lists events, newest first, with legacy OFFSET-based pagination.
    ///
    /// Deprecated in favor of [`Database::list_events_page`] (#1150): OFFSET
    /// over `ledger_sequence DESC` shifts under concurrent inserts (every
    /// event the poller inserts moves older rows down one position), and
    /// `ledger_sequence` is not unique so ties are broken in an unspecified
    /// SQLite order. Kept only so existing `offset=`-based callers keep
    /// working exactly as before; new callers should use `after` (see
    /// `EventQuery::after`).
    pub async fn list_events(
        &self,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<IndexedEvent>, sqlx::Error> {
        let rows: Vec<EventRow> = sqlx::query_as(
            "SELECT id, event_type, ledger_sequence, contract_id, tx_hash, timestamp, data, rpc_order
             FROM events ORDER BY ledger_sequence DESC LIMIT ?1 OFFSET ?2",
        )
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows.into_iter().map(row_to_event).collect())
    }

    /// Lists events, newest first, with legacy OFFSET-based pagination.
    /// Deprecated for the same reasons as [`Database::list_events`]; see
    /// [`Database::list_events_by_type_page`].
    pub async fn list_events_by_type(
        &self,
        event_type: &str,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<IndexedEvent>, sqlx::Error> {
        let rows: Vec<EventRow> = sqlx::query_as(
            "SELECT id, event_type, ledger_sequence, contract_id, tx_hash, timestamp, data, rpc_order
             FROM events WHERE event_type = ?1 ORDER BY ledger_sequence DESC LIMIT ?2 OFFSET ?3",
        )
        .bind(event_type)
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows.into_iter().map(row_to_event).collect())
    }

    /// Lists events, newest first, using stable keyset pagination (#1150).
    ///
    /// `after` is an opaque cursor from a previous page's last event (see
    /// [`Database::event_cursor`]); when `None`, returns the first page. The
    /// sort key `(ledger_sequence, rpc_order, id)` is unique (via `id`), so
    /// paging via "rows strictly after this exact key" is stable under
    /// concurrent inserts and correctly orders ties within a ledger using the
    /// RPC's own event ordering, unlike the non-unique `ledger_sequence DESC`
    /// OFFSET pagination in [`Database::list_events`].
    pub async fn list_events_page(
        &self,
        limit: i64,
        after: Option<&str>,
    ) -> Result<Vec<IndexedEvent>, sqlx::Error> {
        let rows = match after.and_then(decode_event_cursor) {
            Some(c) => {
                sqlx::query_as::<_, EventRow>(
                    "SELECT id, event_type, ledger_sequence, contract_id, tx_hash, timestamp, data, rpc_order
                     FROM events
                     WHERE (ledger_sequence, COALESCE(rpc_order, ''), id) < (?1, ?2, ?3)
                     ORDER BY ledger_sequence DESC, COALESCE(rpc_order, '') DESC, id DESC
                     LIMIT ?4",
                )
                .bind(c.ledger_sequence)
                .bind(c.rpc_order)
                .bind(c.id)
                .bind(limit)
                .fetch_all(&self.pool)
                .await?
            }
            None => {
                sqlx::query_as::<_, EventRow>(
                    "SELECT id, event_type, ledger_sequence, contract_id, tx_hash, timestamp, data, rpc_order
                     FROM events
                     ORDER BY ledger_sequence DESC, COALESCE(rpc_order, '') DESC, id DESC
                     LIMIT ?1",
                )
                .bind(limit)
                .fetch_all(&self.pool)
                .await?
            }
        };

        Ok(rows.into_iter().map(row_to_event).collect())
    }

    /// Same as [`Database::list_events_page`], filtered to one `event_type`.
    pub async fn list_events_by_type_page(
        &self,
        event_type: &str,
        limit: i64,
        after: Option<&str>,
    ) -> Result<Vec<IndexedEvent>, sqlx::Error> {
        let rows = match after.and_then(decode_event_cursor) {
            Some(c) => {
                sqlx::query_as::<_, EventRow>(
                    "SELECT id, event_type, ledger_sequence, contract_id, tx_hash, timestamp, data, rpc_order
                     FROM events
                     WHERE event_type = ?1
                       AND (ledger_sequence, COALESCE(rpc_order, ''), id) < (?2, ?3, ?4)
                     ORDER BY ledger_sequence DESC, COALESCE(rpc_order, '') DESC, id DESC
                     LIMIT ?5",
                )
                .bind(event_type)
                .bind(c.ledger_sequence)
                .bind(c.rpc_order)
                .bind(c.id)
                .bind(limit)
                .fetch_all(&self.pool)
                .await?
            }
            None => {
                sqlx::query_as::<_, EventRow>(
                    "SELECT id, event_type, ledger_sequence, contract_id, tx_hash, timestamp, data, rpc_order
                     FROM events
                     WHERE event_type = ?1
                     ORDER BY ledger_sequence DESC, COALESCE(rpc_order, '') DESC, id DESC
                     LIMIT ?2",
                )
                .bind(event_type)
                .bind(limit)
                .fetch_all(&self.pool)
                .await?
            }
        };

        Ok(rows.into_iter().map(row_to_event).collect())
    }

    /// Builds the opaque `after` cursor for the page a caller just received,
    /// from its last (oldest) event. `/api/events` and
    /// `/api/events/:event_type` attach this to their response so the client
    /// can request the next page without computing the sort key itself.
    pub fn event_cursor(event: &IndexedEvent) -> String {
        encode_event_cursor(event.ledger_sequence, &event.rpc_order, &event.id)
    }

    pub async fn list_events_from_ledger(
        &self,
        from_ledger: i64,
        limit: i64,
    ) -> Result<Vec<IndexedEvent>, sqlx::Error> {
        let rows: Vec<EventRow> = sqlx::query_as(
            "SELECT id, event_type, ledger_sequence, contract_id, tx_hash, timestamp, data, rpc_order
             FROM events WHERE ledger_sequence >= ?1 ORDER BY ledger_sequence ASC LIMIT ?2",
        )
        .bind(from_ledger)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows.into_iter().map(row_to_event).collect())
    }

    pub async fn create_subscription(
        &self,
        req: CreateSubscription,
    ) -> Result<Subscription, sqlx::Error> {
        let id = uuid::Uuid::new_v4().to_string();
        let secret = uuid::Uuid::new_v4().to_string();
        let now = chrono::Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO subscriptions (id, url, event_type, asset_filter, source_filter, target_filter, active, secret, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8)",
        )
        .bind(&id)
        .bind(&req.url)
        .bind(&req.event_type)
        .bind(&req.asset_filter)
        .bind(&req.source_filter)
        .bind(&req.target_filter)
        .bind(&secret)
        .bind(&now)
        .execute(&self.pool)
        .await?;

        Ok(Subscription {
            id,
            url: req.url,
            event_type: req.event_type,
            asset_filter: req.asset_filter,
            source_filter: req.source_filter,
            target_filter: req.target_filter,
            active: true,
            secret,
            created_at: now,
        })
    }

    pub async fn list_subscriptions(&self) -> Result<Vec<Subscription>, sqlx::Error> {
        let rows: Vec<SubscriptionRow> =
            sqlx::query_as(
                "SELECT id, url, event_type, asset_filter, source_filter, target_filter, active, secret, created_at
                 FROM subscriptions WHERE active = 1",
            )
            .fetch_all(&self.pool)
            .await?;

        Ok(rows
            .into_iter()
            .map(
                |(
                    id,
                    url,
                    event_type,
                    asset_filter,
                    source_filter,
                    target_filter,
                    active,
                    secret,
                    created_at,
                )| {
                    Subscription {
                        id,
                        url,
                        event_type,
                        asset_filter,
                        source_filter,
                        target_filter,
                        active,
                        secret,
                        created_at,
                    }
                },
            )
            .collect())
    }

    /// Soft-deletes a subscription. Returns `true` when a row was updated and
    /// `false` when no active subscription matched `id`.
    pub async fn delete_subscription(&self, id: &str) -> Result<bool, sqlx::Error> {
        let result = sqlx::query("UPDATE subscriptions SET active = 0 WHERE id = ?1")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected() > 0)
    }

    pub async fn queue_webhook_deliveries(&self, event: &IndexedEvent) -> Result<(), sqlx::Error> {
        let subs = self.list_subscriptions().await?;
        let now = chrono::Utc::now().to_rfc3339();

        for sub in subs {
            if let Some(ref et) = sub.event_type {
                if et != &event.event_type {
                    continue;
                }
            }

            let data = &event.data;

            // #640: filters must fail CLOSED — if the event does not carry the
            // filtered field at all, it does NOT match the subscription.
            if let Some(ref af) = sub.asset_filter {
                match data.get("asset").and_then(|v| v.as_str()) {
                    Some(asset) if asset == af => {} // field present and matches → keep going
                    _ => continue,                   // missing or non-matching → skip
                }
            }
            if let Some(ref sf) = sub.source_filter {
                match data.get("source").and_then(|v| v.as_str()) {
                    Some(source) if source == sf => {}
                    _ => continue,
                }
            }
            if let Some(ref tf) = sub.target_filter {
                match data.get("target").and_then(|v| v.as_str()) {
                    Some(target) if target == tf => {}
                    _ => continue,
                }
            }

            let delivery_id = uuid::Uuid::new_v4().to_string();
            // A replay of an already-queued (subscription, event) pair re-arms
            // the existing row instead of inserting a duplicate, keeping its
            // delivery_id. See #894.
            sqlx::query(
                "INSERT INTO webhook_deliveries (id, subscription_id, event_id, status, attempts, next_retry_at, created_at)
                 VALUES (?1, ?2, ?3, 'pending', 0, ?4, ?4)
                 ON CONFLICT(subscription_id, event_id) DO UPDATE SET
                     status = 'pending',
                     next_retry_at = excluded.next_retry_at",
            )
            .bind(&delivery_id)
            .bind(&sub.id)
            .bind(&event.id)
            .bind(&now)
            .execute(&self.pool)
            .await?;
        }
        Ok(())
    }

    /// Re-queues webhook deliveries for already-indexed events.
    ///
    /// Selects events by id (`event_ids`) and/or by ledger range
    /// (`from_ledger`, ascending, capped at `limit`), then inserts a fresh
    /// `pending` delivery for every active subscription that matches each
    /// event -- all inside one transaction. Matching uses the same
    /// fail-closed filter rules as [`Database::queue_webhook_deliveries`].
    ///
    /// Returns the number of deliveries enqueued, or `None` when `event_ids`
    /// was non-empty but some of those ids are not indexed (nothing is
    /// written in that case).
    pub async fn enqueue_replay(
        &self,
        event_ids: &[String],
        from_ledger: Option<i64>,
        limit: i64,
        subscription_id: Option<&str>,
    ) -> Result<Option<u64>, sqlx::Error> {
        let mut tx = self.pool.begin().await?;

        let mut events: Vec<IndexedEvent> = Vec::new();
        if !event_ids.is_empty() {
            for id in event_ids {
                let row: Option<EventRow> =
                    sqlx::query_as(
                        "SELECT id, event_type, ledger_sequence, contract_id, tx_hash, timestamp, data, rpc_order
                         FROM events WHERE id = ?1",
                    )
                    .bind(id)
                    .fetch_optional(&mut *tx)
                    .await?;
                match row {
                    Some(row) => events.push(row_to_event(row)),
                    None => return Ok(None),
                }
            }
        } else if let Some(from_ledger) = from_ledger {
            let rows: Vec<EventRow> =
                sqlx::query_as(
                    "SELECT id, event_type, ledger_sequence, contract_id, tx_hash, timestamp, data, rpc_order
                     FROM events WHERE ledger_sequence >= ?1
                     ORDER BY ledger_sequence ASC LIMIT ?2",
                )
                .bind(from_ledger)
                .bind(limit)
                .fetch_all(&mut *tx)
                .await?;
            events = rows.into_iter().map(row_to_event).collect();
        }

        let mut enqueued = 0u64;
        for event in &events {
            enqueued += Self::queue_webhook_deliveries_tx(&mut tx, event, subscription_id).await?;
        }

        tx.commit().await?;
        Ok(Some(enqueued))
    }

    /// Fetch the due deliveries for every subscription, fairly.
    ///
    /// Each subscription contributes at most `per_subscription` of its oldest
    /// due rows (FIFO by `created_at`), so one subscription with a large
    /// backlog can no longer consume a global `LIMIT` and starve the others
    /// (#1065). Rows whose backoff has not elapsed are skipped.
    pub async fn get_pending_deliveries(
        &self,
        per_subscription: i64,
    ) -> Result<Vec<WebhookDelivery>, sqlx::Error> {
        let now = chrono::Utc::now().to_rfc3339();
        let rows: Vec<WebhookDeliveryRow> =
            sqlx::query_as(
                "SELECT id, subscription_id, event_id, status, attempts, next_retry_at, last_error, created_at
                 FROM (
                     SELECT id, subscription_id, event_id, status, attempts, next_retry_at, last_error, created_at,
                            ROW_NUMBER() OVER (
                                PARTITION BY subscription_id
                                ORDER BY created_at ASC, id ASC
                            ) AS rn
                     FROM webhook_deliveries
                     WHERE status = 'pending'
                       AND (next_retry_at IS NULL OR next_retry_at <= ?1)
                 )
                 WHERE rn <= ?2
                 ORDER BY created_at ASC, id ASC",
            )
            .bind(&now)
            .bind(per_subscription)
            .fetch_all(&self.pool)
            .await?;

        Ok(rows.into_iter().map(row_to_delivery).collect())
    }

    pub async fn mark_delivery_success(&self, id: &str) -> Result<(), sqlx::Error> {
        sqlx::query(
            "UPDATE webhook_deliveries SET status = 'delivered', attempts = attempts + 1 WHERE id = ?1",
        )
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn mark_delivery_failed(
        &self,
        id: &str,
        error: &str,
        next_retry: &str,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            "UPDATE webhook_deliveries SET attempts = attempts + 1, last_error = ?2, next_retry_at = ?3
             WHERE id = ?1",
        )
        .bind(id)
        .bind(error)
        .bind(next_retry)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn mark_delivery_dead(&self, id: &str, error: &str) -> Result<(), sqlx::Error> {
        sqlx::query(
            "UPDATE webhook_deliveries SET status = 'dead', last_error = ?2, attempts = attempts + 1
             WHERE id = ?1",
        )
        .bind(id)
        .bind(error)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn get_subscription_url(&self, id: &str) -> Result<Option<String>, sqlx::Error> {
        let row: Option<(String,)> =
            sqlx::query_as("SELECT url FROM subscriptions WHERE id = ?1 AND active = 1")
                .bind(id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|(url,)| url))
    }

    pub async fn get_subscription_secret(&self, id: &str) -> Result<Option<String>, sqlx::Error> {
        let row: Option<(String,)> =
            sqlx::query_as("SELECT secret FROM subscriptions WHERE id = ?1 AND active = 1")
                .bind(id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|(secret,)| secret))
    }

    /// Replaces the signing secret of an active subscription and returns the
    /// new secret. Returns `None` when no active subscription has that id.
    pub async fn rotate_subscription_secret(
        &self,
        id: &str,
    ) -> Result<Option<String>, sqlx::Error> {
        let secret = uuid::Uuid::new_v4().to_string();
        let result = sqlx::query(
            "UPDATE subscriptions SET secret = ?2 WHERE id = ?1 AND active = 1",
        )
        .bind(id)
        .bind(&secret)
        .execute(&self.pool)
        .await?;

        if result.rows_affected() == 0 {
            return Ok(None);
        }
        Ok(Some(secret))
    }

    pub async fn get_event_by_id(&self, id: &str) -> Result<Option<IndexedEvent>, sqlx::Error> {
        let row: Option<EventRow> = sqlx::query_as(
            "SELECT id, event_type, ledger_sequence, contract_id, tx_hash, timestamp, data, rpc_order
             FROM events WHERE id = ?1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(row_to_event))
    }

    /// Lists webhook deliveries, newest first, optionally filtered by status.
    pub async fn list_deliveries(
        &self,
        status: Option<&str>,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<WebhookDelivery>, sqlx::Error> {
        let rows: Vec<WebhookDeliveryRow> = sqlx::query_as(
            "SELECT id, subscription_id, event_id, status, attempts, next_retry_at, last_error, created_at
             FROM webhook_deliveries
             WHERE (?1 IS NULL OR status = ?1)
             ORDER BY created_at DESC LIMIT ?2 OFFSET ?3",
        )
        .bind(status)
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows.into_iter().map(row_to_delivery).collect())
    }

    /// Re-queues a dead delivery so the worker picks it up again.
    ///
    /// Only rows with `status = 'dead'` are touched; a delivered or pending
    /// row is left alone. Returns `true` when a row changed.
    pub async fn retry_delivery(&self, id: &str) -> Result<bool, sqlx::Error> {
        let now = chrono::Utc::now().to_rfc3339();
        let result = sqlx::query(
            "UPDATE webhook_deliveries
             SET status = 'pending', next_retry_at = ?2, attempts = 0, last_error = NULL
             WHERE id = ?1 AND status = 'dead'",
        )
        .bind(id)
        .bind(&now)
        .execute(&self.pool)
        .await?;

        Ok(result.rows_affected() > 0)
    }

    /// Returns the status of a delivery, or `None` when no such row exists.
    pub async fn get_delivery_status(&self, id: &str) -> Result<Option<String>, sqlx::Error> {
        let row: Option<(String,)> =
            sqlx::query_as("SELECT status FROM webhook_deliveries WHERE id = ?1")
                .bind(id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|(status,)| status))
    }

    pub async fn get_stats(&self) -> Result<serde_json::Value, sqlx::Error> {
        let total_events: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM events")
            .fetch_one(&self.pool)
            .await?;

        let total_subs: (i64,) =
            sqlx::query_as("SELECT COUNT(*) FROM subscriptions WHERE active = 1")
                .fetch_one(&self.pool)
                .await?;

        let pending_deliveries: (i64,) =
            sqlx::query_as("SELECT COUNT(*) FROM webhook_deliveries WHERE status = 'pending'")
                .fetch_one(&self.pool)
                .await?;

        let dead_deliveries: (i64,) =
            sqlx::query_as("SELECT COUNT(*) FROM webhook_deliveries WHERE status = 'dead'")
                .fetch_one(&self.pool)
                .await?;

        let last_ledger = self.get_last_ledger().await?.unwrap_or(0);

        let event_counts: Vec<(String, i64)> = sqlx::query_as(
            "SELECT event_type, COUNT(*) FROM events GROUP BY event_type ORDER BY COUNT(*) DESC",
        )
        .fetch_all(&self.pool)
        .await?;

        let counts: serde_json::Map<String, serde_json::Value> = event_counts
            .into_iter()
            .map(|(k, v)| (k, serde_json::Value::Number(v.into())))
            .collect();

        Ok(serde_json::json!({
            "total_events": total_events.0,
            "active_subscriptions": total_subs.0,
            "pending_deliveries": pending_deliveries.0,
            "dead_deliveries": dead_deliveries.0,
            "last_indexed_ledger": last_ledger,
            "event_counts": counts,
        }))
    }
}

fn row_to_delivery(
    (
        id,
        subscription_id,
        event_id,
        status,
        attempts,
        next_retry_at,
        last_error,
        created_at,
    ): WebhookDeliveryRow,
) -> WebhookDelivery {
    WebhookDelivery {
        id,
        subscription_id,
        event_id,
        status,
        attempts,
        next_retry_at,
        last_error,
        created_at,
    }
}

fn row_to_event(
    (id, event_type, ledger_sequence, contract_id, tx_hash, timestamp, data, rpc_order): EventRow,
) -> IndexedEvent {
    IndexedEvent {
        id,
        event_type,
        ledger_sequence,
        contract_id,
        tx_hash,
        timestamp,
        data: serde_json::from_str(&data).unwrap_or(serde_json::Value::Null),
        rpc_order,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::IndexedEvent;

    /// Create an in-memory SQLite database and run migrations.
    async fn setup_db() -> Database {
        let db = Database::new("sqlite::memory:").await;
        db.migrate().await;
        db
    }

    /// Build a minimal `IndexedEvent` with the given id.
    fn make_event(id: &str) -> IndexedEvent {
        IndexedEvent {
            id: id.to_string(),
            event_type: "CAddressFunded".to_string(),
            ledger_sequence: 100,
            contract_id: "CONTRACT_A".to_string(),
            tx_hash: "deadbeef".to_string(),
            timestamp: "2024-01-01T00:00:00Z".to_string(),
            data: serde_json::json!({ "amount": "1000" }),
            rpc_order: None,
        }
    }

    // -----------------------------------------------------------------------
    // Issue 2 — INSERT OR IGNORE deduplication
    // -----------------------------------------------------------------------

    /// Inserting the same event twice must be a no-op: only one row should exist.
    #[tokio::test]
    async fn test_insert_duplicate_event_is_ignored() {
        let db = setup_db().await;
        let event = make_event("evt-001");

        db.insert_event(&event).await.expect("first insert");
        // Second insert of the same id should silently do nothing (INSERT OR IGNORE).
        db.insert_event(&event)
            .await
            .expect("duplicate insert must not error");

        let rows = db.list_events(10, 0).await.expect("list_events");
        assert_eq!(rows.len(), 1, "duplicate insert must leave exactly one row");
        assert_eq!(rows[0].id, "evt-001");
    }

    /// Two events with *different* ids must both persist.
    #[tokio::test]
    async fn test_insert_two_distinct_events_both_persist() {
        let db = setup_db().await;

        db.insert_event(&make_event("evt-001"))
            .await
            .expect("first insert");
        db.insert_event(&make_event("evt-002"))
            .await
            .expect("second insert");

        let rows = db.list_events(10, 0).await.expect("list_events");
        assert_eq!(rows.len(), 2, "two distinct events must both be stored");
    }

    // -----------------------------------------------------------------------
    // Issue 2 — Deterministic ID from parse_contract_event (regression guard)
    // -----------------------------------------------------------------------

    /// `parse_contract_event` must produce the same id when called twice with
    /// the identical raw event payload.  If it generates a random UUID every
    /// time, this test will fail — which is exactly the bug this PR fixes.
    #[test]
    fn test_parse_contract_event_produces_deterministic_id() {
        use crate::poller::parse_contract_event_for_test;

        let raw = serde_json::json!({
            "id": "0000000042-0000000001",
            "topic": ["CAddressFunded", "CASSET", "GSOURCE", "CTARGET"],
            "ledger": 42,
            "txHash": "abcdef1234567890",
            "createdAt": "2024-01-01T00:00:00Z",
            "value": { "amount": "500" }
        });

        let id1 = parse_contract_event_for_test(&raw, "CONTRACT_A")
            .expect("first parse must succeed")
            .id;
        let id2 = parse_contract_event_for_test(&raw, "CONTRACT_A")
            .expect("second parse must succeed")
            .id;

        assert_eq!(
            id1, id2,
            "parse_contract_event must produce the same id for the same input"
        );
    }

    // -----------------------------------------------------------------------
    // Issue #656 - Versioned migrations and foreign keys
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn test_migrate_empty_in_memory_database() {
        let db = Database::new("sqlite::memory:").await;
        db.migrate().await;

        let tables: Vec<(String,)> =
            sqlx::query_as("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
                .fetch_all(&db.pool)
                .await
                .expect("Failed to query sqlite_master");

        let names: Vec<String> = tables.into_iter().map(|(n,)| n).collect();
        assert!(names.contains(&"events".to_string()));
        assert!(names.contains(&"subscriptions".to_string()));
        assert!(names.contains(&"webhook_deliveries".to_string()));
        assert!(names.contains(&"indexer_state".to_string()));
        assert!(names.contains(&"_sqlx_migrations".to_string()));
    }

    #[tokio::test]
    async fn test_foreign_keys_are_enforced() {
        let db = Database::new("sqlite::memory:").await;
        db.migrate().await;

        let fk_enabled: (i64,) = sqlx::query_as("PRAGMA foreign_keys")
            .fetch_one(&db.pool)
            .await
            .expect("Failed to query PRAGMA foreign_keys");
        assert_eq!(fk_enabled.0, 1, "PRAGMA foreign_keys must be enabled");

        let result = sqlx::query(
            "INSERT INTO webhook_deliveries (id, subscription_id, event_id, status, attempts, created_at)
             VALUES ('del-fk-test', 'sub-nonexistent', 'evt-nonexistent', 'pending', 0, '2024-01-01T00:00:00Z')",
        )
        .execute(&db.pool)
        .await;

        assert!(
            result.is_err(),
            "Foreign key constraint violation must return error"
        );
    }

    // -----------------------------------------------------------------------
    // Issue #861 - subscriptions.secret column
    // -----------------------------------------------------------------------

    /// The `secret` column must exist in the schema (added by migration 0002)
    /// and the secret handed out at creation time must survive a round-trip
    /// through `list_subscriptions`.
    #[tokio::test]
    async fn test_subscription_secret_round_trips() {
        let db = setup_db().await;

        let created = db
            .create_subscription(CreateSubscription {
                url: "http://example.com/hook".to_string(),
                event_type: None,
                asset_filter: None,
                source_filter: None,
                target_filter: None,
            })
            .await
            .expect("create subscription");

        assert!(
            !created.secret.is_empty(),
            "a new subscription must be given a signing secret"
        );

        let listed = db.list_subscriptions().await.expect("list subscriptions");
        assert_eq!(listed.len(), 1, "exactly one subscription must be listed");
        assert_eq!(listed[0].id, created.id, "subscription id must round-trip");
        assert_eq!(
            listed[0].secret, created.secret,
            "subscription secret must round-trip through list_subscriptions"
        );
    }

    /// Subscriptions that already existed before migration 0002 must be
    /// backfilled with a random secret instead of keeping the empty default.
    #[tokio::test]
    async fn test_migration_0002_backfills_secret_for_existing_rows() {
        let db = Database::new("sqlite::memory:").await;
        let mut conn = db.pool.acquire().await.expect("acquire connection");

        // Apply the pre-0002 schema and insert a row the way 0001 allowed.
        sqlx::raw_sql(include_str!("../migrations/0001_initial_schema.sql"))
            .execute(&mut *conn)
            .await
            .expect("apply initial schema");
        sqlx::query(
            "INSERT INTO subscriptions (id, url, active, created_at)
             VALUES ('sub-legacy', 'http://example.com/hook', 1, '2024-01-01T00:00:00Z')",
        )
        .execute(&mut *conn)
        .await
        .expect("insert legacy subscription");

        // Apply migration 0002 exactly the way the migrator would.
        sqlx::raw_sql(include_str!("../migrations/0002_subscription_secret.sql"))
            .execute(&mut *conn)
            .await
            .expect("apply subscription secret migration");

        let secret: (String,) =
            sqlx::query_as("SELECT secret FROM subscriptions WHERE id = 'sub-legacy'")
                .fetch_one(&mut *conn)
                .await
                .expect("read backfilled secret");

        assert!(
            !secret.0.is_empty(),
            "a subscription created before migration 0002 must be backfilled with a secret"
        );
    }

    /// A database that already applied migration 0001 must be able to run the
    /// migrator again: 0002 is applied on top of it (no checksum mismatch,
    /// because 0001 is left untouched) and the `secret` column becomes usable.
    #[tokio::test]
    async fn test_migration_0002_upgrades_database_that_already_applied_0001() {
        use sqlx::migrate::Migrate;

        let db = Database::new("sqlite::memory:").await;
        let migrator = sqlx::migrate!("./migrations");

        // Apply 0001 only, the way a database created before this fix looks.
        let mut conn = db.pool.acquire().await.expect("acquire connection");
        Migrate::ensure_migrations_table(&mut *conn)
            .await
            .expect("create migrations table");
        let first = migrator.iter().next().expect("migration 0001");
        assert_eq!(first.version, 1);
        Migrate::apply(&mut *conn, first)
            .await
            .expect("apply migration 0001");

        sqlx::query(
            "INSERT INTO subscriptions (id, url, active, created_at)
             VALUES ('sub-old', 'http://example.com/hook', 1, '2024-01-01T00:00:00Z')",
        )
        .execute(&mut *conn)
        .await
        .expect("insert legacy subscription");

        // The migrator must now apply 0002 without complaining about a
        // changed checksum for the already-applied 0001.
        migrator
            .run_direct(&mut *conn)
            .await
            .expect("apply migration 0002");

        let secret: (String,) =
            sqlx::query_as("SELECT secret FROM subscriptions WHERE id = 'sub-old'")
                .fetch_one(&mut *conn)
                .await
                .expect("read backfilled secret");

        assert!(
            !secret.0.is_empty(),
            "a subscription created before migration 0002 must be backfilled with a secret"
        );
    }

    // -----------------------------------------------------------------------
    // Issue #894 - one delivery row per (subscription, event)
    // -----------------------------------------------------------------------

    /// Replaying the same event for the same subscription must re-arm the
    /// existing delivery row (same delivery_id) instead of inserting a second
    /// one.
    #[tokio::test]
    async fn test_replay_leaves_one_delivery_per_subscription_and_event() {
        let db = setup_db().await;
        let sub = db
            .create_subscription(CreateSubscription {
                url: "http://example.com/hook".to_string(),
                event_type: None,
                asset_filter: None,
                source_filter: None,
                target_filter: None,
            })
            .await
            .expect("create subscription");
        let event = make_event("evt-replay");
        db.insert_event(&event).await.expect("insert event");

        db.queue_webhook_deliveries(&event)
            .await
            .expect("first queue");
        let first: (String,) = sqlx::query_as(
            "SELECT id FROM webhook_deliveries WHERE subscription_id = ?1 AND event_id = ?2",
        )
        .bind(&sub.id)
        .bind(&event.id)
        .fetch_one(&db.pool)
        .await
        .expect("first delivery row");

        // Mark it delivered, then replay the same range.
        sqlx::query("UPDATE webhook_deliveries SET status = 'delivered' WHERE id = ?1")
            .bind(&first.0)
            .execute(&db.pool)
            .await
            .expect("mark delivered");

        db.queue_webhook_deliveries(&event)
            .await
            .expect("replay queue");

        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, status FROM webhook_deliveries WHERE subscription_id = ?1 AND event_id = ?2",
        )
        .bind(&sub.id)
        .bind(&event.id)
        .fetch_all(&db.pool)
        .await
        .expect("list deliveries");

        assert_eq!(
            rows.len(),
            1,
            "replaying the same range must leave one delivery row per (subscription, event)"
        );
        assert_eq!(rows[0].0, first.0, "replay must preserve the delivery_id");
        assert_eq!(rows[0].1, "pending", "replay must re-arm the delivery");
    }

    // -----------------------------------------------------------------------
    // Issue #1150 - stable keyset pagination over (ledger_sequence, rpc_order, id)
    // -----------------------------------------------------------------------

    fn make_event_with_order(id: &str, ledger: i64, rpc_order: Option<&str>) -> IndexedEvent {
        IndexedEvent {
            id: id.to_string(),
            event_type: "CAddressFunded".to_string(),
            ledger_sequence: ledger,
            contract_id: "CONTRACT_A".to_string(),
            tx_hash: "deadbeef".to_string(),
            timestamp: "2024-01-01T00:00:00Z".to_string(),
            data: serde_json::json!({}),
            rpc_order: rpc_order.map(str::to_string),
        }
    }

    /// Two events sharing the same `ledger_sequence` must still page in a
    /// deterministic order (by `rpc_order`, not an unspecified SQLite tie),
    /// and paging via `after` must not skip or repeat either of them.
    #[tokio::test]
    async fn test_list_events_page_orders_ties_by_rpc_order() {
        let db = setup_db().await;
        db.insert_event(&make_event_with_order(
            "evt-a",
            100,
            Some("0000000100-0000000001"),
        ))
        .await
        .expect("insert a");
        db.insert_event(&make_event_with_order(
            "evt-b",
            100,
            Some("0000000100-0000000002"),
        ))
        .await
        .expect("insert b");

        let page1 = db.list_events_page(1, None).await.expect("page 1");
        assert_eq!(page1.len(), 1);
        assert_eq!(page1[0].id, "evt-b", "higher rpc_order must sort first (newest-first)");

        let cursor = Database::event_cursor(&page1[0]);
        let page2 = db
            .list_events_page(1, Some(&cursor))
            .await
            .expect("page 2");
        assert_eq!(page2.len(), 1);
        assert_eq!(page2[0].id, "evt-a", "the next page must return the other tied event, not repeat or skip it");

        let page3 = db
            .list_events_page(1, Some(&Database::event_cursor(&page2[0])))
            .await
            .expect("page 3");
        assert!(page3.is_empty(), "no events remain after both tied rows are paged through");
    }

    /// Inserting a new, newer event between two `after`-paginated calls must
    /// not shift already-returned rows into the next page (the OFFSET race
    /// this pagination style is meant to avoid).
    #[tokio::test]
    async fn test_list_events_page_stable_under_concurrent_insert() {
        let db = setup_db().await;
        db.insert_event(&make_event_with_order("evt-1", 100, Some("0000000100-0000000001")))
            .await
            .expect("insert 1");
        db.insert_event(&make_event_with_order("evt-2", 101, Some("0000000101-0000000001")))
            .await
            .expect("insert 2");

        let page1 = db.list_events_page(1, None).await.expect("page 1");
        assert_eq!(page1[0].id, "evt-2");
        let cursor = Database::event_cursor(&page1[0]);

        // A newer event arrives between page 1 and page 2 being fetched.
        db.insert_event(&make_event_with_order("evt-3", 102, Some("0000000102-0000000001")))
            .await
            .expect("insert 3 (concurrent)");

        let page2 = db
            .list_events_page(10, Some(&cursor))
            .await
            .expect("page 2");
        assert_eq!(
            page2.len(),
            1,
            "the concurrently-inserted newer event must not appear in or shift this page"
        );
        assert_eq!(page2[0].id, "evt-1");
    }

    /// `list_events_by_type_page` must apply the same stable cursor within a
    /// single event type.
    #[tokio::test]
    async fn test_list_events_by_type_page_filters_and_pages() {
        let db = setup_db().await;
        db.insert_event(&make_event_with_order("evt-a", 100, Some("0000000100-0000000001")))
            .await
            .expect("insert a");
        let mut other = make_event_with_order("evt-b", 101, Some("0000000101-0000000001"));
        other.event_type = "FeesWithdrawn".to_string();
        db.insert_event(&other).await.expect("insert b");

        let page1 = db
            .list_events_by_type_page("CAddressFunded", 10, None)
            .await
            .expect("page 1");
        assert_eq!(page1.len(), 1);
        assert_eq!(page1[0].id, "evt-a");
    }
}
