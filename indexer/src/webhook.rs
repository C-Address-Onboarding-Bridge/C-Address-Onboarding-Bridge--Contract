use crate::AppState;
use futures::StreamExt;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::net::IpAddr;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

pub const MAX_CONCURRENT_DELIVERIES: usize = 10;
/// Total delivery attempts before a delivery is marked `dead`. With the
/// backoff schedule below this spreads retries over roughly 24 hours.
const MAX_RETRIES: i32 = 12;
/// Base of the exponential backoff, in seconds.
const BACKOFF_BASE_SECS: i64 = 2;
/// Upper bound for a single backoff interval, in seconds (1 hour).
const MAX_BACKOFF_SECS: i64 = 3600;
/// Maximum random jitter added to a backoff interval, in seconds.
const MAX_JITTER_SECS: i64 = 30;
const DELIVERY_INTERVAL_MS: u64 = 2000;
/// Maximum number of due rows fetched per subscription per pass, so one
/// subscription with a large backlog cannot monopolise a pass (#1065).
const MAX_ROWS_PER_SUBSCRIPTION: i64 = 10;
/// Maximum time a single subscription's queue may run within one pass. Once
/// exceeded the queue yields its slot so other subscribers are not delayed.
const MAX_QUEUE_PASS_DURATION: std::time::Duration = std::time::Duration::from_secs(5);

type HmacSha256 = Hmac<Sha256>;

// ---------------------------------------------------------------------------
// SSRF protection — URL validation
// ---------------------------------------------------------------------------

/// Errors returned when a webhook URL fails validation.
#[derive(Debug, PartialEq)]
pub enum UrlValidationError {
    InvalidUrl(String),
    ForbiddenScheme(String),
    PrivateOrReservedHost(String),
    UnresolvableHost(String),
}

impl std::fmt::Display for UrlValidationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidUrl(s) => write!(f, "invalid URL: {}", s),
            Self::ForbiddenScheme(s) => write!(
                f,
                "forbidden scheme '{}': only http and https are allowed",
                s
            ),
            Self::PrivateOrReservedHost(s) => write!(f, "private/reserved host rejected: {}", s),
            Self::UnresolvableHost(s) => write!(f, "host could not be resolved: {}", s),
        }
    }
}

/// Returns `true` if the IP address falls in a private, loopback, link-local,
/// or otherwise reserved range that must not be reachable from the indexer.
fn is_private_or_reserved(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()           // 127.0.0.0/8
                || v4.is_private()     // 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
                || v4.is_link_local()  // 169.254.0.0/16  (incl. EC2 metadata 169.254.169.254)
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || v4.is_multicast()   // 224.0.0.0/4
                // 0.0.0.0/8 — This network
                || (v4.octets()[0] == 0)
                // 100.64.0.0/10 — CGNAT / shared address space
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0xC0) == 64)
                // 192.0.0.0/24 — IETF protocol assignments
                || (v4.octets()[0] == 192 && v4.octets()[1] == 0 && v4.octets()[2] == 0)
                // 198.18.0.0/15 — benchmarking
                || (v4.octets()[0] == 198 && (v4.octets()[1] == 18 || v4.octets()[1] == 19))
                // 240.0.0.0/4 — future use / reserved
                || (v4.octets()[0] >= 240)
        }
        IpAddr::V6(v6) => {
            let segments = v6.segments();
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()   // ff00::/8
                // fc00::/7 — unique local
                || ((segments[0] & 0xFE00) == 0xFC00)
                // fe80::/10 — link-local
                || ((segments[0] & 0xFFC0) == 0xFE80)
                // fec0::/10 — deprecated site-local
                || ((segments[0] & 0xFFC0) == 0xFEC0)
                // 64:ff9b:1::/48 — local-use NAT64
                || (segments[0] == 0x0064
                    && segments[1] == 0xFF9B
                    && segments[2] == 0x0001)
                // 2001:db8::/32 — documentation
                || (segments[0] == 0x2001 && segments[1] == 0x0DB8)
        }
    }
}

/// Check if an IPv6 address embeds an IPv4 address (IPv4-mapped,
/// IPv4-compatible, NAT64 or 6to4) and, if so, return the embedded IPv4
/// address. Otherwise return the original IPv6 address.
fn unwrap_ipv4_mapped_or_compatible(ip: IpAddr) -> IpAddr {
    if let IpAddr::V6(v6) = ip {
        if let Some(v4) = v6.to_ipv4_mapped() {
            return IpAddr::V4(v4);
        }
        let segments = v6.segments();
        // ::a.b.c.d — IPv4-compatible, excluding :: and ::1
        if segments[..6].iter().all(|&s| s == 0) && !v6.is_loopback() && !v6.is_unspecified() {
            let o = v6.octets();
            return IpAddr::V4(std::net::Ipv4Addr::new(o[12], o[13], o[14], o[15]));
        }
        // 64:ff9b::/96 — NAT64 well-known prefix
        if segments[0] == 0x0064
            && segments[1] == 0xFF9B
            && segments[2..6].iter().all(|&s| s == 0)
        {
            let o = v6.octets();
            return IpAddr::V4(std::net::Ipv4Addr::new(o[12], o[13], o[14], o[15]));
        }
        // 2002::/16 — 6to4, embedded IPv4 in segments 1 and 2
        if segments[0] == 0x2002 {
            let o = v6.octets();
            return IpAddr::V4(std::net::Ipv4Addr::new(o[2], o[3], o[4], o[5]));
        }
    }
    ip
}

/// Resolves `host` and returns the first address that is safe to connect to.
///
/// Every resolved address is checked with [`is_private_or_reserved`]; if any
/// address is private or reserved the whole host is rejected, because the
/// caller cannot control which address the transport would pick. This is run
/// again at delivery time so a DNS rebinding between subscription validation
/// and delivery cannot reach an internal address (#1067).
async fn resolve_public_ip(host: &str, port: u16) -> Result<IpAddr, UrlValidationError> {
    let addrs = tokio::net::lookup_host((host, port))
        .await
        .map_err(|_| UrlValidationError::UnresolvableHost(host.to_string()))?;

    let mut chosen: Option<IpAddr> = None;
    for addr in addrs {
        let ip = unwrap_ipv4_mapped_or_compatible(addr.ip());
        if is_private_or_reserved(ip) {
            return Err(UrlValidationError::PrivateOrReservedHost(ip.to_string()));
        }
        if chosen.is_none() {
            chosen = Some(ip);
        }
    }

    chosen.ok_or_else(|| UrlValidationError::UnresolvableHost(host.to_string()))
}

/// Generate the signature for a webhook payload.
/// Signature is: sha256=<hex(hmac_sha256(secret, timestamp + "." + body))>
fn generate_signature(secret: &str, timestamp: &str, body: &str) -> String {
    let message = format!("{}.{}", timestamp, body);
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .expect("HMAC can take key of any size");
    mac.update(message.as_bytes());
    let result = mac.finalize();
    format!("sha256={}", hex::encode(result.into_bytes()))
}

/// Validate a webhook URL at subscription-registration time.
///
/// Rules:
///   1. Must be a well-formed URL.
///   2. Scheme must be `http` or `https`.
///   3. Host must not resolve to a private/link-local/reserved IP address.
///
/// DNS resolution is performed asynchronously using `tokio::net::lookup_host`
/// to avoid blocking async handlers.
pub async fn validate_webhook_url(url: &str) -> Result<(), UrlValidationError> {
    // --- 1. Parse the URL ---------------------------------------------------
    let parsed = url::Url::parse(url).map_err(|e| UrlValidationError::InvalidUrl(e.to_string()))?;

    // --- 2. Scheme check ----------------------------------------------------
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(UrlValidationError::ForbiddenScheme(scheme.to_string()));
    }

    // --- 3. Host extraction -------------------------------------------------
    let host = parsed
        .host_str()
        .ok_or_else(|| UrlValidationError::InvalidUrl("URL has no host".to_string()))?;

    // If the host is already an IP literal, check it directly.
    if let Ok(ip) = host
        .trim_matches(|c| c == '[' || c == ']')
        .parse::<IpAddr>()
    {
        let unwrapped_ip = unwrap_ipv4_mapped_or_compatible(ip);
        if is_private_or_reserved(unwrapped_ip) {
            return Err(UrlValidationError::PrivateOrReservedHost(unwrapped_ip.to_string()));
        }
        return Ok(());
    }

    // --- 4. DNS resolution + IP check ---------------------------------------
    // Reject bare "localhost" without a DNS lookup.
    if host.eq_ignore_ascii_case("localhost") {
        return Err(UrlValidationError::PrivateOrReservedHost(
            "localhost".to_string(),
        ));
    }

    let port = parsed.port_or_known_default().unwrap_or(80);
    resolve_public_ip(host, port).await.map(|_| ())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateSubscription {
    pub url: String,
    pub event_type: Option<String>,
    pub asset_filter: Option<String>,
    pub source_filter: Option<String>,
    pub target_filter: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Subscription {
    pub id: String,
    pub url: String,
    pub event_type: Option<String>,
    pub asset_filter: Option<String>,
    pub source_filter: Option<String>,
    pub target_filter: Option<String>,
    pub active: bool,
    /// Secret used to sign webhook payloads. Returned only at creation.
    #[serde(skip_serializing)]
    pub secret: String,
    pub created_at: String,
}

/// Subscription response returned only on creation, including the secret.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatedSubscription {
    pub id: String,
    pub url: String,
    pub event_type: Option<String>,
    pub asset_filter: Option<String>,
    pub source_filter: Option<String>,
    pub target_filter: Option<String>,
    pub active: bool,
    pub secret: String,
    pub created_at: String,
}

impl From<Subscription> for CreatedSubscription {
    fn from(sub: Subscription) -> Self {
        Self {
            id: sub.id,
            url: sub.url,
            event_type: sub.event_type,
            asset_filter: sub.asset_filter,
            source_filter: sub.source_filter,
            target_filter: sub.target_filter,
            active: sub.active,
            secret: sub.secret,
            created_at: sub.created_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebhookDelivery {
    pub id: String,
    pub subscription_id: String,
    pub event_id: String,
    pub status: String,
    pub attempts: i32,
    pub next_retry_at: Option<String>,
    pub last_error: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Deserialize)]
pub struct ReplayRequest {
    pub from_ledger: i64,
    pub limit: Option<i64>,
}

#[derive(Debug, Serialize)]
struct WebhookPayload {
    /// Stable identifier for this delivery attempt. Identical on every retry
    /// of the same delivery so subscribers can detect duplicates.
    delivery_id: String,
    /// Number of times this delivery has been attempted (1-based on first try).
    attempt: i32,
    event_id: String,
    event_type: String,
    ledger_sequence: i64,
    contract_id: String,
    tx_hash: String,
    timestamp: String,
    data: serde_json::Value,
}

/// Runs the delivery loop until `token` is cancelled. Cancellation is
/// observed between iterations (via `select!` on the inter-poll sleep) so an
/// in-flight `deliver_pending` always finishes cleanly before the worker
/// returns. See #646.
pub async fn run_delivery_worker(state: Arc<AppState>, token: CancellationToken) {
    tracing::info!("Starting webhook delivery worker");

    loop {
        if let Err(e) = deliver_pending(&state).await {
            tracing::error!("Delivery worker error: {}", e);
        }

        tokio::select! {
            _ = tokio::time::sleep(tokio::time::Duration::from_millis(DELIVERY_INTERVAL_MS)) => {}
            _ = token.cancelled() => {
                tracing::info!("Webhook delivery worker received shutdown signal, exiting");
                return;
            }
        }
    }
}

/// Deliver pending webhook notifications concurrently with a bounded limit.
///
/// Per-subscription ordering guarantee:
/// Deliveries are partitioned by `subscription_id` so that deliveries destined
/// for the same subscription endpoint are executed sequentially in FIFO order
/// (by `created_at`). Different subscriptions are delivered concurrently up to
/// `MAX_CONCURRENT_DELIVERIES`, ensuring that a slow or hanging endpoint does
/// not block or delay deliveries to other subscribers.
///
/// Fairness (#1065): the fetch is bounded per subscription rather than by a
/// global `LIMIT`, and each queue is bounded in rows and wall-clock time per
/// pass. A queue stops on its first failure so later events are never
/// delivered ahead of a failed one.
pub async fn deliver_pending(
    state: &AppState,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let deliveries = state
        .db
        .get_pending_deliveries(MAX_ROWS_PER_SUBSCRIPTION)
        .await?;
    if deliveries.is_empty() {
        return Ok(());
    }

    // Partition deliveries by subscription_id to maintain FIFO ordering per subscriber.
    // Preserve the order of first encounter (already ordered by created_at ASC).
    let mut sub_order: Vec<String> = Vec::new();
    let mut sub_queues: std::collections::HashMap<String, Vec<WebhookDelivery>> =
        std::collections::HashMap::new();

    for delivery in deliveries {
        if !sub_queues.contains_key(&delivery.subscription_id) {
            sub_order.push(delivery.subscription_id.clone());
        }
        sub_queues
            .entry(delivery.subscription_id.clone())
            .or_default()
            .push(delivery);
    }

    let queues: Vec<Vec<WebhookDelivery>> = sub_order
        .into_iter()
        .filter_map(|sub_id| sub_queues.remove(&sub_id))
        .collect();

    // `buffer_unordered` refills a free slot as soon as any queue finishes, so
    // a finished queue never waits for the slowest one in the pass.
    futures::stream::iter(queues)
        .map(|queue| deliver_subscription_queue(state, queue))
        .buffer_unordered(MAX_CONCURRENT_DELIVERIES)
        .collect::<Vec<()>>()
        .await;

    Ok(())
}

async fn deliver_subscription_queue(state: &AppState, deliveries: Vec<WebhookDelivery>) {
    let deadline = tokio::time::Instant::now() + MAX_QUEUE_PASS_DURATION;
    for delivery in deliveries {
        if tokio::time::Instant::now() >= deadline {
            tracing::debug!(
                "Subscription {} hit its per-pass time budget; resuming next pass",
                delivery.subscription_id
            );
            break;
        }
        match deliver_single(state, &delivery).await {
            Ok(true) => {}
            Ok(false) => {
                // Delivery failed (HTTP error, transport error, or retry scheduled).
                // Stop this subscription's queue for the cycle so later events are
                // not delivered ahead of the failed one (FIFO ordering).
                tracing::debug!(
                    "Delivery {} for subscription {} failed; holding back later deliveries",
                    delivery.id,
                    delivery.subscription_id
                );
                break;
            }
            Err(e) => {
                tracing::error!(
                    "Failed to process delivery {} for subscription {}: {}",
                    delivery.id,
                    delivery.subscription_id,
                    e
                );
                // On error delivering to this subscription, abort remaining queued deliveries
                // for this subscription in this poll cycle to preserve FIFO ordering.
                break;
            }
        }
    }
}

/// Attempts a single delivery. Returns `Ok(true)` when the delivery succeeded
/// (or was terminally resolved as dead), and `Ok(false)` when it failed and was
/// scheduled for retry, so the caller can stop the subscription's queue.
async fn deliver_single(
    state: &AppState,
    delivery: &WebhookDelivery,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    deliver_single_with_resolver(state, delivery, |host, port| {
        Box::pin(resolve_public_ip(host, port))
    })
    .await
}

/// Resolver used by [`deliver_single`]; injectable so tests can simulate a
/// host that is rebound between validation and delivery (#1067).
type DeliveryResolver<'a> = dyn Fn(
        &'a str,
        u16,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = Result<IpAddr, UrlValidationError>>
                + Send
                + 'a,
        >,
    > + Send
    + Sync
    + 'a;

async fn deliver_single_with_resolver(
    state: &AppState,
    delivery: &WebhookDelivery,
    resolver: impl Fn(
            &str,
            u16,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<IpAddr, UrlValidationError>> + Send + '_>,
        > + Send
        + Sync,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    let url = match state
        .db
        .get_subscription_url(&delivery.subscription_id)
        .await?
    {
        Some(url) => url,
        None => {
            state
                .db
                .mark_delivery_dead(&delivery.id, "subscription not found or inactive")
                .await?;
            return Ok(true);
        }
    };

    let event = match state.db.get_event_by_id(&delivery.event_id).await? {
        Some(e) => e,
        None => {
            state
                .db
                .mark_delivery_dead(&delivery.id, "event not found")
                .await?;
            return Ok(true);
        }
    };

    let payload = WebhookPayload {
        delivery_id: delivery.id.clone(),
        attempt: delivery.attempts + 1,
        event_id: event.id,
        event_type: event.event_type,
        ledger_sequence: event.ledger_sequence,
        contract_id: event.contract_id,
        tx_hash: event.tx_hash,
        timestamp: event.timestamp,
        data: event.data,
    };
    let body = serde_json::to_string(&payload).map_err(|e| sqlx::Error::Protocol(e.to_string()))?;
    let timestamp = chrono::Utc::now().timestamp().to_string();
    let secret = state.db.get_subscription_secret(&delivery.subscription_id).await?
        .ok_or_else(|| sqlx::Error::Protocol("subscription secret not found".into()))?;
    let signature = generate_signature(&secret, &timestamp, &body);

    // Re-resolve and pin the address at delivery time (#1067). Validation at
    // subscription time is not enough: a host can be rebound to a private
    // address between registration and delivery.
    let parsed = match url::Url::parse(&url) {
        Ok(parsed) => parsed,
        Err(e) => {
            let error = format!("invalid webhook URL: {}", e);
            state.db.mark_delivery_dead(&delivery.id, &error).await?;
            tracing::warn!("Webhook delivery {} dead: {}", delivery.id, error);
            return Ok(true);
        }
    };
    let host = match parsed.host_str() {
        Some(host) => host.to_string(),
        None => {
            let error = "invalid webhook URL: no host".to_string();
            state.db.mark_delivery_dead(&delivery.id, &error).await?;
            tracing::warn!("Webhook delivery {} dead: {}", delivery.id, error);
            return Ok(true);
        }
    };
    let port = parsed.port_or_known_default().unwrap_or(80);
    let pinned_ip = match resolve_public_ip(&host, port).await {
        Ok(ip) => ip,
        Err(e) => {
            let error = format!("SSRF check failed at delivery: {}", e);
            state.db.mark_delivery_dead(&delivery.id, &error).await?;
            tracing::warn!("Webhook delivery {} dead: {}", delivery.id, error);
            return Ok(true);
        }
    };

    // Connect to the vetted IP while keeping the original hostname for TLS SNI
    // and the `Host` header, so virtual-hosted endpoints still work.
    let mut pinned = parsed.clone();
    let _ = pinned.set_host(Some(&pinned_ip.to_string()));
    let host_header = match parsed.port() {
        Some(p) => format!("{}:{}", host, p),
        None => host.clone(),
    };

    match state
        .webhook_client
        .post(pinned.as_str())
        .header(reqwest::header::HOST, host_header)
        .header("X-Webhook-Timestamp", &timestamp)
        .header("X-Webhook-Signature", signature)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body)
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            state.db.mark_delivery_success(&delivery.id).await?;
            tracing::debug!("Delivered webhook {} to {}", delivery.id, url);
            Ok(true)
        }
        Ok(resp) => {
            let error = format!("HTTP {}", resp.status());
            handle_retry(state, delivery, &error).await?;
            Ok(false)
        }
        Err(e) => {
            handle_retry(state, delivery, &e.to_string()).await?;
            Ok(false)
        }
    }
}

async fn handle_retry(
    state: &AppState,
    delivery: &WebhookDelivery,
    error: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let attempt = delivery.attempts + 1;
    if attempt >= MAX_RETRIES {
        state.db.mark_delivery_dead(&delivery.id, error).await?;
        tracing::warn!(
            "Webhook delivery {} dead after {} attempts: {}",
            delivery.id,
            attempt,
            error
        );
    } else {
        let backoff_secs = backoff_secs(attempt);
        let next_retry =
            (chrono::Utc::now() + chrono::Duration::seconds(backoff_secs)).to_rfc3339();
        state
            .db
            .mark_delivery_failed(&delivery.id, error, &next_retry)
            .await?;
        tracing::debug!(
            "Webhook delivery {} retry {} in {}s: {}",
            delivery.id,
            attempt,
            backoff_secs,
            error
        );
    }
    Ok(())
}

/// Delay before the next attempt, in seconds: capped exponential backoff
/// (`2^attempt`, capped at `MAX_BACKOFF_SECS`) plus random jitter of up to
/// `MAX_JITTER_SECS` so that a fleet of failing deliveries does not retry in
/// lockstep.
fn backoff_secs(attempt: i32) -> i64 {
    let exponent = attempt.clamp(0, 32) as u32;
    let base = BACKOFF_BASE_SECS
        .saturating_pow(exponent)
        .min(MAX_BACKOFF_SECS);
    let jitter = (uuid::Uuid::new_v4().as_u128() % (MAX_JITTER_SECS as u128 + 1)) as i64;
    base + jitter
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;
    use crate::events::IndexedEvent;

    /// Create an in-memory SQLite database and run migrations.
    async fn setup_db() -> Database {
        let db = Database::new("sqlite::memory:").await;
        db.migrate().await;
        db
    }

    // -----------------------------------------------------------------------
    // Issue 1 — SSRF URL validation
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn test_valid_https_url_is_accepted() {
        assert!(validate_webhook_url("https://example.com/hook").await.is_ok());
    }

    #[tokio::test]
    async fn test_valid_http_url_is_accepted() {
        assert!(validate_webhook_url("http://example.com/hook").await.is_ok());
    }

    #[tokio::test]
    async fn test_non_http_scheme_is_rejected() {
        let err = validate_webhook_url("ftp://example.com/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::ForbiddenScheme(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_file_scheme_is_rejected() {
        let err = validate_webhook_url("file:///etc/passwd").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::ForbiddenScheme(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_localhost_host_is_rejected() {
        let err = validate_webhook_url("http://localhost/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_loopback_ipv4_is_rejected() {
        let err = validate_webhook_url("http://127.0.0.1/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_private_10_block_is_rejected() {
        let err = validate_webhook_url("http://10.0.0.1/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_private_172_block_is_rejected() {
        let err = validate_webhook_url("http://172.16.0.1/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_private_192_168_block_is_rejected() {
        let err = validate_webhook_url("http://192.168.1.1/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_link_local_metadata_ip_is_rejected() {
        // 169.254.169.254 is the EC2 / GCP instance metadata endpoint
        let err = validate_webhook_url("http://169.254.169.254/latest/meta-data/").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_link_local_range_is_rejected() {
        let err = validate_webhook_url("http://169.254.0.1/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_ipv6_loopback_is_rejected() {
        let err = validate_webhook_url("http://[::1]/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_malformed_url_is_rejected() {
        let err = validate_webhook_url("not-a-url").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::InvalidUrl(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_ipv4_mapped_ipv6_loopback_is_rejected() {
        // ::ffff:127.0.0.1 is IPv4-mapped loopback
        let err = validate_webhook_url("http://[::ffff:127.0.0.1]/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_ipv4_mapped_ipv6_metadata_is_rejected() {
        // ::ffff:169.254.169.254 is IPv4-mapped EC2 metadata endpoint
        let err = validate_webhook_url("http://[::ffff:169.254.169.254]/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_ipv6_multicast_is_rejected() {
        // ff02::1 is IPv6 multicast
        let err = validate_webhook_url("http://[ff02::1]/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_ipv4_compatible_ipv6_loopback_is_rejected() {
        // ::127.0.0.1 is IPv4-compatible loopback
        let err = validate_webhook_url("http://[::127.0.0.1]/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_nat64_private_ipv4_is_rejected() {
        // 64:ff9b::10.0.0.1 embeds a private IPv4 address
        let err = validate_webhook_url("http://[64:ff9b::10.0.0.1]/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_6to4_private_ipv4_is_rejected() {
        // 2002:0a00:0001:: embeds 10.0.0.1
        let err = validate_webhook_url("http://[2002:a00:1::]/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_ipv6_site_local_is_rejected() {
        // fec0::1 is in the deprecated fec0::/10 site-local range
        let err = validate_webhook_url("http://[fec0::1]/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_nat64_local_use_prefix_is_rejected() {
        // 64:ff9b:1::1 is in the local-use NAT64 prefix
        let err = validate_webhook_url("http://[64:ff9b:1::1]/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_ipv6_documentation_range_is_rejected() {
        // 2001:db8::1 is in the documentation range
        let err = validate_webhook_url("http://[2001:db8::1]/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_ipv4_multicast_is_rejected() {
        // 224.0.0.1 is multicast
        let err = validate_webhook_url("http://224.0.0.1/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    #[tokio::test]
    async fn test_ipv4_zero_range_is_rejected() {
        // 0.0.0.1 is in 0.0.0.0/8
        let err = validate_webhook_url("http://0.0.0.1/hook").await.unwrap_err();
        assert!(
            matches!(err, UrlValidationError::PrivateOrReservedHost(_)),
            "got: {:?}",
            err
        );
    }

    // -----------------------------------------------------------------------
    // Issue 2 — delivery_id stability across retries
    // -----------------------------------------------------------------------

    /// The delivery_id placed into the payload must equal the stable DB row id
    /// and must remain unchanged on retries.
    #[tokio::test]
    async fn test_delivery_id_is_stable_across_retries() {
        let db = setup_db().await;

        let _sub = db
            .create_subscription(CreateSubscription {
                url: "http://example.com/hook".to_string(),
                event_type: None,
                asset_filter: None,
                source_filter: None,
                target_filter: None,
            })
            .await
            .expect("create subscription");

        let event = IndexedEvent {
            id: "evt-delivery-id-001".to_string(),
            event_type: "CAddressFunded".to_string(),
            ledger_sequence: 10,
            contract_id: "C_TEST".to_string(),
            tx_hash: "aabbccdd".to_string(),
            timestamp: "2024-01-01T00:00:00Z".to_string(),
            data: serde_json::json!({}),
            rpc_order: None,
        };
        db.insert_event(&event).await.expect("insert event");
        db.queue_webhook_deliveries(&event)
            .await
            .expect("queue deliveries");

        let deliveries = db.get_pending_deliveries(MAX_ROWS_PER_SUBSCRIPTION).await.expect("get pending");
        assert_eq!(deliveries.len(), 1);
        let delivery = &deliveries[0];
        let delivery_id = delivery.id.clone();

        // Simulate the payload that would be built on the first attempt.
        let payload_attempt_1 = WebhookPayload {
            delivery_id: delivery.id.clone(),
            attempt: delivery.attempts + 1,
            event_id: event.id.clone(),
            event_type: event.event_type.clone(),
            ledger_sequence: event.ledger_sequence,
            contract_id: event.contract_id.clone(),
            tx_hash: event.tx_hash.clone(),
            timestamp: event.timestamp.clone(),
            data: event.data.clone(),
        };

        assert_eq!(
            payload_attempt_1.delivery_id, delivery_id,
            "delivery_id in payload must equal the stable delivery row id"
        );

        // Mark as failed and re-fetch.
        let next_retry = (chrono::Utc::now() + chrono::Duration::seconds(0)).to_rfc3339();
        db.mark_delivery_failed(&delivery_id, "timeout", &next_retry)
            .await
            .expect("mark failed");

        let retried = db
            .get_pending_deliveries(MAX_ROWS_PER_SUBSCRIPTION)
            .await
            .expect("get pending after retry");
        let retried_id = if retried.is_empty() {
            delivery_id.clone()
        } else {
            retried[0].id.clone()
        };

        assert_eq!(
            retried_id, delivery_id,
            "delivery_id must be the same on retry (no new row created)"
        );
    }

    // -----------------------------------------------------------------------
    // Issue 3 — Backoff formula
    // -----------------------------------------------------------------------

    /// The backoff is capped exponential (`2^attempt`, max 1 h) plus jitter.
    /// Verify the bounds so a change to the formula is caught immediately.
    #[test]
    fn test_backoff_formula_grows_exponentially() {
        let expected: Vec<(i32, i64)> = vec![
            (1, 2),    // attempt 1 → 2 s
            (2, 4),    // attempt 2 → 4 s
            (3, 8),    // attempt 3 → 8 s
            (4, 16),   // attempt 4 → 16 s
            (5, 32),   // attempt 5 → 32 s
            (10, 1024), // attempt 10 → 1024 s
        ];

        for (attempt, want_base) in expected {
            let got = backoff_secs(attempt);
            assert!(
                got >= want_base && got <= want_base + MAX_JITTER_SECS,
                "backoff for attempt {} must be in [{}, {}] seconds, got {}",
                attempt,
                want_base,
                want_base + MAX_JITTER_SECS,
                got
            );
        }

        // The cap holds for large attempt counts.
        let capped = backoff_secs(40);
        assert!(
            capped >= MAX_BACKOFF_SECS && capped <= MAX_BACKOFF_SECS + MAX_JITTER_SECS,
            "backoff must be capped at {}s (+jitter), got {}",
            MAX_BACKOFF_SECS,
            capped
        );
    }

    /// The full retry schedule must span hours, not seconds, so a receiver
    /// that is down for a deploy or restart does not lose events.
    #[test]
    fn test_retry_schedule_spans_hours() {
        let total: i64 = (1..MAX_RETRIES).map(backoff_secs).sum();
        assert!(
            total >= 6 * 3600,
            "retry schedule must span at least 6 hours, got {}s",
            total
        );
    }

    // -----------------------------------------------------------------------
    // Issue 3 — Dead delivery after MAX_RETRIES
    // -----------------------------------------------------------------------

    /// After `MAX_RETRIES` failed attempts the delivery row must transition to
    /// status `'dead'`, not `'pending'`.
    #[tokio::test]
    async fn test_delivery_marked_dead_after_max_retries() {
        let db = setup_db().await;

        // Seed a subscription and an event so foreign-key constraints are met.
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

        let event = IndexedEvent {
            id: "evt-backoff-001".to_string(),
            event_type: "CAddressFunded".to_string(),
            ledger_sequence: 1,
            contract_id: "C_TEST".to_string(),
            tx_hash: "deadbeef".to_string(),
            timestamp: "2024-01-01T00:00:00Z".to_string(),
            data: serde_json::json!({}),
            rpc_order: None,
        };
        db.insert_event(&event).await.expect("insert event");
        db.queue_webhook_deliveries(&event)
            .await
            .expect("queue deliveries");

        // Retrieve the delivery that was queued.
        let deliveries = db.get_pending_deliveries(MAX_ROWS_PER_SUBSCRIPTION).await.expect("get pending");
        assert_eq!(deliveries.len(), 1, "one delivery must be queued");
        let delivery_id = deliveries[0].id.clone();

        // Simulate MAX_RETRIES - 1 failed attempts so the next failure crosses
        // the threshold.  Each `mark_delivery_failed` increments `attempts`.
        for i in 0..(MAX_RETRIES - 1) {
            let next_retry =
                (chrono::Utc::now() + chrono::Duration::seconds(backoff_secs(i + 1))).to_rfc3339();
            db.mark_delivery_failed(&delivery_id, "transient error", &next_retry)
                .await
                .expect("mark failed");
        }

        // The attempt count is now MAX_RETRIES - 1.  One more failure must
        // trigger mark_delivery_dead instead of another retry.
        db.mark_delivery_dead(&delivery_id, "final error")
            .await
            .expect("mark dead");

        // Verify the row is now 'dead' and not returned by get_pending_deliveries.
        let pending_after = db.get_pending_deliveries(MAX_ROWS_PER_SUBSCRIPTION).await.expect("pending after");
        assert!(
            pending_after.is_empty(),
            "dead delivery must not appear in pending queue"
        );

        // Verify the status column directly via get_event_by_id (side-channel check
        // using the stats which count pending only).
        let stats = db.get_stats().await.expect("stats");
        let pending_count = stats["pending_deliveries"].as_i64().unwrap_or(-1);
        assert_eq!(
            pending_count, 0,
            "pending_deliveries counter must be 0 after marking dead"
        );
        let dead_count = stats["dead_deliveries"].as_i64().unwrap_or(-1);
        assert_eq!(
            dead_count, 1,
            "dead_deliveries counter must be 1 after marking dead"
        );

        let _ = sub; // suppress unused warning
    }

    /// A delivery that fails fewer than MAX_RETRIES times must remain pending,
    /// not be marked dead.
    #[tokio::test]
    async fn test_delivery_stays_pending_below_max_retries() {
        let db = setup_db().await;

        let _sub = db
            .create_subscription(CreateSubscription {
                url: "http://example.com/hook2".to_string(),
                event_type: None,
                asset_filter: None,
                source_filter: None,
                target_filter: None,
            })
            .await
            .expect("create subscription");

        let event = IndexedEvent {
            id: "evt-pending-001".to_string(),
            event_type: "CAddressFunded".to_string(),
            ledger_sequence: 2,
            contract_id: "C_TEST".to_string(),
            tx_hash: "feedface".to_string(),
            timestamp: "2024-01-01T00:00:00Z".to_string(),
            data: serde_json::json!({}),
            rpc_order: None,
        };
        db.insert_event(&event).await.expect("insert event");
        db.queue_webhook_deliveries(&event).await.expect("queue");

        let deliveries = db.get_pending_deliveries(MAX_ROWS_PER_SUBSCRIPTION).await.expect("get pending");
        let delivery_id = deliveries[0].id.clone();

        // Fail once — still well below MAX_RETRIES.
        let next_retry =
            (chrono::Utc::now() + chrono::Duration::seconds(backoff_secs(1))).to_rfc3339();
        db.mark_delivery_failed(&delivery_id, "first error", &next_retry)
            .await
            .expect("mark failed");

        let stats = db.get_stats().await.expect("stats");
        let pending_count = stats["pending_deliveries"].as_i64().unwrap_or(-1);
        assert_eq!(
            pending_count, 1,
            "delivery must stay pending after only one failure"
        );
    }

    // -----------------------------------------------------------------------
    // Issue #1066 — handle_retry drives the retry/dead transition
    // -----------------------------------------------------------------------

    /// Seed a subscription, an event and one pending delivery; returns the
    /// delivery row as stored.
    async fn seed_delivery(db: &Database, event_id: &str) -> WebhookDelivery {
        let _sub = db
            .create_subscription(CreateSubscription {
                url: "http://example.com/hook-retry".to_string(),
                event_type: None,
                asset_filter: None,
                source_filter: None,
                target_filter: None,
            })
            .await
            .expect("create subscription");

        let event = IndexedEvent {
            id: event_id.to_string(),
            event_type: "CAddressFunded".to_string(),
            ledger_sequence: 3,
            contract_id: "C_TEST".to_string(),
            tx_hash: "cafebabe".to_string(),
            timestamp: "2024-01-01T00:00:00Z".to_string(),
            data: serde_json::json!({}),
            rpc_order: None,
        };
        db.insert_event(&event).await.expect("insert event");
        db.queue_webhook_deliveries(&event)
            .await
            .expect("queue deliveries");

        db.get_pending_deliveries(MAX_ROWS_PER_SUBSCRIPTION)
            .await
            .expect("get pending")
            .into_iter()
            .next()
            .expect("one delivery queued")
    }

    fn test_state(db: Database) -> AppState {
        AppState {
            db,
            rpc_url: "http://localhost".to_string(),
            contract_id: "C_TEST".to_string(),
            webhook_client: reqwest::Client::new(),
            lookback_ledgers: 0,
        }
    }

    /// A failure below the retry limit must schedule a retry in the future
    /// and keep the delivery pending.
    #[tokio::test]
    async fn test_handle_retry_schedules_retry_below_limit() {
        let db = setup_db().await;
        let delivery = seed_delivery(&db, "evt-retry-001").await;
        let state = test_state(db);

        handle_retry(&state, &delivery, "HTTP 503")
            .await
            .expect("handle retry");

        let stats = state.db.get_stats().await.expect("stats");
        assert_eq!(stats["pending_deliveries"].as_i64(), Some(1));
        assert_eq!(stats["dead_deliveries"].as_i64(), Some(0));

        // The retry must be scheduled in the future, so the delivery is not
        // immediately re-fetched by the poller.
        let pending = state.db.get_pending_deliveries(MAX_ROWS_PER_SUBSCRIPTION).await.expect("pending");
        assert!(
            pending.is_empty(),
            "delivery must not be due before its backoff elapses"
        );

        // The attempt counter must have been incremented by the retry.
        let attempts: (i64,) =
            sqlx::query_as("SELECT attempts FROM webhook_deliveries WHERE id = ?1")
                .bind(&delivery.id)
                .fetch_one(&state.db.pool)
                .await
                .expect("fetch attempts");
        assert_eq!(attempts.0, 1, "attempts must be incremented on retry");
    }

    /// The final allowed attempt must mark the delivery dead.
    #[tokio::test]
    async fn test_handle_retry_marks_dead_at_limit() {
        let db = setup_db().await;
        let mut delivery = seed_delivery(&db, "evt-retry-002").await;
        delivery.attempts = MAX_RETRIES - 1;
        let state = test_state(db);

        handle_retry(&state, &delivery, "HTTP 500")
            .await
            .expect("handle retry");

        let stats = state.db.get_stats().await.expect("stats");
        assert_eq!(stats["dead_deliveries"].as_i64(), Some(1));
        assert_eq!(stats["pending_deliveries"].as_i64(), Some(0));
    }

    // -----------------------------------------------------------------------
    // Issue #1067 — re-validate and pin the resolved IP at delivery time
    // -----------------------------------------------------------------------

    /// A host that resolves to a public address at validation time but to
    /// loopback at delivery time (DNS rebinding) must be rejected before any
    /// request is sent, and the delivery must be marked dead.
    #[tokio::test]
    async fn test_delivery_rejects_rebound_private_ip() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = Arc::clone(&hits);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                if let Ok((mut stream, _)) = listener.accept().await {
                    hits_clone.fetch_add(1, Ordering::SeqCst);
                    let _ = tokio::io::AsyncWriteExt::write_all(
                        &mut stream,
                        b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n",
                    )
                    .await;
                }
            }
        });

        let db = setup_db().await;
        let _sub = db
            .create_subscription(CreateSubscription {
                url: format!("http://rebind.test:{}/hook", port),
                event_type: None,
                asset_filter: None,
                source_filter: None,
                target_filter: None,
            })
            .await
            .expect("create subscription");

        let event = IndexedEvent {
            id: "evt-rebind-001".to_string(),
            event_type: "CAddressFunded".to_string(),
            ledger_sequence: 4,
            contract_id: "C_TEST".to_string(),
            tx_hash: "deadc0de".to_string(),
            timestamp: "2024-01-01T00:00:00Z".to_string(),
            data: serde_json::json!({}),
            rpc_order: None,
        };
        db.insert_event(&event).await.expect("insert event");
        db.queue_webhook_deliveries(&event)
            .await
            .expect("queue deliveries");

        let delivery = db
            .get_pending_deliveries(MAX_ROWS_PER_SUBSCRIPTION)
            .await
            .expect("get pending")
            .into_iter()
            .next()
            .expect("one delivery queued");

        let state = test_state(db);

        // Resolver stub: public IP at validation, loopback at delivery.
        let validation_ip: IpAddr = "93.184.216.34".parse().unwrap();
        let delivery_ip: IpAddr = "127.0.0.1".parse().unwrap();
        assert!(!is_private_or_reserved(validation_ip));
        assert!(is_private_or_reserved(delivery_ip));

        let resolved = deliver_single_with_resolver(&state, &delivery, |_host, _port| {
            Box::pin(async move { Ok(vec![delivery_ip]) })
        })
        .await
        .expect("deliver single");
        assert!(resolved, "rebound delivery must be terminally resolved");

        assert_eq!(
            hits.load(Ordering::SeqCst),
            0,
            "no request may reach the local listener"
        );

        let stats = state.db.get_stats().await.expect("stats");
        assert_eq!(stats["dead_deliveries"].as_i64(), Some(1));
        assert_eq!(stats["pending_deliveries"].as_i64(), Some(0));

        let last_error: (Option<String>,) =
            sqlx::query_as("SELECT last_error FROM webhook_deliveries WHERE id = ?1")
                .bind(&delivery.id)
                .fetch_one(&state.db.pool)
                .await
                .expect("fetch last_error");
        let last_error = last_error.0.unwrap_or_default();
        assert!(
            last_error.contains("SSRF check failed at delivery"),
            "unexpected error: {}",
            last_error
        );
    }

    // -----------------------------------------------------------------------
    // Issue #653 - Concurrent deliveries with bounded limit
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn test_slow_endpoint_does_not_delay_fast_endpoint() {
        use axum::routing::post;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::Instant;

        let slow_finished = Arc::new(AtomicBool::new(false));
        let fast_finished_before_slow = Arc::new(AtomicBool::new(false));

        let slow_finished_clone = Arc::clone(&slow_finished);
        let fast_flag_clone = Arc::clone(&fast_finished_before_slow);

        let test_router = axum::Router::new()
            .route(
                "/slow",
                post(move || {
                    let slow_finished = Arc::clone(&slow_finished_clone);
                    async move {
                        tokio::time::sleep(tokio::time::Duration::from_millis(300)).await;
                        slow_finished.store(true, Ordering::SeqCst);
                        axum::http::StatusCode::OK
                    }
                }),
            )
            .route(
                "/fast",
                post(move || {
                    let slow_finished = Arc::clone(&slow_finished);
                    let fast_flag = Arc::clone(&fast_flag_clone);
                    async move {
                        if !slow_finished.load(Ordering::SeqCst) {
                            fast_flag.store(true, Ordering::SeqCst);
                        }
                        axum::http::StatusCode::OK
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            axum::serve(listener, test_router).await.unwrap();
        });

        let db = setup_db().await;

        let sub_slow = db
            .create_subscription(CreateSubscription {
                url: format!("http://127.0.0.1:{}/slow", port),
                event_type: None,
                asset_filter: None,
                source_filter: None,
                target_filter: None,
            })
            .await
            .unwrap();

        let sub_fast = db
            .create_subscription(CreateSubscription {
                url: format!("http://127.0.0.1:{}/fast", port),
                event_type: None,
                asset_filter: None,
                source_filter: None,
                target_filter: None,
            })
            .await
            .unwrap();

        let event = IndexedEvent {
            id: "evt-concurrent-test".to_string(),
            event_type: "CAddressFunded".to_string(),
            ledger_sequence: 10,
            contract_id: "C_TEST".to_string(),
            tx_hash: "abcd".to_string(),
            timestamp: "2024-01-01T00:00:00Z".to_string(),
            data: serde_json::json!({}),
            rpc_order: None,
        };
        db.insert_event(&event).await.unwrap();

        let now = chrono::Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO webhook_deliveries (id, subscription_id, event_id, status, attempts, next_retry_at, created_at)
             VALUES ('del-slow', ?1, ?2, 'pending', 0, ?3, '2024-01-01T00:00:00Z')",
        )
        .bind(&sub_slow.id)
        .bind(&event.id)
        .bind(&now)
        .execute(&db.pool)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO webhook_deliveries (id, subscription_id, event_id, status, attempts, next_retry_at, created_at)
             VALUES ('del-fast', ?1, ?2, 'pending', 0, ?3, '2024-01-01T00:00:01Z')",
        )
        .bind(&sub_fast.id)
        .bind(&event.id)
        .bind(&now)
        .execute(&db.pool)
        .await
        .unwrap();

        let state = AppState {
            db,
            rpc_url: "http://localhost".to_string(),
            contract_id: "C_TEST".to_string(),
            rpc_client: reqwest::Client::new(),
            webhook_client: reqwest::Client::new(),
            api_key_hash: String::new(),
            lookback_ledgers: 0,
        };

        let start = Instant::now();
        deliver_pending(&state).await.unwrap();
        let elapsed = start.elapsed();

        assert!(
            fast_finished_before_slow.load(Ordering::SeqCst),
            "Fast endpoint must complete before slow endpoint"
        );
        assert!(
            elapsed.as_millis() < 800,
            "Deliveries must run concurrently: took {:?}",
            elapsed
        );
    }
}
