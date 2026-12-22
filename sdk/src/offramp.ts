/**
 * @fileoverview Off-ramp and on-ramp integration helpers.
 *
 * {@link OffRampIntegration} builds widget URLs for MoonPay, Transak, Ramp
 * Network, and Banxa so users can buy or sell crypto directly to/from a
 * Stellar C-address or G-address.  It also provides CEX deposit memo helpers
 * for routing centralized-exchange withdrawals through the bridge.
 *
 * @module offramp
 */

import {
  OffRampConfig,
  OffRampProvider,
  OnRampUrlParams,
  OffRampUrlParams,
  ProviderConfig,
  ProviderComparison,
} from './types';
import { assertAccountAddress, assertContractAddress } from './validate';
import { cexDepositMemo, decodeCexDepositMemo, type FittedMemo } from './memo';

/**
 * Sign a MoonPay widget URL server-side.
 *
 * MoonPay requires any URL that pre-fills `walletAddress` to carry a
 * `signature` query parameter: the HMAC-SHA256 of the URL's query string,
 * keyed by your MoonPay secret key.
 *
 * **SECURITY:** the `secretKey` must never be shipped to browsers or embedded
 * in client bundles.  Call this helper only from a trusted server (or a
 * serverless function) and hand the resulting signed URL to the client.
 *
 * @param url       - The unsigned widget URL (with or without a `signature`).
 * @param secretKey - Your MoonPay secret key. Server-side only.
 *
 * @returns The URL with a `signature` query parameter appended.
 *
 * @example
 * ```ts
 * // server-side only
 * const signed = signUrl(unsignedUrl, process.env.MOONPAY_SECRET_KEY!);
 * ```
 */
export async function signUrl(url: string, secretKey: string): Promise<string> {
  const queryIndex = url.indexOf('?');
  const query = queryIndex === -1 ? '' : url.slice(queryIndex + 1);

  // Use WebCrypto SubtleCrypto — available in browsers and Node.js ≥18.
  // Accessing via globalThis.crypto keeps the import browser-safe (no Node
  // built-in 'crypto' module reference in this bundle entry point).
  const subtle = (globalThis as any).crypto.subtle as {
    importKey: (...args: any[]) => Promise<any>;
    sign: (...args: any[]) => Promise<ArrayBuffer>;
  };
  const enc = new TextEncoder();
  const key = await subtle.importKey(
    'raw',
    enc.encode(secretKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const rawSig = await subtle.sign('HMAC', key, enc.encode(query));
  // Base64-encode the raw HMAC bytes
  const base64 = btoa(String.fromCharCode(...new Uint8Array(rawSig)));
  const separator = queryIndex === -1 ? '?' : '&';
  return `${url}${separator}signature=${encodeURIComponent(base64)}`;
}

/**
 * Builds on-ramp and off-ramp widget URLs for multiple fiat-to-crypto
 * (and crypto-to-fiat) providers, and provides CEX deposit memo helpers.
 *
 * Construct once with your API keys and reuse across the application.
 * All URL-building methods are synchronous — no network call is made.
 *
 * Supported providers: **MoonPay**, **Transak**, **Ramp Network**, **Banxa**.
 *
 * @example
 * ```ts
 * import { OffRampIntegration } from '@stellar/c-address-onboarding-bridge-sdk';
 *
 * const offramp = new OffRampIntegration({
 *   moonpayApiKey: process.env.MOONPAY_KEY,
 *   transakApiKey: process.env.TRANSAK_KEY,
 *   testMode: process.env.NODE_ENV !== 'production',
 * });
 *
 * // On-ramp: user pays $100 USD, receives XLM at their C-address
 * const url = offramp.getOnRampUrl({
 *   provider: 'moonpay',
 *   amount: '100',
 *   fiatCurrency: 'USD',
 *   asset: 'XLM',
 *   cAddress: 'CC...',
 * });
 * window.open(url);
 * ```
 */
export class OffRampIntegration {
  private config: OffRampConfig;

  /**
   * Create a new OffRampIntegration instance.
   *
   * @param config - API keys for the providers you intend to use, and an
   *                 optional `testMode` flag to route traffic to sandbox URLs.
   */
  constructor(config: OffRampConfig) {
    this.config = config;
  }

  /**
   * Build a widget URL for purchasing crypto with fiat (on-ramp).
   *
   * Redirects the user to the selected provider's checkout page where they pay
   * with a credit card or bank transfer and receive `params.asset` at
   * `params.cAddress` on Stellar.
   *
   * When `params.signer` is provided it is invoked with the built URL so the
   * caller can attach a server-side signature (see {@link signUrl}).  This is
   * required for MoonPay URLs that pre-fill `walletAddress`.
   *
   * @param params - Provider, fiat amount, fiat currency, crypto asset,
   *                 destination C-address, and an optional `signer` callback.
   *
   * @returns A fully-formed URL string ready for `window.open()` or a webview.
   *
   * @throws {Error} If `params.provider` is not one of the supported values.
   *
   * @example
   * ```ts
   * const url = offramp.getOnRampUrl({
   *   provider: 'transak',
   *   amount: '50',
   *   fiatCurrency: 'EUR',
   *   asset: 'USDC',
   *   cAddress: 'CC...',
   * });
   * ```
   */
  getOnRampUrl(params: OnRampUrlParams): string {
    assertContractAddress(params.cAddress, 'cAddress');
    let url: string;
    switch (params.provider) {
      case 'moonpay':
        url = this.getMoonpayOnRampUrl(params);
        break;
      case 'transak':
        url = this.getTransakOnRampUrl(params);
        break;
      case 'ramp':
        url = this.getRampOnRampUrl(params);
        break;
      case 'banxa':
        url = this.getBanxaOnRampUrl(params);
        break;
      default:
        throw new Error(`Unsupported provider: ${params.provider}`);
    }
    return params.signer ? params.signer(url) : url;
  }

  /**
   * Build a widget URL for selling crypto for fiat (off-ramp).
   *
   * Redirects the user to the selected provider's sell page where they send
   * `params.asset` from `params.gAddress` and receive fiat currency.
   *
   * @param params - Provider, crypto amount, crypto asset, fiat currency, and
   *                 source G-address.
   *
   * @returns A fully-formed URL string.
   *
   * @throws {Error} If `params.provider` is not one of the supported values.
   *
   * @example
   * ```ts
   * const url = offramp.getOffRampUrl({
   *   provider: 'moonpay',
   *   amount: '10',
   *   asset: 'XLM',
   *   fiatCurrency: 'USD',
   *   gAddress: 'G...',
   * });
   * ```
   */
  getOffRampUrl(params: OffRampUrlParams): string {
    assertAccountAddress(params.gAddress, 'gAddress');
    // Same validation compareProviders() applies to its amount argument.
    if (
      typeof params.amount !== 'string' ||
      !/^\d+(\.\d+)?$/.test(params.amount) ||
      parseFloat(params.amount) <= 0
    ) {
      throw new Error(
        'amount must be a well-formed positive numeric string, got: ' + JSON.stringify(params.amount),
      );
    }
    switch (params.provider) {
      case 'moonpay':
        return this.getMoonpayOffRampUrl(params);
      case 'transak':
        return this.getTransakOffRampUrl(params);
      case 'ramp':
        return this.getRampOffRampUrl(params);
      case 'banxa':
        return this.getBanxaOffRampUrl(params);
      default:
        throw new Error(`Unsupported provider: ${params.provider}`);
    }
  }

  /**
   * Get the static capability configuration for a provider.
   *
   * Returns supported assets, fiat currencies, countries, amount limits, fee
   * percentage, and test-mode availability.  Useful for rendering provider
   * selection UI or filtering by user's country and preferred currency.
   *
   * @param provider - The provider to look up.
   *
   * @returns A {@link ProviderConfig} object with the provider's capabilities.
   *
   * @example
   * ```ts
   * const config = offramp.getProviderConfig('moonpay');
   * console.log(config.supportedCountries); // ['US', 'GB', ...]
   * console.log(config.feePercentage);      // '4.5'
   * ```
   */
  getProviderConfig(provider: OffRampProvider): ProviderConfig {
    const configs: Record<OffRampProvider, ProviderConfig> = {
      moonpay: {
        provider: 'moonpay',
        supportedAssets: ['XLM', 'USDC', 'ETH', 'BTC'],
        supportedFiatCurrencies: [
          'USD', 'EUR', 'GBP', 'AUD', 'CAD', 'CHF', 'SGD', 'HKD', 'JPY',
        ],
        supportedCountries: [
          'US', 'GB', 'DE', 'FR', 'IT', 'ES', 'NL', 'BE', 'AT', 'CH',
          'SE', 'NO', 'DK', 'FI', 'PL', 'AU', 'NZ', 'CA', 'SG', 'HK',
          'JP', 'KR', 'BR', 'MX',
        ],
        minAmount: '20',
        maxAmount: '50000',
        feePercentage: '4.5',
        testModeAvailable: true,
      },
      transak: {
        provider: 'transak',
        supportedAssets: ['XLM', 'USDC', 'ETH', 'BTC', 'MATIC', 'SOL'],
        supportedFiatCurrencies: [
          'USD', 'EUR', 'GBP', 'AUD', 'CAD', 'INR', 'MXN', 'BRL',
        ],
        supportedCountries: [
          'US', 'GB', 'DE', 'FR', 'IT', 'ES', 'NL', 'AT', 'CH', 'SE',
          'AU', 'CA', 'IN', 'MX', 'BR', 'SG', 'HK', 'AE', 'SA',
        ],
        minAmount: '25',
        maxAmount: '100000',
        feePercentage: '3.9',
        testModeAvailable: true,
      },
      ramp: {
        provider: 'ramp',
        supportedAssets: ['XLM', 'USDC', 'ETH', 'BTC', 'DAI', 'USDT'],
        supportedFiatCurrencies: [
          'USD', 'EUR', 'GBP', 'SEK', 'NOK', 'DKK', 'CHF', 'PLN', 'CZK',
        ],
        supportedCountries: [
          'US', 'GB', 'DE', 'FR', 'IT', 'ES', 'NL', 'BE', 'AT', 'CH',
          'SE', 'NO', 'DK', 'FI', 'PL', 'CZ', 'SK', 'HU', 'RO',
        ],
        minAmount: '15',
        maxAmount: '20000',
        feePercentage: '2.9',
        testModeAvailable: false,
      },
      banxa: {
        provider: 'banxa',
        supportedAssets: ['XLM', 'USDC', 'ETH', 'BTC', 'ADA', 'DOGE'],
        supportedFiatCurrencies: [
          'USD', 'EUR', 'GBP', 'AUD', 'CAD', 'NZD', 'SGD', 'ZAR',
        ],
        supportedCountries: [
          'US', 'GB', 'DE', 'FR', 'AU', 'NZ', 'CA', 'SG', 'ZA', 'NL',
          'BE', 'AT', 'IT', 'ES', 'IE',
        ],
        minAmount: '10',
        maxAmount: '75000',
        feePercentage: '3.5',
        testModeAvailable: false,
      },
    };

    return configs[provider];
  }

  /**
   * Compare all providers for a given transaction and return fee/settlement data.
   *
   * Filters to providers that support both `asset` and `fiatCurrency` and whose
   * `minAmount`/`maxAmount` limits include `amount`, then calculates the fee
   * amount, net amount, and approximate settlement time for each.  Useful for
   * rendering a "best rate" comparison UI.
   *
   * @param amount       - Gross fiat amount as a decimal string (e.g. `'100'`).
   * @param asset        - Crypto asset code (e.g. `'XLM'`, `'USDC'`).
   * @param fiatCurrency - ISO 4217 fiat currency code (default `'USD'`).
   *
   * @returns A partial record mapping each supported provider to a
   *          {@link ProviderComparison} object.  Providers that do not support
   *          the asset or currency, or whose amount limits exclude `amount`,
   *          are omitted.
   *
   * @example
   * ```ts
   * const results = offramp.compareProviders('100', 'XLM', 'USD');
   * // { moonpay: { feeAmount: '4.50', netAmount: '95.50', settlementTime: 2 }, ... }
   * ```
   */
  compareProviders(
    amount: string,
    asset: string,
    fiatCurrency: string = 'USD',
  ): Partial<Record<OffRampProvider, ProviderComparison>> {
    // Validate amount is a well-formed positive numeric string
    if (typeof amount !== 'string' || !/^\d+(\.\d+)?$/.test(amount) || parseFloat(amount) <= 0) {
      throw new Error('amount must be a well-formed positive numeric string, got: ' + JSON.stringify(amount));
    }
    const amountNum = parseFloat(amount);
    const result: Partial<Record<OffRampProvider, ProviderComparison>> = {};

    const providers: OffRampProvider[] = ['moonpay', 'transak', 'ramp', 'banxa'];

    for (const provider of providers) {
      const config = this.getProviderConfig(provider);

      // Check if provider supports this asset
      if (!config.supportedAssets.includes(asset)) {
        continue;
      }

      // Check if provider supports this fiat currency
      if (!config.supportedFiatCurrencies.includes(fiatCurrency)) {
        continue;
      }

      // Skip providers whose amount limits exclude this amount (bounds inclusive)
      if (amountNum < parseFloat(config.minAmount) || amountNum > parseFloat(config.maxAmount)) {
        continue;
      }

      // Calculate fees
      const feePercentage = parseFloat(config.feePercentage);
      const feeAmount = (amountNum * feePercentage) / 100;
      const netAmount = amountNum - feeAmount;

      // Settlement times vary by provider and method
      const settlementTimes: Record<OffRampProvider, number> = {
        moonpay: 2,
        transak: 3,
        ramp: 1,
        banxa: 4,
      };

      result[provider] = {
        feeAmount: feeAmount.toFixed(2),
        feePercentage: config.feePercentage,
        netAmount: netAmount.toFixed(2),
        settlementTime: settlementTimes[provider],
      };
    }

    return result;
  }

  private getMoonpayOnRampUrl(params: OnRampUrlParams): string {
    const baseUrl = this.config.testMode
      ? 'https://buy-staging.moonpay.com'
      : 'https://buy.moonpay.com';

    const url = new URL(baseUrl);
    url.searchParams.set('apiKey', this.config.moonpayApiKey || '');
    url.searchParams.set('currencyCode', params.asset);
    url.searchParams.set('baseCurrencyAmount', params.amount);
    url.searchParams.set('baseCurrencyCode', params.fiatCurrency);
    url.searchParams.set('walletAddress', params.cAddress);
    url.searchParams.set('showWalletAddressForm', 'false');

    return url.toString();
  }

  private getMoonpayOffRampUrl(params: OffRampUrlParams): string {
    const baseUrl = this.config.testMode
      ? 'https://sell-staging.moonpay.com'
      : 'https://sell.moonpay.com';

    const url = new URL(baseUrl);
    url.searchParams.set('apiKey', this.config.moonpayApiKey || '');
    url.searchParams.set('cryptoCurrencyCode', params.asset);
    // MoonPay's sell widget takes the crypto amount to sell as
    // baseCurrencyAmount (unlike its buy widget, where baseCurrencyAmount is
    // the fiat amount) — see issue #1170.
    url.searchParams.set('baseCurrencyAmount', params.amount);
    url.searchParams.set('baseCurrencyCode', params.fiatCurrency);
    url.searchParams.set('walletAddress', params.gAddress);
    url.searchParams.set('refundWalletAddress', params.gAddress);

    return url.toString();
  }

  /**
   * @deprecated Use getOnRampUrl() instead
   * Generate a Moonpay purchase URL to fund a C-address via credit card.
   */
  getMoonpayUrl(params: {
    targetCAddress: string;
    amount: string;
    currency: string;
    assetCode?: string;
  }): string {
    return this.getMoonpayOnRampUrl({
      provider: 'moonpay',
      amount: params.amount,
      asset: params.assetCode || 'XLM',
      fiatCurrency: params.currency,
      cAddress: params.targetCAddress,
    });
  }

  private getTransakOnRampUrl(params: OnRampUrlParams): string {
    const baseUrl = this.config.testMode
      ? 'https://global-staging.transak.com'
      : 'https://global.transak.com';

    const url = new URL(baseUrl);
    url.searchParams.set('apiKey', this.config.transakApiKey || '');
    url.searchParams.set('defaultCryptoCurrency', params.asset);
    url.searchParams.set('walletAddress', params.cAddress);
    url.searchParams.set('defaultFiatAmount', params.amount);
    url.searchParams.set('fiatCurrency', params.fiatCurrency);
    url.searchParams.set('network', 'stellar');

    return url.toString();
  }

  private getTransakOffRampUrl(params: OffRampUrlParams): string {
    const baseUrl = this.config.testMode
      ? 'https://global-staging.transak.com'
      : 'https://global.transak.com';

    const url = new URL(baseUrl);
    url.searchParams.set('apiKey', this.config.transakApiKey || '');
    url.searchParams.set('defaultCryptoCurrency', params.asset);
    // Transak's sell flow takes the crypto amount as defaultCryptoAmount,
    // mirroring defaultFiatAmount on the buy side — see issue #1170.
    url.searchParams.set('defaultCryptoAmount', params.amount);
    url.searchParams.set('walletAddress', params.gAddress);
    url.searchParams.set('fiatCurrency', params.fiatCurrency);
    url.searchParams.set('network', 'stellar');
    url.searchParams.set('isSellMode', 'true');

    return url.toString();
  }

  /**
   * @deprecated Use getOnRampUrl() instead
   * Generate a Transak purchase URL to fund a C-address via credit card.
   */
  getTransakUrl(params: {
    targetCAddress: string;
    amount: string;
    currency: string;
    fiatCurrency?: string;
  }): string {
    return this.getTransakOnRampUrl({
      provider: 'transak',
      amount: params.amount,
      asset: params.currency || 'XLM',
      fiatCurrency: params.fiatCurrency || 'USD',
      cAddress: params.targetCAddress,
    });
  }

  private getRampOnRampUrl(params: OnRampUrlParams): string {
    const baseUrl = 'https://buy.ramp.network';

    const url = new URL(baseUrl);
    url.searchParams.set('userAddress', params.cAddress);
    url.searchParams.set('assetCode', `${params.asset}_stellar`);
    url.searchParams.set('fiatCurrency', params.fiatCurrency);
    url.searchParams.set('fiatAmount', params.amount);
    if (this.config.rampApiKey) {
      url.searchParams.set('hostApiKey', this.config.rampApiKey);
    }

    return url.toString();
  }

  private getRampOffRampUrl(params: OffRampUrlParams): string {
    const baseUrl = 'https://sell.ramp.network';

    const url = new URL(baseUrl);
    url.searchParams.set('userAddress', params.gAddress);
    url.searchParams.set('assetCode', `${params.asset}_stellar`);
    url.searchParams.set('fiatCurrency', params.fiatCurrency);
    // Ramp's sell widget takes the crypto amount to sell as swapAmount —
    // see issue #1170.
    url.searchParams.set('swapAmount', params.amount);
    if (this.config.rampApiKey) {
      url.searchParams.set('hostApiKey', this.config.rampApiKey);
    }

    return url.toString();
  }

  private getBanxaOnRampUrl(params: OnRampUrlParams): string {
    const baseUrl = 'https://app.banxa.com';

    const url = new URL(baseUrl);
    url.searchParams.set('walletAddress', params.cAddress);
    url.searchParams.set('blockchain', 'stellar');
    url.searchParams.set('cryptoCurrency', params.asset);
    url.searchParams.set('fiatType', params.fiatCurrency);
    url.searchParams.set('fiatAmount', params.amount);
    if (this.config.banxaApiKey) {
      url.searchParams.set('apiKey', this.config.banxaApiKey);
    }

    return url.toString();
  }

  private getBanxaOffRampUrl(params: OffRampUrlParams): string {
    const baseUrl = 'https://app.banxa.com';

    const url = new URL(baseUrl);
    url.searchParams.set('walletAddress', params.gAddress);
    url.searchParams.set('blockchain', 'stellar');
    url.searchParams.set('cryptoCurrency', params.asset);
    url.searchParams.set('fiatType', params.fiatCurrency);
    // Banxa's sell flow takes the crypto amount as coinAmount, mirroring
    // fiatAmount on the buy side — see issue #1170.
    url.searchParams.set('coinAmount', params.amount);
    url.searchParams.set('isSellMode', 'true');
    if (this.config.banxaApiKey) {
      url.searchParams.set('apiKey', this.config.banxaApiKey);
    }

    return url.toString();
  }

  /**
   * Generate a Stellar memo that encodes a target C-address for CEX routing.
   *
   * When a user withdraws from a centralized exchange to the bridge's G-address,
   * they must include this memo so the bridge can identify the intended
   * destination C-address.
   *
   * Memo format: `"bridge:<targetCAddress>"`
   *
   * @deprecated The result is 63 bytes, and a Stellar text memo holds at most
   * 28, so no exchange can send it as a memo. Use
   * {@link OffRampIntegration.generateCEXDepositHashMemo}, which carries the
   * C-address in a 32-byte hash memo, and `fitMemo` for any other memo.
   *
   * @param targetCAddress - The C-address that should receive the bridged funds.
   *
   * @returns A memo string in the format `"bridge:<targetCAddress>"`.
   *
   * @example
   * ```ts
   * const memo = offramp.generateCEXDepositMemo('CC...');
   * // → 'bridge:CC...'
   * // User pastes this into their CEX withdrawal memo field
   * ```
   */
  generateCEXDepositMemo(targetCAddress: string): string {
    return `bridge:${targetCAddress}`;
  }

  /**
   * Decode a CEX deposit memo to extract the target C-address.
   *
   * Use this on the bridge relayer side when a Stellar payment arrives with a
   * memo to determine which C-address should receive the funds.
   *
   * @param memo - The raw memo string from the incoming Stellar payment.
   *
   * @returns The extracted C-address string, or `null` if the memo is not a
   *          valid bridge memo (i.e. does not start with `"bridge:"`).
   *
   * @example
   * ```ts
   * const target = offramp.decodeCEXDepositMemo('bridge:CC...');
   * // → 'CC...'
   *
   * const invalid = offramp.decodeCEXDepositMemo('some-other-memo');
   * // → null
   * ```
   */
  decodeCEXDepositMemo(memo: string): string | null {
    if (!memo.startsWith('bridge:')) {
      return null;
    }
    return memo.slice('bridge:'.length);
  }

  /**
   * The memo a CEX withdrawal must carry to fund `targetCAddress`: a `hash`
   * memo holding the C-address's 32-byte contract id (#1292). Unlike
   * {@link OffRampIntegration.generateCEXDepositMemo}, it always fits.
   *
   * Pass `memo.value` (64 hex characters) to the exchange as a **hash** memo,
   * or `toStellarMemo(memo)` to a `TransactionBuilder`.
   *
   * @throws {MemoError} If `targetCAddress` is not a valid C-address.
   *
   * @example
   * ```ts
   * const memo = offramp.generateCEXDepositHashMemo('CC...');
   * // → { type: 'hash', value: '3f1c…' }
   * ```
   */
  generateCEXDepositHashMemo(targetCAddress: string): FittedMemo {
    return cexDepositMemo(targetCAddress);
  }

  /**
   * The C-address an incoming payment's memo routes to, or `null` when it is
   * not a {@link OffRampIntegration.generateCEXDepositHashMemo} memo.
   * Accepts a {@link FittedMemo} or the stellar-sdk `Memo` of a transaction.
   */
  decodeCEXDepositHashMemo(memo: Parameters<typeof decodeCexDepositMemo>[0]): string | null {
    return decodeCexDepositMemo(memo);
  }
}
