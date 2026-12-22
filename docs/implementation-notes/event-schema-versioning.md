# Indexed event schema versioning

Every event returned by the indexer includes `data.schema_version`. The
current envelope is version `1`. Consumers must branch on this value before
decoding event-specific fields; unknown future versions should be retained and
quarantined rather than silently decoded as version 1.

The version changes only when the shape or meaning of the JSON data changes.
Adding a new event type that follows the existing envelope does not require a
version bump. Existing rows remain valid because the version is part of the
serialized event data, not a separate database column. Replays deliver the
stored version unchanged, which makes webhook retries deterministic.
