# Dust sweep runbook

The bridge must never use a generic “sweep everything” transfer. A token
balance can include accrued fees, funds held by an active timelock, or an
amount that was sent to the contract for a live transfer. Treating that
balance as dust can strand customer funds.

## Safe procedure

1. Pause new funding while reconciliation is in progress.
2. For each token, read `query_contract_balance`, `query_accrued_fees`, and
   the active timelock totals.
3. Define dust as the remainder after those reservations, with an explicit
   amount supplied by the operator. Never derive it from display precision or
   from a zero-value query.
4. Have the admin call `reclaim_tokens(asset, amount, destination)` and record
   the transaction hash and reconciliation inputs.
5. Verify the destination balance, then unpause the bridge.

`reclaim_tokens` enforces the reservation check on-chain, so a failed
reconciliation cannot move fees or customer funds. A sweep is an operational
runbook, not an automatic background job; this keeps an unexpected token
transfer from becoming an authorization bypass.
