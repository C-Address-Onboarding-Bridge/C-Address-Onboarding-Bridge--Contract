# ADR-008: Per-ledger rate limits

## Status

Accepted

## Context

RPC and relayer limits expressed only as requests per second are sensitive to
clock skew and retry bursts. Soroban already has a canonical ordering unit: the
ledger sequence. A caller can therefore be limited deterministically by the
number of accepted operations in each ledger.

## Decision

Rate-limit mutating relayer operations using a key of `(route, source,
ledger_sequence)`. The first accepted request in a ledger creates the counter;
subsequent requests increment it atomically. A request is rejected before
submission when the configured per-ledger limit is reached. The limit is
strictly positive and is read from configuration at startup; changing it
requires a restart and an operational change record.

The current ledger is obtained from the same RPC response used to build the
transaction. Retries do not receive a fresh quota: they reuse the original
request key, and an RPC timeout is retried only while that ledger remains
current. Once the ledger advances, the retry is re-keyed to the new ledger.

## Consequences

This avoids wall-clock boundary bursts and makes a limit reproducible in logs.
It does mean that capacity can vary slightly with ledger close time, and that
an RPC outage can temporarily prevent retries from being admitted. The
relayer must expose the key and decision (`accepted` or `limited`) in its
structured log; clients should back off until the next ledger rather than
busy-loop.

