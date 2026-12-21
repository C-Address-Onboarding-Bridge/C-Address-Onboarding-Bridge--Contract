import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Networks, StrKey, xdr } from '@stellar/stellar-sdk';
import { estimateCalls } from './estimate-call-cost';

// Synthetic fixture matching the parsed SDK simulation response. No live
// RPC was called to collect this fixture.
const fixture = {
  id: 'fixture', latestLedger: 100, events: [],
  result: { auth: [], retval: xdr.ScVal.scvVoid() },
  minResourceFee: '9007199254740993',
  transactionData: { build: () => ({ resources: () => ({
    instructions: () => 12345,
    footprint: () => ({ readOnly: () => [], readWrite: () => [] }),
  }) }) },
};

test('reports precise resource fees and isolates failed calls', async () => {
  const config = {
    rpcUrl: 'https://example.invalid', networkPassphrase: Networks.TESTNET,
    contractId: StrKey.encodeContract(Buffer.alloc(32)),
    calls: [{ method: 'pause', args: [{ value: null }] }, { method: 'unpause', args: [{ value: null }] }],
  };
  let count = 0;
  const server = { simulateTransaction: async () => count++ === 0 ? fixture : { error: 'fixture failure' } };
  const rows = await estimateCalls(config, server as any);
  assert.equal(rows[0].instructions, 12345);
  assert.equal(rows[0].minimumTotalFeeStroops, '9007199254741093');
  assert.deepEqual(rows[0].readOnlyKeys, []);
  assert.equal(rows[1].error, 'fixture failure');
  assert.equal(rows[1].resourceFeeStroops, undefined);
});
