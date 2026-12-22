# Per-call resource estimates

To generate fund, two-recipient batch, and representative admin calls, omit
`calls` and provide `representative` instead:

```json
{
  "rpcUrl": "https://soroban-testnet.stellar.org",
  "networkPassphrase": "Test SDF Network ; September 2015",
  "contractId": "C...YOUR_DEPLOYED_BRIDGE",
  "representative": {
    "source": "G...FUNDED_ACCOUNT",
    "target": "C...RECIPIENT",
    "asset": "C...TOKEN",
    "amount": "10000000",
    "feeBps": 50
  }
}
```

Replace placeholders with actual addresses. Each simulation observes the same
live state: simulating pause or fee changes does not affect subsequent calls.
For mainnet, use its RPC URL, network passphrase, and deployed addresses.

The recorded fixture `scripts/fixtures/testnet-symbol-simulation.json` was
captured on 2026-12-21 at testnet ledger 6372629 using the native asset contract's
read-only `symbol` call. It exercises real resource/footprint XDR decoding,
not a bridge fee benchmark. Its minimum resource fee was 6,151 stroops. The
additional synthetic test covers fee precision above JavaScript's safe integer
range and per-call failures. Fixture-based tests perform no network requests.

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
