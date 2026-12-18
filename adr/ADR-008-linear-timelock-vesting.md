# ADR-008: Linear Vesting for Timelocked Deposits

**Status:** Accepted  
**Date:** 2026-12-18

## Context

The existing timelock API releases a deposit in one claim at `release_time`.
Grants and treasury allocations need claims to become available gradually
between a cliff and a configured end time.

## Decision

- Preserve `fund_c_address_timelocked` and its one-time release behavior.
- Add `fund_c_address_timelocked_with_vesting`, which stores the vesting start
  and end separately from `TimelockEntry` so existing persistent entries remain
  decodable.
- The start is `cliff_time`, or the deposit timestamp when no cliff is set.
  The new `vesting_end` must be after `release_time` and the start, and within
  the existing maximum timelock horizon.
- Claims can release only the cumulative vested gross amount less the amount
  already claimed. Fees are charged on each released portion; the final claim
  releases any rounding remainder.
- Cancellation and reclaim refund only the still-unclaimed gross amount and
  release only that amount from the locked reserve.
- `release_time` remains the cancellation boundary. For vesting entries, the
  reclaim grace period starts at `vesting_end`; legacy entries keep starting it
  at `release_time`. The target can begin claiming at the vesting start.

## Consequences

Existing timelock callers and stored entries keep their current behavior.
Linear entries add one persistent schedule value, which is extended alongside
the entry by `extend_timelock_ttl`.
