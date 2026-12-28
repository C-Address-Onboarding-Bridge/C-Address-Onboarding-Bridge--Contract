/**
 * xBull wallet adapter (#1286). **Scaffold:** written against xBull's
 * injected `window.xBullSDK` (connect / getPublicKey / signXDR) but not yet
 * tested against the extension. Import from
 * `@stellar/c-address-onboarding-bridge-sdk/signers/xbull`.
 *
 * @experimental
 */
import { classifyWalletError, messageOf, type Signer, SignerError } from './signer';

/** The part of xBull's injected SDK this adapter uses. */
export interface XBullSdk {
  connect(permissions: { canRequestPublicKey: boolean; canRequestSign: boolean }): Promise<unknown>;
  getPublicKey(): Promise<string>;
  signXDR(xdr: string, options?: { network?: string; publicKey?: string }): Promise<string>;
}

export interface XBullSignerOptions {
  /** The xBull SDK; `globalThis.xBullSDK` when omitted. */
  sdk?: XBullSdk;
}

const NAME = 'xbull';

/** @experimental */
export function xbullSigner(options: XBullSignerOptions = {}): Signer {
  let connected = false;
  const sdk = (): XBullSdk => {
    const found = options.sdk ?? (globalThis as { xBullSDK?: XBullSdk }).xBullSDK;
    if (!found) throw new SignerError('NOT_INSTALLED', NAME, 'the xBull extension is not installed (window.xBullSDK is missing)');
    return found;
  };
  const call = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof SignerError) throw error;
      throw new SignerError(classifyWalletError(error), NAME, `${what}: ${messageOf(error)}`, error);
    }
  };
  const getPublicKey = async (): Promise<string> => {
    const wallet = sdk();
    if (!connected) {
      await call('connect', () => wallet.connect({ canRequestPublicKey: true, canRequestSign: true }));
      connected = true;
    }
    return call('getPublicKey', () => wallet.getPublicKey());
  };
  return {
    name: NAME,
    getPublicKey,
    async signTransaction(xdr, { networkPassphrase, address }) {
      const active = await getPublicKey();
      if (address && address !== active) {
        throw new SignerError('WRONG_ACCOUNT', NAME, `xBull's active account is ${active}, not ${address}`);
      }
      return call('signXDR', () => sdk().signXDR(xdr, { network: networkPassphrase, publicKey: active }));
    },
  };
}
