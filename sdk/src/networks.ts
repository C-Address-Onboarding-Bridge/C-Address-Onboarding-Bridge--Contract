/**
 * Network presets (#1290): RPC URL, network passphrase and Horizon URL for
 * each public Stellar network, so integrators stop copying them by hand.
 *
 * @example
 * ```ts
 * const sdk = new OnboardingBridgeSDK({ network: 'testnet', contractId: 'CA...' });
 *
 * // Your own RPC provider, same network:
 * const sdk = new OnboardingBridgeSDK({ network: 'mainnet', rpcUrl: 'https://rpc.example.com', contractId: 'CA...' });
 * ```
 */
import { Networks } from '@stellar/stellar-sdk';
import type { BridgeConfig } from './types';

/** Connection details for one Stellar network. */
export interface NetworkPreset {
  /** Preset name. */
  readonly name: NetworkName;
  /** Soroban RPC endpoint. */
  readonly rpcUrl: string;
  /** Network passphrase transactions are signed for. */
  readonly networkPassphrase: string;
  /** Horizon endpoint. */
  readonly horizonUrl: string;
  /** Friendbot (test networks only). */
  readonly friendbotUrl?: string;
}

/** The names {@link NETWORKS} accepts. */
export type NetworkName = 'testnet' | 'mainnet' | 'futurenet';

/**
 * Built-in presets.
 *
 * - **testnet** and **futurenet** use SDF's public RPC and Horizon.
 * - **mainnet** uses `https://mainnet.sorobanrpc.com`, the endpoint this repo's
 *   mainnet deploy config uses. SDF does not run a public mainnet RPC, so for
 *   production pass your provider's `rpcUrl` with the preset.
 */
export const NETWORKS: Readonly<Record<NetworkName, NetworkPreset>> = Object.freeze({
  testnet: Object.freeze({
    name: 'testnet' as const,
    rpcUrl: 'https://soroban-testnet.stellar.org',
    networkPassphrase: Networks.TESTNET,
    horizonUrl: 'https://horizon-testnet.stellar.org',
    friendbotUrl: 'https://friendbot.stellar.org',
  }),
  mainnet: Object.freeze({
    name: 'mainnet' as const,
    rpcUrl: 'https://mainnet.sorobanrpc.com',
    networkPassphrase: Networks.PUBLIC,
    horizonUrl: 'https://horizon.stellar.org',
  }),
  futurenet: Object.freeze({
    name: 'futurenet' as const,
    rpcUrl: 'https://rpc-futurenet.stellar.org',
    networkPassphrase: Networks.FUTURENET,
    horizonUrl: 'https://horizon-futurenet.stellar.org',
    friendbotUrl: 'https://friendbot-futurenet.stellar.org',
  }),
});

/** Thrown for a preset name that is not in {@link NETWORKS}, or a conflicting override. */
export class NetworkConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkConfigError';
    Object.setPrototypeOf(this, NetworkConfigError.prototype);
  }
}

/** Fields of a preset a caller may override. */
export type NetworkOverrides = Partial<Pick<NetworkPreset, 'rpcUrl' | 'horizonUrl' | 'friendbotUrl' | 'networkPassphrase'>>;

/**
 * The preset called `name`, with any `overrides` applied.
 *
 * @throws {NetworkConfigError} For an unknown name, or a `networkPassphrase`
 *   override that differs from the preset's (that would be another network).
 */
export function getNetwork(name: string, overrides: NetworkOverrides = {}): NetworkPreset {
  if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(NETWORKS, name)) {
    throw new NetworkConfigError(
      `Unknown network "${String(name)}". Use one of: ${Object.keys(NETWORKS).join(', ')}; ` +
        'or pass rpcUrl and networkPassphrase instead of network.',
    );
  }
  const preset = NETWORKS[name as NetworkName];
  if (overrides.networkPassphrase !== undefined && overrides.networkPassphrase !== preset.networkPassphrase) {
    throw new NetworkConfigError(
      `networkPassphrase "${overrides.networkPassphrase}" does not match the ${preset.name} preset ` +
        `("${preset.networkPassphrase}"). Drop network to use a custom network.`,
    );
  }
  const defined = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
  return Object.freeze({ ...preset, ...defined });
}

/**
 * SDK configuration that names a preset instead of spelling out the
 * connection. `rpcUrl` (and a matching `networkPassphrase`) may still be
 * given to override the preset.
 */
export type NetworkBridgeConfig = Omit<BridgeConfig, 'rpcUrl' | 'networkPassphrase'> & {
  network: NetworkName;
  rpcUrl?: string;
  networkPassphrase?: string;
};

/** Turn a preset-based config into a full {@link BridgeConfig}. @internal */
export function resolveBridgeConfig(config: BridgeConfig | NetworkBridgeConfig): BridgeConfig {
  if (config === null || typeof config !== 'object') {
    throw new NetworkConfigError('SDK config must be an object');
  }
  if (!('network' in config) || config.network === undefined) return config as BridgeConfig;
  const { network, ...rest } = config;
  const preset = getNetwork(network, { rpcUrl: rest.rpcUrl, networkPassphrase: rest.networkPassphrase });
  return { ...rest, rpcUrl: preset.rpcUrl, networkPassphrase: preset.networkPassphrase };
}
