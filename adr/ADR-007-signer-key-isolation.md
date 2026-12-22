# ADR-007: Per-Signer Key Isolation for the Relayer

**Status:** Accepted (partial — see "Remaining follow-up")
**Date:** 2026-09-28

## Context

`RelayerServiceConfig.nodes` previously held every relayer's private key,
loaded from one `RELAYER_PRIVATE_KEYS` env var into one process, and
`handleEvent` signed with all of them in that same process. The on-chain
contract enforces an M-of-N signature threshold specifically so that no
single compromised party can authorize a payout. But if one process holds
every key, compromising that process yields every key — the M-of-N threshold
degrades to 1-of-1 in practice, even though it looks like M-of-N on paper.

## Decision

Split key custody from the relayer process:

- `RelayerNodeConfig` is now a union: `{ signerUrl: string, expectedPubkey: string }` or
  `{ privateKey: string }`.
- For `signerUrl` nodes, the main relayer process never receives that key's
  material. It POSTs the payload hash to `${signerUrl}/sign` and receives
  back `{ pubkey, signature }`. See `requestRemoteSignature` and
  `signWithNode` in `relayer/index.ts`.
- `relayer/signer-service.ts` is a small, independent HTTP service that holds
  exactly **one** relayer's key (from its own `SIGNER_PRIVATE_KEY` env var)
  and exposes only `POST /sign`. Each signing operator runs their own
  instance, on infrastructure they control, and gives the main relayer their
  service's URL (`RELAYER_SIGNER_URLS`, comma-separated, in the same order as
  the on-chain relayer registration), the matching public keys
  (`RELAYER_SIGNER_PUBKEYS`, in the same order), and that service's bearer
  token (`RELAYER_SIGNER_AUTH_TOKENS`, same order, matching that signer's own
  `SIGNER_AUTH_TOKEN`). The relayer sends `Authorization: Bearer <token>` on
  every `/sign` call, and checks each response against its configured key and
  verifies the Ed25519 signature locally before counting it toward the
  threshold.
- `{ privateKey }` nodes remain supported for local development only. The
  `RelayerService` constructor logs a loud warning whenever more than one
  in-process key is configured, since that's exactly the setup this ADR
  exists to move away from.

### Trust model

| Component | Holds | Compromise blast radius |
|---|---|---|
| Main relayer process | Submitter's Stellar secret key, event-listener state, no relayer signing keys (in the `signerUrl` configuration) | Can watch chains and *request* signatures for a `(chainId, txHash)` it has not already gotten signed for a different target/asset/amount, but still needs `threshold` independent signer services to each independently agree to sign it — see the caveat below on what "agree" actually checks |
| Each signer service | Exactly one relayer's Ed25519 seed | Yields at most 1 of N signatures — matches the threshold's intended guarantee, bounded further by `SIGNER_MAX_AMOUNT` if configured |

Before issue #1152's fix, "cannot forge one alone" in the row above was not
actually true: every signer would sign whatever hash it was handed, so a
compromised relayer process could single-handedly obtain a full `threshold`
of signatures for an entirely fabricated event. The fix makes each signer
recompute the hash from structured fields and apply the bounds described
below, which is real defense-in-depth, but it is **not** full independent
verification — see "Remaining follow-up" for exactly what gap is left.

This is deliberately analogous to `ADR-003`'s role separation: splitting one
powerful actor into narrowly-scoped ones so a single compromise doesn't grant
everything.

## Remaining follow-up (explicitly out of scope for this change)

This PR gets the signing key out of the relayer's process and gives each
operator an independently deployable service, but it does **not** deliver
full production-grade isolation. Left for later work:

- **Transport security.** `signer-service.ts` speaks plain HTTP with no
  authentication. It must be placed behind mTLS or a private network
  (VPN/allow-listed security group) before being exposed to anything other
  than a trusted operator's own infrastructure.
- **Signer-side threshold-request validation — partially addressed (issue
  #1152).** The signer no longer accepts a bare pre-computed hash: it
  receives the structured event fields (chain id, tx hash, target, asset,
  amount) and independently recomputes the payload hash itself via
  `relayer/payload.ts`'s `computePayloadHash`, the same function the main
  relayer uses, before signing. It also refuses a request whose amount
  exceeds an optional configured `SIGNER_MAX_AMOUNT`, and refuses a request
  that reuses an already-seen `(chainId, txHash)` with a *different*
  target/asset/amount than what it signed for that pair before (an
  identical retry is still allowed). This closes the most direct form of the
  attack described above: an attacker can no longer hand every signer an
  arbitrary hash and have it blindly signed.
  **What this does not close:** the signer still has no independent way to
  confirm that a claimed `(chainId, txHash)` actually happened on that
  source chain, or that it really carries the claimed target/asset/amount —
  it only checks internal consistency (the event is well-formed, within any
  configured bound, and not a conflicting reuse of a hash it already signed
  for). A relayer process compromised enough to fabricate a wholesale new
  `(chainId, txHash)` it has never signed before, paired with a legitimate
  target/asset/amount, is not caught by this fix. True independent
  verification would mean giving each signer its own RPC client(s) for every
  supported source chain — a materially larger change left for future work.
- **True process/host isolation enforcement.** Nothing today prevents an
  operator from running all N signer services on one host — this ADR gives
  the *mechanism* for isolation, not a guarantee that operators use it.
  Operational runbooks / deployment docs for actually distributing signer
  services across independent operators are a follow-up.
- **Secret management integration.** `SIGNER_PRIVATE_KEY` is a plain env var
  today; integrating with a secrets manager / HSM per operator is future
  work.
- **Submitter-side signature collection protocol.** The relayer currently
  calls each signer synchronously and in parallel; a more robust design
  (per the original issue's suggestion) would have the *submitter* collect
  signatures via a shared queue so signers don't need to be reachable
  synchronously from every relayer replica.

## Consequences

**Positive:**
- Compromising the main relayer process no longer yields any relayer
  signing key when signers are run via `signerUrl`.
- Each signer's blast radius is exactly its own key, matching what the
  on-chain threshold is meant to guarantee.
- `privateKey` nodes still work, so this is an additive, non-breaking change.

**Negative:**
- More moving parts to operate (N signer services instead of one process).
- The relayer now depends on network reachability to every configured
  signer at event time; a signer being down blocks that node's signature
  (already true for `threshold` today, now also true for availability of
  each remote signer).
- The trust model is meaningfully improved but not complete — see
  "Remaining follow-up" above.
