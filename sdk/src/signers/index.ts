/**
 * Wallet-agnostic signing core (#1286): the {@link Signer} interface, a
 * `Keypair` signer and the signing helper. Wallet adapters are separate
 * entry points (`signers/freighter`, `signers/xbull`, `signers/lobstr`,
 * `signers/mock`) so unused wallets are not bundled.
 */
export {
  classifyWalletError,
  keypairSigner,
  signTransactionWith,
  SignerError,
} from './signer';
export type { Signer, SignerErrorCode, SignTransactionOptions } from './signer';
