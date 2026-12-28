-- Store the Soroban RPC's own event id/pagingToken (ledger-tx-op-event,
-- lexicographically sortable) alongside the SHA-256 dedup id, and give
-- `/api/events` a stable, unique sort key to page over.
--
-- `events.id` is sha256(rpc_event_id) (#885) purely for deduplication; it
-- discards the RPC id's own ordering information. Without it there is no way
-- to reconstruct true on-chain order within a ledger (e.g. BatchCompleted
-- after the CAddressFundeds it summarizes), and `ledger_sequence` alone is
-- not unique, so OFFSET-based paging over it is unstable under concurrent
-- inserts and ties. See #1150.
ALTER TABLE events ADD COLUMN rpc_order TEXT;

CREATE INDEX IF NOT EXISTS idx_events_order ON events(ledger_sequence, rpc_order, id);
