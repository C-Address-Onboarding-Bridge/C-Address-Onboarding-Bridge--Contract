# Per-call resource estimates

Use `npm run estimate-deploy-cost -- --calls calls.json` for a table, or append
`--json` for machine-readable output. The config has rpcUrl,
networkPassphrase, contractId, and calls (method plus typed args).
Calls use the same SDK simulation transaction builder as other read calls.
No signatures or transactions are submitted. Errors produce rows and a nonzero
exit status, never a fabricated zero fee. Instructions and read-only/read-write
footprint keys come from simulation; key values are base64 LedgerKey XDR.

Example calls entry (replace addresses with real deployed/token/account IDs):

```json
{
  "method": "fund_c_address",
  "args": [
    {"value": "G...", "type": "address"},
    {"value": "C...", "type": "address"},
    {"value": "C...", "type": "address"},
    {"value": "10000000", "type": "i128"},
    {"value": null},
    {"value": null}
  ]
}
```

Provide representative amounts and actual funded sources. Include
`batch_fund_c_address` with target/amount vectors at realistic batch sizes,
and admin calls such as `set_fee_bps` (u32 rate, optional u64 nonce), `pause`
(optional u64 nonce), and `add_asset` (address, optional u64 nonce).
Fees depend on current ledger state, TTL and network prices. Total fee adds
the 100-stroop minimum inclusion fee; surge pricing and restoration transactions
are additional. Estimates are observations, not fixed quotes.
