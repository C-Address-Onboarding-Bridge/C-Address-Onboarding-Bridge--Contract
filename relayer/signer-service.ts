/**
 * Standalone per-operator signer service.
 *
 * Holds exactly ONE relayer Ed25519 private key (from this process's own
 * `SIGNER_PRIVATE_KEY` env var) and exposes a single HTTP endpoint that signs
 * a payload hash with it. It never receives or stores any other signer's
 * key material.
 *
 * Run one of these per relayer operator, on infrastructure that operator
 * controls, and point the main relayer's `RELAYER_SIGNER_URLS` at each
 * instance's URL. See `adr/ADR-007-signer-key-isolation.md` for the trust
 * model this establishes and what is intentionally left as follow-up.
 *
 * This is deliberately minimal (stdlib + @stellar/stellar-sdk only). Deploy it
 * behind TLS in addition to the mandatory bearer-token authentication.
 *
 * --- Issue #1152 ----------------------------------------------------------
 * The request body used to be a bare `{ payloadHash }`, and this service
 * signed whatever hash it was handed with no way to tell a legitimate
 * transfer from an attacker-fabricated one. A compromised main relayer
 * process (or leaked signer tokens) could compute a payload hash for an
 * arbitrary fictional event — any whitelisted asset, any target, up to the
 * full reserve balance — POST it to every configured signer, and collect a
 * real M-of-N threshold for a payout that never happened on any source
 * chain. That collapsed the whole point of ADR-007's key-splitting: the
 * threshold is supposed to mean "no single compromised party can authorize a
 * payout," but a blind-signing oracle makes it mean "whoever controls the
 * relayer process."
 *
 * This service now receives the structured event fields instead (chainId,
 * txHash, target, asset, amount — the same shape the main relayer's own
 * `BridgeEvent` uses) and computes the payload hash itself via the shared
 * `./payload` module, rather than trusting one supplied by the caller. It
 * also applies two checks it CAN make without any external data: an
 * optional configurable per-signature amount ceiling, and a guard against
 * signing two different claims for the same (chainId, txHash) — catching an
 * attacker who reuses a real transaction hash but swaps in a different
 * target/asset/amount after a legitimate signature was already issued for
 * it.
 *
 * What this does NOT close: this signer still has no way to independently
 * confirm that the claimed (chainId, txHash) actually happened on that
 * source chain at all, or that it really carries this target/asset/amount —
 * doing that would mean giving the signer its own RPC client(s) for every
 * supported source chain, which is real follow-up work, not this fix. A
 * relayer that fabricates a chainId/txHash wholesale (rather than replaying
 * or mutating a real one) is not caught here. See the updated "Remaining
 * follow-up" section of ADR-007.
 */

import * as http from 'http';
import * as crypto from 'crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { type BridgeEvent, validateBridgeEvent, computePayloadHash } from './payload';

/** Structured event fields the signer independently re-hashes — never a pre-computed hash. */
export type SignRequestBody = BridgeEvent;

export interface SignResponseBody {
  pubkey: string;
  signature: string;
}

/**
 * Tracks, in this process's memory only, the (target, asset, amount) this
 * signer has already signed for each (chainId, txHash). An identical repeat
 * request (e.g. the relayer retrying after a timeout) is allowed; a request
 * for the same transaction claiming different parameters is rejected — see
 * issue #1152. Cleared on restart: this is a best-effort guard against
 * in-session replay/mutation, not a durable ledger.
 */
const seenRequests = new Map<string, { target: string; asset: string; amount: string }>();

/**
 * Sign a hex-encoded payload hash with the given raw Ed25519 seed (hex).
 * Low-level primitive kept for direct unit testing of the signing step
 * itself; the HTTP-facing path below never calls this with a caller-supplied
 * hash — only with one it computed itself.
 */
export function signHex(privateKeyHex: string, payloadHashHex: string): SignResponseBody {
  if (!/^[0-9a-fA-F]{64}$/.test(payloadHashHex)) {
    throw new Error('payloadHash must be a 32-byte hex string');
  }
  const seed = Buffer.from(privateKeyHex, 'hex');
  const keypair = Keypair.fromRawEd25519Seed(seed);
  const payloadHash = Buffer.from(payloadHashHex, 'hex');
  return {
    pubkey: keypair.rawPublicKey().toString('hex'),
    signature: keypair.sign(payloadHash).toString('hex'),
  };
}

/**
 * Validate a structured sign request, recompute its payload hash locally,
 * apply the sanity checks described in the file header, and sign the
 * RECOMPUTED hash — never a hash the caller supplied, because there isn't
 * one in this request shape any more.
 *
 * @param maxAmount - Optional decimal-string ceiling (e.g. from
 *   `SIGNER_MAX_AMOUNT`). Requests for more than this are refused outright,
 *   bounding the damage a single compromised relayer can cause even if it
 *   fabricates an otherwise well-formed event.
 */
export function signBridgeEvent(
  privateKeyHex: string,
  event: SignRequestBody,
  maxAmount?: string,
): SignResponseBody {
  validateBridgeEvent(event);

  if (maxAmount !== undefined && BigInt(event.amount) > BigInt(maxAmount)) {
    throw new Error(`requested amount ${event.amount} exceeds this signer's configured maximum ${maxAmount}`);
  }

  const requestKey = `${event.chainId}:${event.txHash}`;
  const previous = seenRequests.get(requestKey);
  if (previous && (previous.target !== event.target || previous.asset !== event.asset || previous.amount !== event.amount)) {
    throw new Error(
      `refusing to sign: chain=${event.chainId} tx=${event.txHash} was already signed with different ` +
        `parameters (target/asset/amount changed) — this looks like a reused transaction hash, not a retry`,
    );
  }
  seenRequests.set(requestKey, { target: event.target, asset: event.asset, amount: event.amount });

  const payloadHash = computePayloadHash(event);
  return signHex(privateKeyHex, payloadHash.toString('hex'));
}

/**
 * Start the signer HTTP server. `privateKeyHex` is held only in this
 * process's memory — it is never logged or echoed back in any response.
 *
 * @param maxAmount - Optional decimal-string per-signature amount ceiling
 *   (from `SIGNER_MAX_AMOUNT`). See {@link signBridgeEvent}.
 */
export function startSignerService(
  privateKeyHex: string,
  port: number,
  authToken: string,
  maxAmount?: string,
): http.Server {
  if (!authToken) throw new Error('SIGNER_AUTH_TOKEN is required');
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/sign') {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const providedAuth = req.headers.authorization;
    if (typeof providedAuth !== 'string' || !constantTimeTokenEquals(providedAuth, `Bearer ${authToken}`)) {
      res.writeHead(401);
      res.end('Unauthorized');
      return;
    }

    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      // Basic guard against unbounded request bodies.
      if (body.length > 10_000) req.destroy();
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body) as SignRequestBody;
        const result = signBridgeEvent(privateKeyHex, parsed, maxAmount);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
  });

  const host = process.env.SIGNER_HOST ?? '127.0.0.1';
  server.listen(port, host, () => {
    console.log(`[signer-service] listening on ${host}:${port} (holds one signing key only)`);
  });

  return server;
}

// ---------------------------------------------------------------------------
// Self-tests (run with: npx ts-node relayer/signer-service.ts --self-test)
// ---------------------------------------------------------------------------

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(message);
}

export function test_sign_hex_produces_verifiable_signature(): void {
  const crypto = require('crypto');
  const seed = '11'.repeat(32);
  const payloadHash = crypto.createHash('sha256').update('payload').digest('hex');

  const { pubkey, signature } = signHex(seed, payloadHash);

  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([spkiPrefix, Buffer.from(pubkey, 'hex')]),
    format: 'der',
    type: 'spki',
  });
  const isValid = crypto.verify(null, Buffer.from(payloadHash, 'hex'), publicKey, Buffer.from(signature, 'hex'));
  assert(isValid, 'signature returned by signHex must verify against its own pubkey');
}

export function test_sign_hex_rejects_malformed_payload_hash(): void {
  let threw = false;
  try {
    signHex('11'.repeat(32), 'not-hex');
  } catch {
    threw = true;
  }
  assert(threw, 'a malformed payloadHash must be rejected, not silently signed');
}

// ---------------------------------------------------------------------------
// Issue #1152 — the signer must recompute the hash itself, never trust one
// supplied by the caller, and must apply the bounds/replay checks it can.
// ---------------------------------------------------------------------------

function makeTestEvent(overrides: Partial<BridgeEvent> = {}): BridgeEvent {
  return {
    chainId: 1,
    txHash: 'ab'.repeat(32),
    target: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
    asset: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4',
    amount: '1000',
    ...overrides,
  };
}

export function test_sign_bridge_event_signs_the_recomputed_hash(): void {
  const seed = '11'.repeat(32);
  // Unique txHash: `seenRequests` is a shared module-level map across all
  // self-tests in this process, so each test needs its own (chainId,
  // txHash) to avoid tripping the conflicting-reuse guard against a
  // different test's prior call.
  const event = makeTestEvent({ txHash: 'a1'.repeat(32) });
  const { pubkey, signature } = signBridgeEvent(seed, event);

  const expectedHash = computePayloadHash(event);
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  const crypto = require('crypto');
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([spkiPrefix, Buffer.from(pubkey, 'hex')]),
    format: 'der',
    type: 'spki',
  });
  const isValid = crypto.verify(null, expectedHash, publicKey, Buffer.from(signature, 'hex'));
  assert(isValid, 'signBridgeEvent must sign the hash it independently computed from the structured fields');
}

export function test_sign_bridge_event_rejects_malformed_event(): void {
  let threw = false;
  try {
    signBridgeEvent('11'.repeat(32), makeTestEvent({ asset: 'not-a-contract-address' }));
  } catch {
    threw = true;
  }
  assert(threw, 'a structurally invalid event must be rejected, not signed');
}

export function test_sign_bridge_event_enforces_max_amount(): void {
  const txHash = 'a2'.repeat(32); // unique — see note in the test above
  let threw = false;
  try {
    signBridgeEvent('11'.repeat(32), makeTestEvent({ txHash, amount: '1000000' }), '500');
  } catch {
    threw = true;
  }
  assert(threw, 'a request exceeding the configured SIGNER_MAX_AMOUNT must be refused');

  // Within bound should still succeed. The rejected call above never reached
  // the seenRequests tracking step (the amount check throws first), so this
  // is the first successful request for this txHash.
  signBridgeEvent('11'.repeat(32), makeTestEvent({ txHash, amount: '100' }), '500');
}

export function test_sign_bridge_event_allows_identical_retry(): void {
  const seed = '11'.repeat(32);
  const event = makeTestEvent({ txHash: 'cd'.repeat(32) });
  signBridgeEvent(seed, event);
  // An identical retry (e.g. the relayer re-requesting after a timeout) must
  // not be rejected as a conflicting duplicate.
  signBridgeEvent(seed, event);
}

export function test_sign_bridge_event_rejects_conflicting_reuse_of_same_tx(): void {
  const seed = '11'.repeat(32);
  const txHash = 'ef'.repeat(32);
  signBridgeEvent(seed, makeTestEvent({ txHash, amount: '1000' }));

  let threw = false;
  try {
    // Same (chainId, txHash) but a different amount — this is exactly the
    // "reused tx hash with swapped-in attacker parameters" shape #1152
    // describes, not a legitimate retry.
    signBridgeEvent(seed, makeTestEvent({ txHash, amount: '999999999' }));
  } catch {
    threw = true;
  }
  assert(threw, 'a conflicting re-use of an already-signed (chainId, txHash) with different parameters must be refused');
}

if (require.main === module) {
  if (process.argv.includes('--self-test')) {
    test_sign_hex_produces_verifiable_signature();
    test_sign_hex_rejects_malformed_payload_hash();
    test_sign_bridge_event_signs_the_recomputed_hash();
    test_sign_bridge_event_rejects_malformed_event();
    test_sign_bridge_event_enforces_max_amount();
    test_sign_bridge_event_allows_identical_retry();
    test_sign_bridge_event_rejects_conflicting_reuse_of_same_tx();
    console.log('[signer-service] self-tests passed');
  } else {
    const privateKeyHex = process.env.SIGNER_PRIVATE_KEY;
    if (!privateKeyHex) {
      console.error('SIGNER_PRIVATE_KEY is required');
      process.exit(1);
    }
    const port = parseInt(process.env.SIGNER_PORT ?? '4000', 10);
    const authToken = process.env.SIGNER_AUTH_TOKEN;
    if (!authToken) {
      console.error('SIGNER_AUTH_TOKEN is required');
      process.exit(1);
    }
    // Optional per-signature amount ceiling — see signBridgeEvent's doc and
    // issue #1152. Unset by default (no bound) for backwards compatibility.
    const maxAmount = process.env.SIGNER_MAX_AMOUNT;
    startSignerService(privateKeyHex, port, authToken, maxAmount);
  }
}
