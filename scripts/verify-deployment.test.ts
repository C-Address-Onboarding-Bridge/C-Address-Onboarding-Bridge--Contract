import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type ContractQueryClient,
  diffDeployment,
  readLiveDeployment,
  type DeploymentVerificationConfig,
} from './verify-deployment';

const config: DeploymentVerificationConfig = {
  network: 'testnet',
  rpcUrl: 'https://example.invalid',
  networkPassphrase: 'Test SDF Network ; September 2015',
  contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
  adminPublicKey: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
  feeCollectorPublicKey: 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBY6Q',
  feeBps: 50,
  assets: ['CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'],
  relayers: ['GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'],
  limits: { minimumAmount: '100', maxWithdrawPerTx: '500', maxWithdrawPerWindow: '1000', relayerThreshold: 1, assetMinimumAmounts: { CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM: '250' } },
};

describe('verify-deployment', () => {
  it('reads configured query values from a mocked client and reports no differences', async () => {
    const values: Record<string, unknown> = {
      query_admin: config.adminPublicKey,
      query_fee_collector: config.feeCollectorPublicKey,
      query_fee_bps: 50,
      query_minimum_amount: 100n,
      query_max_withdraw_per_tx: 500n,
      query_max_withdraw_per_window: 1000n,
      query_relayer_threshold: 1,
      query_is_asset_whitelisted: true,
      query_is_relayer: true,
      query_asset_minimum_amount: 250n,
    };
    const client: ContractQueryClient = { query: async (method) => values[method] };
    const live = await readLiveDeployment(client, config);
    assert.deepEqual(diffDeployment(config, live), []);
  });

  it('produces a readable diff for mismatched fee and membership configuration', async () => {
    const client: ContractQueryClient = {
      query: async (method) => ({
        query_admin: config.adminPublicKey,
        query_fee_collector: config.feeCollectorPublicKey,
        query_fee_bps: 75,
        query_minimum_amount: 100n,
        query_max_withdraw_per_tx: 500n,
        query_max_withdraw_per_window: 1000n,
        query_relayer_threshold: 1,
        query_is_asset_whitelisted: false,
        query_is_relayer: true,
        query_asset_minimum_amount: 250n,
      })[method],
    };
    const diffs = diffDeployment(config, await readLiveDeployment(client, config));
    assert.deepEqual(diffs, [
      'fee bps: expected 50, on-chain 75',
      `asset ${config.assets![0]} whitelisted: expected true, on-chain false`,
    ]);
  });
});
