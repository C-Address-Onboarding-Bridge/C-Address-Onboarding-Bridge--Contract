/**
 * Pure, dependency-light helpers for building and validating the canonical
 * cross-chain payload that relayer signers sign over.
 *
 * Split out of `relayer/index.ts` (issue #1152) so `relayer/signer-service.ts`
 * — a deliberately minimal, independently-deployable process (see its own
 * file header and `adr/ADR-007-signer-key-isolation.md`) — can depend on
 * exactly this hashing/validation logic without pulling in the full relayer
 * (chain listeners, the dead-letter queue, the health server, etc.). Having
 * ONE copy of `computePayloadHash` also means the signer and the main
 * relayer can never silently drift apart on what they each think the
 * canonical payload hash is.
 *
 * Only stdlib + `@stellar/stellar-sdk` are used here, matching both
 * `relayer/index.ts` and `relayer/signer-service.ts`'s own minimalism goals.
 */

import * as crypto from 'crypto';
import { StrKey } from '@stellar/stellar-sdk';

/** Raw event emitted by a source-chain listener. */
export interface BridgeEvent {
  /** Numeric chain id (1 = Ethereum, 101 = Solana, …) */
  chainId: number;
  /** 32-byte transaction hash as hex (no 0x prefix) */
  txHash: string;
  /** Destination Soroban C-address */
  target: string;
  /** Whitelisted token contract address on Stellar */
  asset: string;
  /** Gross amount as a decimal string (no decimals applied here) */
  amount: string;
}

export function validateBridgeEvent(event: BridgeEvent): void {
  if (!Number.isInteger(event.chainId) || event.chainId < 0 || event.chainId > 0xffffffff) {
    throw new Error('chainId must be a u32');
  }
  if (!/^[0-9a-fA-F]{64}$/.test(event.txHash)) throw new Error('txHash must be 32-byte hex');
  const amount = BigInt(event.amount);
  if (!/^\d+$/.test(event.amount) || amount <= 0n || amount > (1n << 127n) - 1n) {
    throw new Error('amount must be a positive i128 decimal');
  }
  if (!StrKey.isValidEd25519PublicKey(event.target) && !StrKey.isValidContract(event.target)) {
    throw new Error('target must be a valid G or C address');
  }
  if (!StrKey.isValidContract(event.asset)) throw new Error('asset must be a valid C address');
}

/**
 * Compute nonce = sha256(chain_id_be4 || tx_hash_bytes).
 */
export function computeNonce(chainId: number, txHashHex: string): Buffer {
  const chainIdBuf = Buffer.alloc(4);
  chainIdBuf.writeUInt32BE(chainId);
  const txHashBuf = Buffer.from(txHashHex, 'hex');
  return crypto.createHash('sha256').update(chainIdBuf).update(txHashBuf).digest();
}

/**
 * Compute payload_hash = sha256(
 *   chain_id_be4 || tx_hash || target_hash || asset_hash ||
 *   amount_be16 || nonce
 * ).
 *
 * target_hash = sha256(target_strkey_bytes)
 * asset_hash  = sha256(asset_strkey_bytes)
 *
 * This matches the contract's payload construction in
 * `fund_c_address_crosschain` (lib.rs lines 3736-3772).
 */
export function encodeAddress(address: string): Buffer {
  const raw = Buffer.from(address, 'utf8');
  return crypto.createHash('sha256').update(raw).digest();
}

export function computePayloadHash(event: BridgeEvent): Buffer {
  const chainIdBuf = Buffer.alloc(4);
  chainIdBuf.writeUInt32BE(event.chainId);

  const txHashBuf = Buffer.from(event.txHash, 'hex');
  const targetBuf = encodeAddress(event.target);
  const assetBuf = encodeAddress(event.asset);

  // amount as big-endian u128 (16 bytes)
  const amountBuf = Buffer.alloc(16);
  const amountBig = BigInt(event.amount);
  amountBuf.writeBigUInt64BE(amountBig >> 64n, 0);
  amountBuf.writeBigUInt64BE(amountBig & BigInt('0xFFFFFFFFFFFFFFFF'), 8);

  const nonce = computeNonce(event.chainId, event.txHash);

  return crypto
    .createHash('sha256')
    .update(chainIdBuf)
    .update(txHashBuf)
    .update(targetBuf)
    .update(assetBuf)
    .update(amountBuf)
    .update(nonce)
    .digest();
}
