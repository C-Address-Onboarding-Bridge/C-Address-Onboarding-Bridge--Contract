/** #1290: network presets. */
import { Networks, StrKey } from '@stellar/stellar-sdk';
import { getNetwork, NETWORKS, NetworkConfigError, resolveBridgeConfig } from '../networks';
import { OnboardingBridgeSDK } from '../bridge';
import * as index from '../index';

const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 1));
const sdkConfig = (sdk: OnboardingBridgeSDK) => ({
  rpcUrl: (sdk as any).config.rpcUrl,
  passphrase: (sdk as any).networkPassphrase,
});

describe('NETWORKS', () => {
  it('has RPC, passphrase and Horizon for each network', () => {
    expect(Object.keys(NETWORKS)).toEqual(['testnet', 'mainnet', 'futurenet']);
    expect(NETWORKS.testnet).toMatchObject({
      rpcUrl: 'https://soroban-testnet.stellar.org',
      networkPassphrase: Networks.TESTNET,
      horizonUrl: 'https://horizon-testnet.stellar.org',
    });
    expect(NETWORKS.mainnet).toMatchObject({ networkPassphrase: Networks.PUBLIC, horizonUrl: 'https://horizon.stellar.org' });
    expect(NETWORKS.futurenet).toMatchObject({
      rpcUrl: 'https://rpc-futurenet.stellar.org',
      networkPassphrase: Networks.FUTURENET,
      horizonUrl: 'https://horizon-futurenet.stellar.org',
    });
    for (const preset of Object.values(NETWORKS)) expect(preset.rpcUrl).toMatch(/^https:\/\//);
    expect(index.NETWORKS).toBe(NETWORKS);
  });

  it('cannot be changed at runtime', () => {
    expect(Object.isFrozen(NETWORKS)).toBe(true);
    expect(Object.isFrozen(NETWORKS.testnet)).toBe(true);
  });
});

describe('getNetwork', () => {
  it('applies per-call overrides without touching the preset', () => {
    const custom = getNetwork('mainnet', { rpcUrl: 'https://rpc.example.com', horizonUrl: undefined });
    expect(custom.rpcUrl).toBe('https://rpc.example.com');
    expect(custom.horizonUrl).toBe('https://horizon.stellar.org');
    expect(NETWORKS.mainnet.rpcUrl).toBe('https://mainnet.sorobanrpc.com');
  });

  it('throws a clear error for an unknown name', () => {
    for (const bad of ['Testnet', 'public', 'devnet', '', undefined, 'toString']) {
      expect(() => getNetwork(bad as any)).toThrow(NetworkConfigError);
    }
    expect(() => getNetwork('devnet')).toThrow(
      'Unknown network "devnet". Use one of: testnet, mainnet, futurenet; or pass rpcUrl and networkPassphrase instead of network.',
    );
  });

  it('refuses a passphrase that belongs to another network', () => {
    expect(() => getNetwork('testnet', { networkPassphrase: Networks.PUBLIC })).toThrow(/does not match the testnet preset/);
    expect(getNetwork('testnet', { networkPassphrase: Networks.TESTNET }).name).toBe('testnet');
  });
});

describe('OnboardingBridgeSDK with a preset name', () => {
  it('takes rpcUrl and passphrase from the preset', () => {
    const sdk = new OnboardingBridgeSDK({ network: 'testnet', contractId: CONTRACT_ID });
    expect(sdkConfig(sdk)).toEqual({ rpcUrl: NETWORKS.testnet.rpcUrl, passphrase: Networks.TESTNET });
  });

  it('lets rpcUrl override the preset', () => {
    const sdk = new OnboardingBridgeSDK({ network: 'mainnet', rpcUrl: 'https://rpc.example.com', contractId: CONTRACT_ID, timeout: 60 });
    expect(sdkConfig(sdk)).toEqual({ rpcUrl: 'https://rpc.example.com', passphrase: Networks.PUBLIC });
    expect((sdk as any).config.timeout).toBe(60);
    expect('network' in (sdk as any).config).toBe(false);
  });

  it('throws for an unknown preset name before any network call', () => {
    expect(() => new OnboardingBridgeSDK({ network: 'mainet' as any, contractId: CONTRACT_ID })).toThrow(/Unknown network "mainet"/);
  });

  it('still accepts an explicit rpcUrl and passphrase', () => {
    const config = { contractId: CONTRACT_ID, rpcUrl: 'https://rpc.standalone.example', networkPassphrase: 'Standalone Network ; February 2017' };
    expect(resolveBridgeConfig(config)).toBe(config);
    expect(sdkConfig(new OnboardingBridgeSDK(config)).passphrase).toBe('Standalone Network ; February 2017');
  });
});
