# C-Address Onboarding Bridge

## Blocklist reason codes

| Code | Meaning |
| --- | --- |
| 0 | Unspecified (legacy default) |
| 1 | Compliance review |
| 2 | Expired identity verification |
| 3 | Suspected account compromise |
| 4 | Operator policy restriction |
| 5–4294967295 | Deployment-specific reason; document locally |

Reasons are public numeric labels; never publish personal information in events.
See [partner access and referral accounting](docs/implementation-notes/partner-access.md)
for expiry, compatibility, and cumulative earnings semantics.

[![Docs](https://img.shields.io/badge/docs-gh--pages-blue)](https://c-address-onboarding-bridge.github.io/C-Address-Onboarding-Bridge--Contract/)

A Soroban smart contract + TypeScript SDK that lets anyone fund a Soroban smart account (C-address) directly — from a CEX withdrawal, a credit card, or an existing G-address — without the user needing to understand the underlying account model.

See [Sponsored funding with fee-bump transactions](docs/fee-bump-funding.md) for the testnet walkthrough.

## Architecture

Recent contract extensions: [loyalty tier multipliers](docs/loyalty-tier-multipliers.md),
[atomic relayer rotation](docs/relayer-rotation.md),
[reserve watermark events](docs/reserve-watermarks.md), and
[expired commitment cleanup](docs/commitment-garbage-collection.md).

```mermaid
graph TD
    User["User\n(G-address / CEX / Card)"]

    subgraph On-Ramps
        CEX["CEX Withdrawal\n(memo routing)"]
        Moonpay["Moonpay"]
        Transak["Transak"]
    end

    subgraph Soroban
        Bridge["OnboardingBridge\nContract"]
        CAddr["Target C-Address\n(smart account)"]
        FeePool["Accumulated Fees\n(in contract)"]
    end

    subgraph Roles
        Admin["Admin Keypair\n(set_fee_bps, set_admin,\nset_fee_collector, upgrade)"]
        FeeCol["Fee Collector Keypair\n(withdraw_fees only)"]
    end

    User -->|direct fund| Bridge
    CEX -->|fund_c_address| Bridge
    Moonpay -->|fund_c_address| Bridge
    Transak -->|fund_c_address| Bridge

    Bridge -->|net amount| CAddr
    Bridge -->|fee accrual| FeePool
    FeePool -->|withdraw_fees| FeeCol

    Admin -.->|admin calls| Bridge
    FeeCol -.->|fee withdrawal| FeePool
```

### Contract (`contracts/onboarding-bridge/`)

| Area | Function | Description |
|---|---|---|
| Lifecycle | `initialize` | Set the initial admin, fee collector, and fee rate |
| Core funding | `fund_c_address` | Route tokens from a source address to one C-address |
| Core funding | `batch_fund_c_address` | Route tokens from one source to multiple C-addresses |
| Fees and limits | `set_fee_bps` | Update the global fee rate |
| Fees and limits | `set_source_daily_limit` | Configure a source address's per-asset daily funding limit |
| Fees and limits | `query_source_daily_limit` | Read a source address's daily limit state for an asset |
| Fees and limits | `set_asset_fee_cap` | Configure a per-asset maximum effective fee |
| Fees and limits | `query_asset_fee_cap` | Read the fee cap for an asset |
| Fees and limits | `set_minimum_amount` | Configure the minimum allowed funding amount |
| Fees and limits | `query_minimum_amount` | Read the minimum allowed funding amount |
| Fees and limits | `withdraw_fees` | Withdraw accrued fees to the fee collector |
| Fees and limits | `set_max_withdraw_per_tx` | Configure the maximum fee withdrawal per transaction |
| Fees and limits | `query_max_withdraw_per_tx` | Read the maximum fee withdrawal per transaction |
| Fees and limits | `set_max_withdraw_per_window` | Configure the maximum fee withdrawal per asset over a rolling 24h window |
| Fees and limits | `query_max_withdraw_per_window` | Read the rolling 24h fee withdrawal cap |
| Fees and limits | `query_fee_bps` | Read the global fee rate |
| Fees and limits | `query_calculate_fee` | Calculate net amount and fee for a gross amount |
| Fees and limits | `query_accrued_fees` | Read accrued fees for an asset |
| Roles | `set_fee_collector` | Replace the fee collector immediately |
| Roles | `propose_new_fee_collector` | Start a two-step fee collector transfer |
| Roles | `accept_fee_collector` | Accept a pending fee collector role |
| Roles | `clear_pending_fee_collector` | Cancel a pending fee collector transfer |
| Roles | `query_pending_fee_collector` | Read the pending fee collector, if any |
| Roles | `set_admin` | Replace the admin immediately |
| Roles | `propose_new_admin` | Start a two-step admin transfer |
| Roles | `accept_admin` | Accept a pending admin role |
| Roles | `clear_pending_admin` | Cancel a pending admin transfer |
| Roles | `query_pending_admin` | Read the pending admin, if any |
| Referrals and loyalty | `set_referral_rate` | Configure the referral fee share |
| Referrals and loyalty | `query_referral_rate` | Read the referral fee share |
| Referrals and loyalty | `fund_c_address_with_referral` | Fund a C-address and credit a referrer |
| Referrals and loyalty | `set_loyalty_token` | Configure loyalty token rewards |
| Referrals and loyalty | `query_loyalty_token` | Read loyalty token reward configuration |
| Queries | `query_fee_collector` | Read the active fee collector |
| Queries | `query_admin` | Read the active admin |
| Queries | `query_balance` | Read an address's token balance |
| Queries | `query_all_balances` | Read this contract's balances for multiple assets |
| Queries | `query_accrued_fees` | Read accrued fee balance for an asset |
| Queries | `query_contract_balance` | Read the contract's raw token balance for an asset |
| Queries | `query_is_initialized` | Check whether the contract is initialized |
| Queries | `query_next_nonce` (`query_nonce` alias) | Read the exact next sequential nonce for a caller |
| Admin configuration | `admin_batch` | Atomically apply fee, withdrawal-cap, minimum-amount, or allowlist changes with one nonce |
| Role queries | `query_role_summary` | Read admin, fee collector, pending handoffs, relayer count, and threshold together |
| Queries | `query_total_bridged` | Read total net bridged amount for an asset |
| Queries | `query_total_fees_collected` | Read total fees collected for an asset |
| Pause and recovery | `pause` | Pause mutating bridge operations |
| Pause and recovery | `unpause` | Resume mutating bridge operations |
| Pause and recovery | `query_is_paused` | Check whether the contract is paused |
| Pause and recovery | `reclaim_tokens` | Recover tokens that are not reserved for fees or timelocks |
| Upgrades and migration | `upgrade` | Upgrade immediately to a new WASM hash |
| Upgrades and migration | `schedule_upgrade` | Schedule a timelocked upgrade |
| Upgrades and migration | `execute_upgrade` | Execute a scheduled upgrade after its timelock |
| Upgrades and migration | `cancel_upgrade` | Cancel a pending upgrade |
| Upgrades and migration | `query_pending_upgrade` | Read pending upgrade details |
| Upgrades and migration | `emergency_migrate` | Emit migration data and deactivate the old contract |
| Access control | `add_to_blocklist` | Block an address from receiving funds |
| Access control | `remove_from_blocklist` | Remove an address from the blocklist |
| Access control | `add_to_allowlist` | Add an address to the allowlist |
| Access control | `remove_from_allowlist` | Remove an address from the allowlist |
| Access control | `set_allowlist_mode` | Enable or disable allowlist enforcement |
| Access control | `query_is_blocked` | Check whether an address is blocked |
| Access control | `query_is_allowlisted` | Check whether an address is allowlisted |
| Access control | `query_allowlist_mode` | Check whether allowlist mode is enabled |
| Asset and pool lists | `add_asset` | Whitelist a token asset |
| Asset and pool lists | `remove_asset` | Remove a token asset from the whitelist |
| Asset and pool lists | `query_is_asset_whitelisted` | Check whether an asset is whitelisted using a per-address storage entry |
| Asset and pool lists | `query_whitelisted_assets` | List whitelisted assets |
| Asset and pool lists | `add_swap_pool` | Whitelist a swap pool |
| Asset and pool lists | `remove_swap_pool` | Remove a swap pool from the whitelist |
| Asset and pool lists | `query_is_pool_whitelisted` | Check whether a swap pool is whitelisted |
| Tiered fees | `set_fee_tiers` | Configure volume-based fee tiers |
| Tiered fees | `query_fee_tiers` | Read configured fee tiers |
| Tiered fees | `query_current_tier` | Read the current fee tier for a source and asset |
| Cross-chain relay | `fund_c_address_crosschain` | Fund a C-address from an external chain event with relayer signatures |
| Cross-chain relay | `add_relayer` | Add an authorized relayer public key |
| Cross-chain relay | `remove_relayer` | Remove an authorized relayer public key |
| Cross-chain relay | `set_relayer_threshold` | Configure the required relayer signature threshold |
| Cross-chain relay | `query_relayer_threshold` | Read the relayer signature threshold |
| Cross-chain relay | `query_is_relayer` | Check whether a public key is an authorized relayer |
| Timelocked funding | `fund_c_address_timelocked` | Lock a funding transfer until a claim time |
| Timelocked funding | `claim_timelocked` | Claim a matured timelocked transfer |
| Timelocked funding | `query_timelocked` | Read timelocked transfer details |
| TTL management | `extend_instance_ttl` | Extend instance storage TTL |
| TTL management | `extend_persistent_ttl` | Extend persistent storage TTL for an arbitrary key |
| TTL management | `extend_timelock_ttl` | Extend a timelock entry's TTL |
| TTL management | `extend_commitment_ttl` | Extend a commitment entry's TTL |
| TTL management | `extend_relayer_ttl` | Extend a relayer entry's TTL |
| TTL management | `extend_source_persistent_ttl` | Extend a source-scoped persistent entry's TTL |
| TTL management | `set_max_instance_ttl` | Configure maximum instance TTL extension |
| TTL management | `set_max_persistent_ttl` | Configure maximum persistent TTL extension |
| TTL management | `query_ttl_config` | Read TTL configuration |
| Auth replay protection | `verify_auth_entry` | Verify and consume an auth nonce in a ledger window |
| Auth replay protection | `query_auth_nonce` | Read the next auth nonce for a source |
| Auth replay protection | `query_auth_nonce_used` | Check whether an auth nonce has been used |
| Commit-reveal funding | `commit_fund` | Store a funding commitment hash |
| Commit-reveal funding | `reveal_fund` | Reveal and execute a committed funding transfer |
| Commit-reveal funding | `cancel_commitment` | Remove an unrevealed commitment |
| Commit-reveal funding | `query_commitment` | Read a commitment entry |
| Swap funding | `fund_c_address_with_swap` | Swap a source asset through a whitelisted pool and fund the target asset |
| Meta-transactions | `register_meta_signer` | Bind an Ed25519 public key to a source address |
| Meta-transactions | `query_meta_signer` | Read the meta-transaction signer for a source |
| Meta-transactions | `execute_meta_fund` | Execute a signed funding request submitted by a relayer (requires a token allowance to the bridge) |
| Meta-transactions | `query_meta_tx_nonce_used` | Check whether a meta-transaction nonce has been used |

### Transaction Flow

```mermaid
sequenceDiagram
    participant S as Source (G-address)
    participant SDK as SDK / Client
    participant C as Bridge Contract
    participant T as Target C-Address
    participant F as Fee Pool

    note over SDK,C: fund_c_address
    SDK->>C: fund_c_address(source, target, asset, amount)
    C->>C: check initialized, not paused
    C->>C: check access (blocklist / allowlist)
    C->>C: check asset whitelisted
    C->>C: check daily limit
    C->>S: require_auth()
    S-->>C: ✓ authorized
    C->>C: token.transfer(source → contract, amount)
    C->>C: fee = amount × fee_bps / 10000
    C->>T: token.transfer(contract → target, amount − fee)
    C->>F: increment accrued_fees
    C->>C: emit CAddressFunded event

    note over SDK,C: batch_fund_c_address
    SDK->>C: batch_fund_c_address(source, targets[], amounts[], asset)
    C->>S: require_auth()
    S-->>C: ✓ authorized
    C->>C: token.transfer(source → contract, Σ amounts)
    loop each (target, amount)
        C->>C: check access for target
        alt access ok
            C->>T: token.transfer(contract → target, amount − fee)
            C->>F: increment accrued_fees
            C->>C: emit CAddressFunded
        else blocked / not allowlisted
            C->>C: refund_amount += amount
            C->>C: emit BatchTransferFailed
        end
    end
    C->>S: token.transfer(contract → source, refund_amount)
    C->>C: emit BatchCompleted
```

### Fee Calculation

```mermaid
flowchart LR
    G["Gross Amount"] --> FC{"fee_bps > 0?"}
    FC -->|yes| CAP{"asset fee cap\nset?"}
    FC -->|no| NET2["Net = Gross\nFee = 0"]
    CAP -->|yes| EFF["effective_bps =\nmin(global_bps, cap)"]
    CAP -->|no| EFF2["effective_bps =\nglobal_bps"]
    EFF --> CALC["Fee = Gross × effective_bps\n÷ 10 000"]
    EFF2 --> CALC
    CALC --> NET["Net = Gross − Fee"]
    NET --> TGT["→ Target C-Address"]
    CALC --> POOL["→ Accrued Fee Pool"]
    NET2 --> TGT
```

### Contract State Machine

```mermaid
stateDiagram-v2
    [*] --> Uninitialized : deploy

    Uninitialized --> Initialized : initialize(admin, fee_collector, fee_bps)
    note right of Uninitialized : All calls except\ninitialize() revert

    Initialized --> Active : (implicit — initialized and not paused)
    note right of Initialized : Admin can configure\nfees, roles, assets

    Active --> Paused : admin calls pause()
    Paused --> Active : admin calls unpause()

    Active --> Active : fund_c_address\nbatch_fund_c_address\nfund_c_address_crosschain\nwithdraw_fees

    Paused --> Paused : read-only queries\nstill work

    Active --> Upgraded : admin calls upgrade(new_wasm_hash)
    Upgraded --> Active : (same state, new code)
```

### System Components

The contract itself only ever sees direct calls — it has no way to watch
other chains or push notifications on its own. Two off-chain services fill
those gaps: the **indexer** and the **relayer**. Both are in-scope for this
repo per [SECURITY.md](SECURITY.md).

```mermaid
graph LR
    subgraph Off-Chain Services
        Indexer["Indexer\n(indexer/)\nRust · axum + SQLite"]
        Relayer["Relayer\n(relayer/)\nTypeScript"]
    end

    subgraph Source Chains
        EVM["Ethereum / EVM"]
        SOL["Solana"]
    end

    subgraph Soroban
        Bridge["OnboardingBridge\nContract"]
    end

    Subscriber["Webhook subscribers\n(dashboards, alerting, etc.)"]

    Bridge -->|poll for contract events\nvia Soroban RPC| Indexer
    Indexer -->|persist events| Indexer
    Indexer -->|deliver webhook\non new event| Subscriber

    EVM -->|watch for BridgeFund event| Relayer
    SOL -->|watch for BridgeFund event| Relayer
    Relayer -->|sign payload hash,\naggregate >= threshold sigs| Relayer
    Relayer -->|fund_c_address_crosschain| Bridge
```

#### Indexer (`indexer/`)

A Rust service (axum HTTP server + SQLite) that:

- Polls the Soroban RPC (`poller.rs`) for `OnboardingBridge` contract events
  (`events.rs`) — funding, batch completion, fee withdrawals, admin changes,
  initialization, upgrade lifecycle, emergency migrations, and referral-rate
  changes.
- Persists every event to its own database (`db.rs`) so historical event
  data survives independently of the chain's own retention/pruning.
- Delivers webhooks (`webhook.rs`) to subscribers (dashboards, alerting,
  accounting systems) whenever a new event is indexed, so consumers don't
  need to poll the chain themselves.

Configured via `SOROBAN_RPC_URL`, `CONTRACT_ID`, `DATABASE_URL`, `LISTEN_ADDR`,
and `API_KEY` environment variables (see `indexer/src/main.rs`). Read-only
endpoints are public; subscription creation/deletion and event replay require
`Authorization: Bearer <API_KEY>`. CORS accepts requests from any origin, but
does not replace API-key authentication.

##### Webhook signature verification

`POST /api/subscriptions` returns the subscription together with its signing
`secret` (the only time it is returned; `GET /api/subscriptions` never includes
it). `POST /api/subscriptions/:id/rotate-secret` (API-key protected) replaces
the secret and returns the new one once.

Every delivery carries:

- `X-Webhook-Timestamp` — Unix seconds, as a string.
- `X-Webhook-Signature` — `sha256=` + lowercase hex of
  `HMAC_SHA256(secret, timestamp + "." + raw_request_body)`.

Receivers must compute the HMAC over the **raw** body bytes (before JSON
parsing), compare it in constant time, and reject deliveries whose timestamp
is outside a small tolerance window (5 minutes is recommended) to prevent
replay.

#### Relayer (`relayer/`)

A TypeScript, multi-signature cross-chain relay service that lets a user
fund a C-address by sending funds on a *different* chain (Ethereum, Solana,
etc.) rather than Stellar directly:

1. Watches a source chain for a `BridgeFund` event via a pluggable
   `ChainListener` (EVM/Solana transports are injected — this file has no
   direct dependency on ethers.js/web3.js/etc.).
2. Each relayer node signs the event's canonical payload hash with its own
   Ed25519 key.
3. Once at least the configured signature threshold is reached, the
   aggregated signatures are submitted to the Soroban contract's
   `fund_c_address_crosschain` method via the SDK — no single relayer can
   authorize a cross-chain fund on its own.

Before enabling relayers for an asset, the admin must whitelist it and seed
its payout liquidity with `fund_crosschain_reserve`. Cross-chain payouts draw
only from that reserve; their calculated fees are not credited as accrued fees
because the payout call does not receive tokens. Use `query_crosschain_reserve`
to monitor available liquidity and `withdraw_crosschain_reserve` to withdraw
unused reserve funds. Both reserve calls accept an optional replay `nonce`
(consumed after admin auth) and `fund_crosschain_reserve` is rejected once the
contract is deactivated, while `withdraw_crosschain_reserve` stays available
for recovery.

### SDK (`sdk/`)

Detailed type definitions, classes, and method signatures are available in the [SDK API Reference](sdk/API_REFERENCE.md).

- `OnboardingBridgeSDK` — Wraps all contract calls, handles tx building/signing
- `OffRampIntegration` — Moonpay/Transak URL generation + CEX memo encoding

## Quick Start

### Build Contract

```bash
cargo build -p onboarding-bridge --release
```

### Run Tests

```bash
cargo test -p onboarding-bridge --features testutils
```

#### Recently added coverage

Coverage for the TTL-extension and upgrade-cancellation entry points lives in
`contracts/onboarding-bridge/src/tests.rs`:

| Function | Success path | Failure modes covered | Boundary covered |
|---|---|---|---|
| `extend_commitment_ttl` | Persistent-storage TTL is verifiably extended and `CommitmentTtlExtended` is emitted | `NotInitialized`, `CommitmentNotFound` | Requested TTL above `MAX_ALLOWED_TTL` is capped |
| `extend_relayer_ttl` | Persistent-storage TTL is verifiably extended and `RelayerTtlExtended` is emitted | `NotInitialized`, `NotRelayer` | Requested TTL above `MAX_ALLOWED_TTL` is capped |
| `cancel_upgrade` | Pending upgrade is cancelled, `execute_upgrade` then errors `UpgradeNotScheduled` | `NotInitialized`, `UpgradeNotScheduled`, `DuplicateNonce` | Cancelling twice in a row |
| `try_accept_fee_collector` | — | `NotInitialized`, no pending handoff, wrong signer rejected | — |

Each test set fails if its target function's body is removed.

### Deploy to Testnet

1. Build WASM:
```bash
cargo build -p onboarding-bridge --release --target wasm32v1-none
```

2. Create `deploy-config.json`:
```json
{
  "rpcUrl": "https://soroban-testnet.stellar.org",
  "networkPassphrase": "Test SDF Network ; September 2015",
  "adminSecretKey": "S...",
  "feeCollectorPublicKey": "G...",
  "feeBps": 50,
  "wasmPath": "./target/wasm32v1-none/release/onboarding_bridge.wasm"
}
```

3. Deploy and initialize:
```bash
npx ts-node scripts/deploy.ts all
```

### Use the SDK

```ts
import { OnboardingBridgeSDK, OffRampIntegration } from '@stellar/c-address-onboarding-bridge-sdk';

const bridge = new OnboardingBridgeSDK({
  network: 'testnet', // RPC URL and passphrase from the preset
  contractId: 'C...',
});

const result = await bridge.fundCAddress(
  { source: 'G...', target: 'C...', asset: 'C...', amount: '1000' },
  sourceKeypair,
);

// Credit card on-ramp
const offramp = new OffRampIntegration({ testMode: true });
const onRampUrl = offramp.getOnRampUrl({
  provider: 'moonpay',
  amount: '100',
  fiatCurrency: 'USD',
  asset: 'XLM',
  cAddress: 'C...',
});

// CEX deposit routing
const memo = offramp.generateCEXDepositMemo('C...');
```

## Fee Model

Fees are configured in basis points (bps, 1/10000 of 1%). Max 1000 bps (10%).
Fees accumulate in the contract and are withdrawn by the fee collector.

## Events

- `CAddressFunded` — emitted on each fund/batch transfer
- `FeesWithdrawn` — emitted when fees are withdrawn

---

## Production Deployment Guide

### Prerequisites

- **XLM for deployment**: You need at least ~10 XLM in your admin account to cover the WASM upload fee (~5–7 XLM) and contract instantiation (~0.1 XLM). Keep extra for ongoing admin transactions.
- **Soroban RPC endpoint**: Use a reliable production RPC. Options:
  - Self-hosted: run `stellar-core` + `soroban-rpc`
  - Hosted: [Ankr](https://www.ankr.com/rpc/stellar/), [NOWNodes](https://nownodes.io/), or a dedicated provider
- **Admin keypair**: A dedicated keypair for contract administration. Never reuse a hot wallet. Store the secret key in a secrets manager (AWS Secrets Manager, HashiCorp Vault, etc.).
- **Fee collector keypair**: A separate keypair from admin, used only for fee withdrawals.
- **Rust + wasm32 target**: `rustup target add wasm32v1-none`

### Step-by-Step Deployment

#### 1. Build the WASM

```bash
cargo build -p onboarding-bridge --release --target wasm32v1-none
```

The compiled artifact will be at:
```
target/wasm32v1-none/release/onboarding_bridge.wasm
```

#### 2. Install WASM on the Network

Upload the compiled WASM bytecode to Stellar. This is separate from creating a contract instance and only needs to be done once per version.

```bash
stellar contract install \
  --network mainnet \
  --source admin-keypair \
  --wasm target/wasm32v1-none/release/onboarding_bridge.wasm
```

This prints a `wasm_hash` — save it, you'll need it for instantiation and future upgrades.

#### 3. Create and Initialize a Contract Instance

The contract has a `__constructor`, so the instance is created and initialized
atomically. Pass the constructor arguments in the order
`admin, fee_collector, fee_bps, nonce, wasm_hash`:

```bash
stellar contract deploy \
  --network mainnet \
  --source admin-keypair \
  --wasm-hash <WASM_HASH_FROM_STEP_2> \
  -- \
  --admin <ADMIN_G_ADDRESS> \
  --fee_collector <FEE_COLLECTOR_G_ADDRESS> \
  --fee_bps 50 \
  --nonce null \
  --wasm_hash <WASM_HASH_FROM_STEP_2>
```

- `fee_bps`: fee in basis points (50 = 0.5%). Max allowed is 1000 (10%).
- `nonce`: optional sequential nonce for the admin; pass `null` to skip nonce enforcement.
- `wasm_hash`: the hash from step 2, recorded as the `old_hash` of the first upgrade event.

This prints the contract's C-address. Save it as `CONTRACT_ID`. No separate
`initialize` call is needed — the constructor runs once, during deployment.

Alternatively, use the deploy script which handles steps 2–3 in one command:

```bash
# deploy-config.json (production)
{
  "rpcUrl": "https://your-rpc-endpoint.com",
  "networkPassphrase": "Public Global Stellar Network ; September 2015",
  "adminSecretKey": "<loaded from secrets manager, not hardcoded>",
  "feeCollectorPublicKey": "G...",
  "feeBps": 50,
  "wasmPath": "./target/wasm32v1-none/release/onboarding_bridge.wasm"
}

npx ts-node scripts/deploy.ts all
```

### Post-Deployment Verification

Confirm the contract is live and correctly initialized with the automated
configuration diff. This performs read-only simulations and exits non-zero on
any difference, making it suitable for a release pipeline:

```bash
# Reads deploy-config.testnet.json (or deploy-config.json).
npm run verify-deployment -- --network testnet

# The same command works against a mainnet config.
npm run verify-deployment -- --network mainnet
```

The verification config must add the deployed `contractId`; it may use
`adminPublicKey`, or derive it from the existing `adminSecretKey`. Optional
`assets`, `relayers`, and `limits` entries define the allowlisted assets,
registered relayers, and configured limits to compare. A minimal example:

```json
{
  "network": "testnet",
  "contractId": "C...",
  "adminPublicKey": "G...",
  "feeCollectorPublicKey": "G...",
  "feeBps": 50,
  "assets": ["C..."],
  "relayers": ["G..."],
  "limits": {
    "minimumAmount": "0",
    "maxWithdrawPerTx": "0",
    "maxWithdrawPerWindow": "0",
    "relayerThreshold": 1,
    "assetMinimumAmounts": { "C...": "0" }
  }
}
```

For an ad-hoc manual spot-check, the SDK can also query individual values:

```ts
import { OnboardingBridgeSDK } from '@stellar/c-address-onboarding-bridge-sdk';
import { Networks } from '@stellar/stellar-sdk';

const sdk = new OnboardingBridgeSDK({
  contractId: process.env.CONTRACT_ID!,
  rpcUrl: process.env.RPC_URL!,
  networkPassphrase: Networks.PUBLIC,
});

const initialized = await sdk.isInitialized();
console.assert(initialized, 'Contract not initialized');

const admin = await sdk.getAdmin();
console.assert(admin === process.env.EXPECTED_ADMIN, `Admin mismatch: ${admin}`);

const feeBps = await sdk.getFee();
console.assert(feeBps === 50, `Fee mismatch: ${feeBps}`);

const feeCollector = await sdk.getFeeCollector();
console.log('Verified. Fee collector:', feeCollector);
```

### Setting Up Monitoring (Event Listeners)

Subscribe to on-chain contract events to track all bridge activity:

```ts
import { rpc, xdr, scValToNative } from '@stellar/stellar-sdk';

const server = new rpc.Server(process.env.RPC_URL!);

async function pollEvents(contractId: string, cursor = 'now') {
  // Soroban RPC requires startLedger when no cursor is given — it does not
  // default to "current ledger" when both are omitted. On the first poll
  // (cursor still 'now'), resolve the current ledger via getLatestLedger().
  const startLedger =
    cursor === 'now' ? (await server.getLatestLedger()).sequence : undefined;

  const { events } = await server.getEvents({
    startLedger,
    cursor: cursor === 'now' ? undefined : cursor,
    filters: [
      {
        type: 'contract',
        contractIds: [contractId],
        // No topic filter: a single-segment wildcard (`[['*']]`) only
        // matches events with exactly one topic and silently drops every
        // multi-topic bridge event (e.g. CAddressFunded has 4 topics).
        // Filtering by contractIds alone is sufficient here.
      },
    ],
    limit: 100,
  });

  for (const event of events) {
    const topic = scValToNative(event.topic[0] as xdr.ScVal);
    const value = scValToNative(event.value);

    if (topic === 'CAddressFunded') {
      console.log('Fund event:', value);
      // alert, log to DB, update dashboard, etc.
    } else if (topic === 'FeesWithdrawn') {
      console.log('Fee withdrawal:', value);
    }
  }

  // Return the cursor for the next poll
  return events.length > 0 ? events[events.length - 1].pagingToken : cursor;
}

// Poll every 5 seconds
let cursor = 'now';
setInterval(async () => {
  cursor = await pollEvents(process.env.CONTRACT_ID!, cursor);
}, 5000);
```

For production, use a persistent queue (e.g., SQS, Redis Streams) rather than in-process polling to survive restarts without missing events.

### Setting Up a Fee Withdrawal Schedule

Automate fee collection on a regular cadence (e.g., daily via cron):

```ts
import { OnboardingBridgeSDK } from '@stellar/c-address-onboarding-bridge-sdk';
import { Keypair, Networks } from '@stellar/stellar-sdk';

async function withdrawAccumulatedFees() {
  const sdk = new OnboardingBridgeSDK({
    contractId: process.env.CONTRACT_ID!,
    rpcUrl: process.env.RPC_URL!,
    networkPassphrase: Networks.PUBLIC,
  });

  const feeCollectorKeypair = Keypair.fromSecret(
    process.env.FEE_COLLECTOR_SECRET!, // load from secrets manager
  );

  // Check balance before withdrawing
  const balance = await sdk.getFeeBalance(process.env.USDC_ASSET_CONTRACT!);
  if (BigInt(balance) === 0n) {
    console.log('No fees to withdraw');
    return;
  }

  const result = await sdk.withdrawFees(
    { asset: process.env.USDC_ASSET_CONTRACT!, amount: balance },
    feeCollectorKeypair,
  );

  if (result.status === 'failed') {
    console.error('Withdrawal failed:', result.error);
    // trigger alert
  } else {
    console.log('Withdrew fees. Tx:', result.hash);
  }
}
```

### Security Considerations for Production

**Key management**
- Store all secret keys in a secrets manager (AWS Secrets Manager, HashiCorp Vault). Never commit keys to version control or pass them via environment variables in CI.
- Use separate keypairs for admin and fee collector roles. Compromise of the fee collector key cannot change contract configuration.
- Consider a multisig setup for the admin key using Stellar's threshold/signer model.

**Access control**
- The admin keypair can change fee rate, fee collector, and admin address. Treat it with the same care as a root credential.
- Rotate admin and fee collector keys periodically. Prefer the two-step handover — `sdk.proposeNewAdmin()` / `sdk.acceptAdmin()` and `sdk.proposeNewFeeCollector()` / `sdk.acceptFeeCollector()` — over `sdk.setAdmin()` / `sdk.setFeeCollector()`, since the two-step path proves the new key is usable before the role is moved.

**Contract upgrades**
- Keep the deployed WASM hash in version control alongside the source. Before upgrading, verify the new WASM hash corresponds to audited source.
- Test all upgrades on testnet first with identical configuration.

**RPC endpoint**
- Use an RPC endpoint you control or a paid provider with SLA guarantees. A failing RPC means failed transactions, not data loss, but causes service degradation.
- Implement retry logic with exponential backoff for transient RPC failures.

**Fee rate**
- The contract enforces a max of 1000 bps (10%). Set fee_bps conservatively; changes take effect on the next transaction.

### Disaster Recovery Plan

**Scenario: admin key compromised**
1. Immediately call `set_admin` from the compromised key to transfer admin to a freshly generated keypair stored offline.
2. If you cannot reach the key in time, the contract will continue operating with the compromised key in control — treat this as a security incident, rotate fee collector as well.
3. Communicate with your integration partners to pause new funding flows while recovery is in progress.

**Scenario: RPC outage**
1. Switch `rpcUrl` to a backup RPC endpoint. No contract state is affected.
2. Keep at least one backup RPC URL in your config.

**Scenario: contract bug found after deployment**
1. The contract supports in-place upgrades via `upgrade()` (admin only). Build and audit a patched WASM, install it on-chain, then call `upgrade` with the new wasm hash.
2. All instance storage (admin, fee config, accumulated fees) is preserved across upgrades.
3. If the bug allows draining funds before you can upgrade, use `reclaimTokens()` to move tokens to a safe address.

**State backup**
- The contract's on-chain state (Stellar ledger) is the source of truth. No off-chain backup is needed for contract state, but maintain your own database of funding events for reporting and reconciliation using the event listener above.

---

## SDK Integration Guide

### Installation

```bash
npm install @stellar/c-address-onboarding-bridge-sdk @stellar/stellar-sdk
```

### Basic Setup

```ts
import { OnboardingBridgeSDK, OffRampIntegration } from '@stellar/c-address-onboarding-bridge-sdk';
import { Keypair, Networks } from '@stellar/stellar-sdk';

const sdk = new OnboardingBridgeSDK({
  network: 'mainnet',
  rpcUrl: 'https://mainnet.sorobanrpc.com', // optional: overrides the preset's RPC
  contractId: 'CA...', // deployed contract C-address
  timeout: 30, // optional, seconds
});
```

For mainnet, choose a Soroban RPC provider; the Stellar Development Foundation does not operate a public mainnet endpoint.

#### Network presets

`network` accepts `'testnet'`, `'mainnet'` or `'futurenet'`; any other name throws a `NetworkConfigError` that lists
the valid ones. The presets are exported as `NETWORKS`:

| Preset | RPC | Horizon |
| --- | --- | --- |
| `testnet` | `https://soroban-testnet.stellar.org` | `https://horizon-testnet.stellar.org` |
| `mainnet` | `https://mainnet.sorobanrpc.com` | `https://horizon.stellar.org` |
| `futurenet` | `https://rpc-futurenet.stellar.org` | `https://horizon-futurenet.stellar.org` |

```ts
import { NETWORKS, getNetwork } from '@stellar/c-address-onboarding-bridge-sdk';

NETWORKS.testnet.networkPassphrase;                         // 'Test SDF Network ; September 2015'
getNetwork('mainnet', { rpcUrl: 'https://rpc.example.com' }); // preset with your own RPC
```

Passing `rpcUrl` and `networkPassphrase` without `network` still works, for local or private networks.

### Funding a C-Address

```ts
const sourceKeypair = Keypair.fromSecret(process.env.SOURCE_SECRET!);

const result = await sdk.fundCAddress(
  {
    source: sourceKeypair.publicKey(), // G-address
    target: 'CC...',                   // destination C-address
    asset: 'CD...',                    // token contract address (e.g. USDC)
    amount: '10000000',                // in smallest unit (7 decimals for USDC → 1 USDC)
  },
  sourceKeypair,
);

if (result.status === 'failed') {
  console.error('Transfer failed:', result.error);
} else {
  console.log('Transaction submitted:', result.hash);
}
```

### Batch Funding Multiple C-Addresses

```ts
const result = await sdk.batchFundCAddresses(
  {
    source: sourceKeypair.publicKey(),
    targets: ['CC...1', 'CC...2', 'CC...3'],
    amounts: ['5000000', '3000000', '2000000'], // must match targets length
    asset: 'CD...',
  },
  sourceKeypair,
);
```

More than `BATCH_TX_LIMIT` (100, the contract's `MAX_BATCH_SIZE`) targets are sent as one
transaction per chunk. The progress callback gets each chunk with the partial
results so far, and `summarizeBatchChunks` says which chunks to resend:

```ts
import { BATCH_TX_LIMIT, summarizeBatchChunks } from '@stellar/c-address-onboarding-bridge-sdk';

const results = await sdk.batchFundCAddresses(options, sourceKeypair, (done, total, hash, chunk) => {
  console.log(`chunk ${chunk!.index + 1}/${chunk!.count}: ${chunk!.result.status}, ${done}/${total} recipients`);
});

const { complete, failedRanges } = summarizeBatchChunks(results, options.targets.length, BATCH_TX_LIMIT);
for (const [start, end] of failedRanges) {
  // options.targets.slice(start, end) still need funding
}
```

### Error Handling

All mutating methods return a `TransactionResult` and never throw — check `status` and `error`:

```ts
const result = await sdk.fundCAddress(options, keypair);

switch (result.status) {
  case 'pending':
    // Transaction is in the mempool. Poll for confirmation using result.hash.
    break;
  case 'failed':
    // Transaction was rejected. Inspect result.error for the reason.
    console.error(result.error);
    break;
}
```

Read-only methods (`getFee`, `getAdmin`, `getCAddressBalance`, etc.) throw on RPC or contract error — wrap them in try/catch:

```ts
try {
  const balance = await sdk.getCAddressBalance('CC...', 'CD...');
  console.log('Balance:', balance);
} catch (err) {
  console.error('Query failed:', err);
}
```

### Sponsoring Fees (Fee Bumps)

A sponsor can pay a new user's fees. The user signs the transaction; the sponsor
wraps it in a fee-bump envelope and signs only that outer envelope. The `*AndWait`
helpers (`commitFundAndWait`, `fundCAddressTimelockedAndWait`, `scheduleUpgradeAndWait`) take a `sponsor`:

```ts
const result = await sdk.fundCAddressTimelockedAndWait(options, userKeypair, {
  sponsor: { keypair: sponsorKeypair, maxFee: 2_000_000 }, // stroops; omit maxFee for the network minimum
});
```

The fee bump goes through the same RPC retry logic as any send: a retried send resubmits
the identical envelope. To wrap a transaction yourself, use `buildFeeBump`:

```ts
import { buildFeeBump } from '@stellar/c-address-onboarding-bridge-sdk';

const prepared = await server.prepareTransaction(tx);
prepared.sign(userKeypair);                                     // inner: the user's signature
const bumped = buildFeeBump(prepared, sponsorKeypair, 2_000_000); // outer: the sponsor's
await server.sendTransaction(bumped);
```

`maxFee` caps the sponsor's total fee. It must be at least the inner transaction's fee rate times
(operations + 1), or `buildFeeBump` throws a `FeeBumpError`.

### Cancelling Calls

Pass an `AbortSignal` to stop waiting when, for example, a UI component unmounts. The `*AndWait`
helpers take `{ signal }`, and `sdk.withSignal(signal)` returns a view of the SDK whose every
method can be cancelled:

```ts
const controller = new AbortController();

sdk.commitFundAndWait(options, keypair, { signal: controller.signal });
sdk.withSignal(controller.signal).getCAddressBalance('CC...', 'CD...');

controller.abort(); // both reject with an AbortError (err.name === 'AbortError')
```

An abort stops confirmation polling and retry backoff at once and clears their timers. A request
already sent to the RPC node is not recalled; its answer is ignored. Mutating methods, which
normally return `{ status: 'failed' }`, reject with the `AbortError` instead, so a cancelled call
is never mistaken for a failed one.

### Querying Contract State

```ts
// Check initialization status
const initialized = await sdk.isInitialized();

// Read configuration
const feeBps       = await sdk.getFee();          // e.g. 50
const admin        = await sdk.getAdmin();         // G-address
const feeCollector = await sdk.getFeeCollector();  // G-address

// Check balances
const userBalance  = await sdk.getCAddressBalance('CC...', 'CD...');
const feeBalance   = await sdk.getFeeBalance('CD...');
const allBalances  = await sdk.getAllBalances(['CD...usdc', 'CD...xlm']);
// allBalances: { 'CD...usdc': '1200000', 'CD...xlm': '500000000' }
```

### Admin Operations

```ts
const adminKeypair = Keypair.fromSecret(process.env.ADMIN_SECRET!);

// Update fee rate (max 1000 bps)
await sdk.setFee(75, adminKeypair);

// Rotate fee collector or admin: prefer the two-step propose/accept handover
// below over setFeeCollector()/setAdmin(), which transfer the role
// immediately and unrecoverably if the new key turns out to be unusable.

// Propose + accept a fee-collector handover
await sdk.proposeNewFeeCollector('G...newCollector', adminKeypair);
const pendingCollector = await sdk.getPendingFeeCollector(); // 'G...newCollector'
await sdk.acceptFeeCollector(newCollectorKeypair); // signed by the new collector

// Propose + accept an admin handover
await sdk.proposeNewAdmin('G...newAdmin', adminKeypair);
const pendingAdmin = await sdk.getPendingAdmin(); // 'G...newAdmin'
await sdk.acceptAdmin(newAdminKeypair); // signed by the new admin

// Recover accidentally sent tokens
await sdk.reclaimTokens(
  { asset: 'CD...', amount: '1000000', to: 'G...safeAddress' },
  adminKeypair,
);

// Upgrade contract to a new wasm (get hash from `stellar contract install`)
await sdk.upgrade({ newWasmHash: 'abcdef...' }, adminKeypair);
```

### Fee Withdrawal

```ts
const feeCollectorKeypair = Keypair.fromSecret(process.env.FEE_COLLECTOR_SECRET!);

const feeBalance = await sdk.getFeeBalance('CD...');

await sdk.withdrawFees(
  { asset: 'CD...', amount: feeBalance },
  feeCollectorKeypair,
);
```

### Credit Card On-Ramp (Moonpay / Transak)

```ts
const offramp = new OffRampIntegration({
  moonpayApiKey: process.env.MOONPAY_KEY,
  transakApiKey: process.env.TRANSAK_API_KEY,
  testMode: false, // true → sandbox URLs
});

// Moonpay: user pays with credit card, funds arrive at C-address
const moonpayUrl = offramp.getOnRampUrl({
  provider: 'moonpay',
  amount: '100',       // fiat amount
  fiatCurrency: 'USD',
  asset: 'XLM',        // crypto asset code
  cAddress: 'CC...',
});
// Redirect or open moonpayUrl in a browser/webview

// Transak
const transakUrl = offramp.getOnRampUrl({
  provider: 'transak',
  amount: '100',
  fiatCurrency: 'USD',
  asset: 'XLM',
  cAddress: 'CC...',
});
```

### CEX Deposit Routing

For users depositing from a centralized exchange, generate a memo they include with their withdrawal.
A C-address is 56 characters and a Stellar text memo holds only 28 bytes, so the
target travels as a 32-byte **hash** memo holding its contract id:

```ts
// Encode the target C-address into a hash memo
const memo = offramp.generateCEXDepositHashMemo('CC...');
// → { type: 'hash', value: '3f1c…' }  (64 hex characters; choose "hash" as the memo type at the exchange)

// Decode on receipt, from the payment's memo
const target = offramp.decodeCEXDepositHashMemo(tx.memo);
// → "CC...", or null for any other memo
```

> `generateCEXDepositMemo` (`"bridge:CC..."`) is deprecated: at 63 bytes it cannot be sent as a text memo.

#### Memo limits

`fitMemo` checks any memo against Stellar's limits and throws a `MemoError` instead of
producing one an exchange would truncate or reject:

| Type | Holds | Refused with |
| --- | --- | --- |
| `text` | up to 28 bytes of UTF-8 (multi-byte characters count as several) | `MEMO_TEXT_TOO_LONG` |
| `id` | an integer from 0 to 2^64 − 1 | `MEMO_ID_INVALID` |
| `hash` | exactly 32 bytes (64 hex characters) | `MEMO_HASH_INVALID` |
| `return` | exactly 32 bytes, the hash of the transaction being refunded | `MEMO_HASH_INVALID` |

```ts
import { fitMemo, toStellarMemo, MemoError } from '@stellar/c-address-onboarding-bridge-sdk';

fitMemo('INV-2041');          // { type: 'text', value: 'INV-2041' }
fitMemo('3920144', 'id');     // { type: 'id', value: '3920144' }; digits alone stay text
fitMemo(refundedTxHash, 'return');

try {
  fitMemo('a deposit reference that is far too long');
} catch (e) {
  if (e instanceof MemoError) console.error(e.code); // MEMO_TEXT_TOO_LONG
}

builder.addMemo(toStellarMemo(fitMemo(exchangeMemo, 'id')));
```

### Wallet Signers

A `Signer` signs transactions for one account, whether through a browser wallet or a
local keypair. Each wallet is a separate entry point, so an app only bundles the
wallets it imports:

```ts
import { signTransactionWith } from '@stellar/c-address-onboarding-bridge-sdk/signers';
import { freighterSigner } from '@stellar/c-address-onboarding-bridge-sdk/signers/freighter'; // npm i @stellar/freighter-api

const signer = freighterSigner();
const signed = await signTransactionWith(signer, tx, Networks.TESTNET, await signer.getPublicKey());
```

- `signers/freighter`: Freighter, through `@stellar/freighter-api` v2+ (an optional peer dependency).
- `signers/xbull` and `signers/lobstr`: scaffolds for xBull (`window.xBullSDK`) and LOBSTR
  (`@lobstrco/signer-extension-api`, public network only), marked experimental.
- `signers/mock`: `MockSigner` for tests. It records requests, and can reject or return a chosen envelope.
- `keypairSigner(keypair)` (main entry point) for servers and scripts.

`signTransactionWith` refuses an envelope the wallet changed (`TAMPERED`), signed with another
account (`WRONG_ACCOUNT`), or signed for another network (`WRONG_NETWORK`). A refusal in the
wallet is `USER_REJECTED`. Every failure is a `SignerError` with one of these codes.

### Event Listening

```ts
import { rpc, scValToNative } from '@stellar/stellar-sdk';

const server = new rpc.Server(process.env.RPC_URL!);

const { events } = await server.getEvents({
  startLedger: latestLedger,
  filters: [{ type: 'contract', contractIds: [process.env.CONTRACT_ID!] }],
  limit: 100,
});

for (const event of events) {
  const [topicVal, ...rest] = event.topic;
  const eventName = scValToNative(topicVal);
  const data = scValToNative(event.value);

  if (eventName === 'CAddressFunded') {
    // data: { source, target, asset, amount, fee }
    console.log('Funded:', data);
  } else if (eventName === 'FeesWithdrawn') {
    console.log('Fees withdrawn:', data);
  }
}
```

### Best Practices

- **Amount precision**: all amounts are in the token's smallest unit. USDC uses 7 decimal places, so `1 USDC = 10_000_000`.
- **Transaction confirmation**: `fundCAddress` returns `status: 'pending'` on submission. Poll `rpc.Server.getTransaction(hash)` to confirm finality before showing success to users.
- **Keypairs**: never instantiate keypairs from hardcoded secrets. Load from environment variables or a secrets manager at runtime.
- **Network passphrase**: always use `Networks.PUBLIC` for mainnet and `Networks.TESTNET` for testnet. Mismatches cause immediate transaction rejection.
- **RPC retries**: wrap SDK calls in retry logic for transient network failures. The SDK does not retry automatically.

## License

MIT

## Handsoff notes

<!-- handsoff-issue-680 -->
- #680: sdk: add wrappers for pause/unpause and blocklist/allowlist administration

<!-- handsoff-issue-681 -->
- #681: sdk: add wrappers for asset whitelist and limit configuration

<!-- handsoff-issue-682 -->
- #682: sdk: add register_meta_signer and a helper that builds the exact meta-tx payload the contract verifies

<!-- handsoff-issue-876 -->
- #876: indexer: delivery worker skips ahead after an HTTP failure, breaking its per-subscriber FIFO guarantee

<!-- handsoff-issue-877 -->
- #877: tests: test_query_effective_fee_matches_fund_c_address expects a 10% fee from a 100 bps rate

<!-- handsoff-issue-878 -->
- #878: docs: API_REFERENCE.md documents a createCAddress method and CreateCOptions types that don't exist
