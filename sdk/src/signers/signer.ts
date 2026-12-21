/**
 * Wallet-agnostic transaction signing (#1286).
 *
 * A {@link Signer} hides how a transaction gets signed: by a local `Keypair`,
 * a browser wallet, or a test double. The core is wallet-free; each wallet
 * adapter lives behind its own entry point so an app only bundles the wallets
 * it imports:
 *
 * ```ts
 * import { signTransactionWith } from '@stellar/c-address-onboarding-bridge-sdk/signers';
 * import { freighterSigner } from '@stellar/c-address-onboarding-bridge-sdk/signers/freighter';
 * ```
 */
import { FeeBumpTransaction, Keypair, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';

/** Options passed to {@link Signer.signTransaction}. */
export interface SignTransactionOptions {
  /** Network passphrase the transaction is built for. */
  networkPassphrase: string;
  /** The account expected to sign. Wallets refuse if a different one is active. */
  address?: string;
}

/** Something that can sign Stellar transactions for one account. */
export interface Signer {
  /** Short name for logs and errors, e.g. `freighter`. */
  readonly name: string;
  /** The G-address that signs. May ask the user for access. */
  getPublicKey(): Promise<string>;
  /**
   * Sign a transaction envelope.
   * @param xdr - Base64 transaction envelope XDR.
   * @returns The signed envelope XDR.
   * @throws {SignerError}
   */
  signTransaction(xdr: string, options: SignTransactionOptions): Promise<string>;
}

/** Why signing failed. */
export type SignerErrorCode =
  | 'NOT_INSTALLED'
  | 'NOT_CONNECTED'
  | 'USER_REJECTED'
  | 'WRONG_ACCOUNT'
  | 'WRONG_NETWORK'
  | 'TAMPERED'
  | 'FAILED';

/** Error thrown by every {@link Signer} and by {@link signTransactionWith}. */
export class SignerError extends Error {
  readonly code: SignerErrorCode;
  readonly signer: string;
  readonly cause?: unknown;

  constructor(code: SignerErrorCode, signer: string, message: string, cause?: unknown) {
    super(`${signer}: ${message}`);
    this.name = 'SignerError';
    this.code = code;
    this.signer = signer;
    this.cause = cause;
    Object.setPrototypeOf(this, SignerError.prototype);
  }
}

/** A {@link Signer} backed by a local `Keypair` (servers, scripts, relayers). */
export function keypairSigner(keypair: Keypair): Signer {
  return {
    name: 'keypair',
    async getPublicKey() {
      return keypair.publicKey();
    },
    async signTransaction(xdr, { networkPassphrase, address }) {
      if (address && address !== keypair.publicKey()) {
        throw new SignerError('WRONG_ACCOUNT', 'keypair', `asked to sign as ${address}, but the keypair is ${keypair.publicKey()}`);
      }
      const tx = parseEnvelope(xdr, networkPassphrase, 'keypair');
      tx.sign(keypair);
      return tx.toXDR();
    },
  };
}

/**
 * Sign `tx` with `signer` and return the signed transaction.
 *
 * The signed envelope must hash to the same transaction that was sent: a
 * wallet that changes the operations, fee or sequence is refused with
 * `TAMPERED`, so what the user approved is what gets submitted. It must also
 * carry a signature by the signer's account that verifies for
 * `networkPassphrase`: a wallet that signed for another network is refused
 * with `WRONG_NETWORK`, and one that signed with another key with
 * `WRONG_ACCOUNT`.
 */
export async function signTransactionWith<T extends Transaction | FeeBumpTransaction>(
  signer: Signer,
  tx: T,
  networkPassphrase: string,
  address?: string,
): Promise<T> {
  let signedXdr: string;
  try {
    signedXdr = await signer.signTransaction(tx.toXDR(), { networkPassphrase, address });
  } catch (error) {
    if (error instanceof SignerError) throw error;
    throw new SignerError('FAILED', signer.name, messageOf(error), error);
  }
  const signed = parseEnvelope(signedXdr, networkPassphrase, signer.name);
  if (!signed.hash().equals(tx.hash())) {
    throw new SignerError('TAMPERED', signer.name, 'the wallet returned a different transaction from the one it was asked to sign');
  }
  if (signed.signatures.length === 0) {
    throw new SignerError('FAILED', signer.name, 'the wallet returned the transaction without a signature');
  }
  const account = Keypair.fromPublicKey(address ?? (await signer.getPublicKey()));
  const hint = account.signatureHint();
  const own = signed.signatures.filter((s) => s.hint().equals(hint));
  if (own.length === 0) {
    throw new SignerError('WRONG_ACCOUNT', signer.name, `the transaction carries no signature by ${account.publicKey()}`);
  }
  if (!own.some((s) => account.verify(signed.hash(), s.signature()))) {
    throw new SignerError(
      'WRONG_NETWORK',
      signer.name,
      `the signature by ${account.publicKey()} is not valid for "${networkPassphrase}"; the wallet may be on another network`,
    );
  }
  return signed as T;
}

/** @internal */
export function parseEnvelope(xdr: string, networkPassphrase: string, signer: string): Transaction | FeeBumpTransaction {
  try {
    return TransactionBuilder.fromXDR(xdr, networkPassphrase);
  } catch (error) {
    throw new SignerError('FAILED', signer, `not a transaction envelope: ${messageOf(error)}`, error);
  }
}

/** @internal Classify a wallet's error message into a {@link SignerErrorCode}. */
export function classifyWalletError(error: unknown): SignerErrorCode {
  const text = messageOf(error).toLowerCase();
  if (/declin|reject|denied|cancel/.test(text)) return 'USER_REJECTED';
  if (/not (installed|found|available)|no wallet/.test(text)) return 'NOT_INSTALLED';
  if (/network/.test(text) && /mismatch|wrong|different/.test(text)) return 'WRONG_NETWORK';
  if (/not connected|locked|not allowed/.test(text)) return 'NOT_CONNECTED';
  return 'FAILED';
}

/** @internal */
export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) return String((error as { message: unknown }).message);
  return String(error);
}
