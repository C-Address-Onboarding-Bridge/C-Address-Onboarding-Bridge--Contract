/**
 * LOBSTR wallet adapter (#1286). **Scaffold:** written against
 * `@lobstrco/signer-extension-api` (isConnected / getPublicKey /
 * signTransaction) but not yet tested against the extension. The LOBSTR
 * extension signs for the public network only, so any other passphrase is
 * refused before the user is prompted. Import from
 * `@stellar/c-address-onboarding-bridge-sdk/signers/lobstr`.
 *
 * @experimental
 */
import { Networks } from '@stellar/stellar-sdk';
import { classifyWalletError, messageOf, type Signer, SignerError } from './signer';

/** The part of `@lobstrco/signer-extension-api` this adapter uses. */
export interface LobstrApi {
  isConnected(): Promise<boolean>;
  getPublicKey(): Promise<string>;
  signTransaction(xdr: string): Promise<string>;
}

export interface LobstrSignerOptions {
  /** The LOBSTR API module. Loaded from `@lobstrco/signer-extension-api` when omitted. */
  api?: LobstrApi;
}

const NAME = 'lobstr';

/** @experimental */
export function lobstrSigner(options: LobstrSignerOptions = {}): Signer {
  let api = options.api;
  const load = (): LobstrApi => {
    if (api) return api;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      api = require('@lobstrco/signer-extension-api') as LobstrApi;
      return api;
    } catch (error) {
      throw new SignerError('NOT_INSTALLED', NAME, 'install @lobstrco/signer-extension-api to use the LOBSTR signer', error);
    }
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
    const wallet = load();
    if (!(await call('isConnected', () => wallet.isConnected()))) {
      throw new SignerError('NOT_INSTALLED', NAME, 'the LOBSTR extension is not installed or not connected');
    }
    return call('getPublicKey', () => wallet.getPublicKey());
  };
  return {
    name: NAME,
    getPublicKey,
    async signTransaction(xdr, { networkPassphrase, address }) {
      if (networkPassphrase !== Networks.PUBLIC) {
        throw new SignerError('WRONG_NETWORK', NAME, 'the LOBSTR extension only signs for the public network');
      }
      const active = await getPublicKey();
      if (address && address !== active) {
        throw new SignerError('WRONG_ACCOUNT', NAME, `LOBSTR's active account is ${active}, not ${address}`);
      }
      return call('signTransaction', () => load().signTransaction(xdr));
    },
  };
}
