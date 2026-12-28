/**
 * A {@link Signer} for tests (#1286): signs with a throwaway keypair, records
 * every request, and can be told to reject, fail or tamper.
 */
import { Keypair } from '@stellar/stellar-sdk';
import { keypairSigner, type Signer, type SignTransactionOptions, SignerError, type SignerErrorCode } from './signer';

export interface MockSignerOptions {
  /** Keypair to sign with; a random one by default. */
  keypair?: Keypair;
  /** Make the next calls fail with this code (e.g. `USER_REJECTED`). */
  failWith?: SignerErrorCode;
  /** Return this XDR instead of signing (to test tamper checks). */
  respondWith?: string;
}

export class MockSigner implements Signer {
  readonly name = 'mock';
  readonly keypair: Keypair;
  /** Every `signTransaction` request, in order. */
  readonly requests: Array<{ xdr: string; options: SignTransactionOptions }> = [];
  failWith?: SignerErrorCode;
  respondWith?: string;
  readonly #inner: Signer;

  constructor(options: MockSignerOptions = {}) {
    this.keypair = options.keypair ?? Keypair.random();
    this.failWith = options.failWith;
    this.respondWith = options.respondWith;
    this.#inner = keypairSigner(this.keypair);
  }

  async getPublicKey(): Promise<string> {
    if (this.failWith) throw new SignerError(this.failWith, this.name, 'mock failure');
    return this.keypair.publicKey();
  }

  async signTransaction(xdr: string, options: SignTransactionOptions): Promise<string> {
    this.requests.push({ xdr, options });
    if (this.failWith) throw new SignerError(this.failWith, this.name, 'mock failure');
    if (this.respondWith !== undefined) return this.respondWith;
    return this.#inner.signTransaction(xdr, options);
  }
}
