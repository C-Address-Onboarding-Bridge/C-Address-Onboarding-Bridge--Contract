/**
 * Freighter wallet adapter (#1286). Import from
 * `@stellar/c-address-onboarding-bridge-sdk/signers/freighter`; it is not part
 * of the main entry point, so apps that do not use Freighter never bundle it.
 *
 * Needs `@stellar/freighter-api` (v2 or later), an optional peer dependency:
 * `npm install @stellar/freighter-api`.
 */
import { classifyWalletError, messageOf, type Signer, SignerError } from './signer';

type FreighterError = string | { code?: number; message?: string } | undefined;

/** The part of `@stellar/freighter-api` this adapter uses. */
export interface FreighterApi {
  isConnected(): Promise<{ isConnected: boolean; error?: FreighterError }>;
  requestAccess(): Promise<{ address: string; error?: FreighterError }>;
  getNetworkDetails?(): Promise<{ networkPassphrase: string; error?: FreighterError }>;
  signTransaction(
    xdr: string,
    opts: { networkPassphrase?: string; address?: string },
  ): Promise<{ signedTxXdr: string; signerAddress?: string; error?: FreighterError }>;
}

export interface FreighterSignerOptions {
  /** The Freighter API module. Loaded from `@stellar/freighter-api` when omitted. */
  api?: FreighterApi;
}

const NAME = 'freighter';

/**
 * A {@link Signer} that asks the Freighter extension to sign.
 *
 * - The first call asks the user for access (`requestAccess`).
 * - When the wallet is on a different network than the transaction, signing
 *   is refused with `WRONG_NETWORK` before the user is prompted.
 * - A refusal in the wallet becomes `USER_REJECTED`.
 */
export function freighterSigner(options: FreighterSignerOptions = {}): Signer {
  let api = options.api;
  let address: string | undefined;

  const load = (): FreighterApi => {
    if (api) return api;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      api = require('@stellar/freighter-api') as FreighterApi;
      return api;
    } catch (error) {
      throw new SignerError('NOT_INSTALLED', NAME, 'install @stellar/freighter-api to use the Freighter signer', error);
    }
  };

  const check = <T extends { error?: FreighterError }>(result: T, what: string): T => {
    if (result.error) {
      throw new SignerError(classifyWalletError(result.error), NAME, `${what}: ${messageOf(result.error)}`, result.error);
    }
    return result;
  };

  const connect = async (): Promise<string> => {
    if (address) return address;
    const wallet = load();
    const { isConnected } = check(await wallet.isConnected(), 'isConnected');
    if (!isConnected) throw new SignerError('NOT_INSTALLED', NAME, 'the Freighter extension is not installed or not enabled');
    const access = check(await wallet.requestAccess(), 'requestAccess');
    if (!access.address) throw new SignerError('NOT_CONNECTED', NAME, 'Freighter returned no account');
    address = access.address;
    return address;
  };

  return {
    name: NAME,
    getPublicKey: connect,
    async signTransaction(xdr, { networkPassphrase, address: expected }) {
      const active = await connect();
      if (expected && expected !== active) {
        throw new SignerError('WRONG_ACCOUNT', NAME, `Freighter's active account is ${active}, not ${expected}`);
      }
      const wallet = load();
      if (wallet.getNetworkDetails) {
        const details = check(await wallet.getNetworkDetails(), 'getNetworkDetails');
        if (details.networkPassphrase && details.networkPassphrase !== networkPassphrase) {
          throw new SignerError(
            'WRONG_NETWORK',
            NAME,
            `Freighter is on "${details.networkPassphrase}", but the transaction is for "${networkPassphrase}"`,
          );
        }
      }
      const result = check(await wallet.signTransaction(xdr, { networkPassphrase, address: active }), 'signTransaction');
      if (!result.signedTxXdr) throw new SignerError('FAILED', NAME, 'Freighter returned no signed transaction');
      return result.signedTxXdr;
    },
  };
}
