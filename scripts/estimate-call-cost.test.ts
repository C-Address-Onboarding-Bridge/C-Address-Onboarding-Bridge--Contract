import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Networks, StrKey, xdr, rpc } from '@stellar/stellar-sdk';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { estimateCalls } from './estimate-call-cost';

// Synthetic fixture matching the parsed SDK simulation response. No live
// RPC was called to collect this fixture.
const fixture = {
  _parsed: true,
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

test('decodes recorded testnet simulation data through the actual SDK parser', async () => {
  const recorded = JSON.parse(readFileSync(join(__dirname, 'fixtures/testnet-symbol-simulation.json'), 'utf8'));
  const result = rpc.parseRawSimulation({ id: '1', ...recorded.response.result });
  const rows = await estimateCalls({
    rpcUrl: recorded.provenance.endpoint,
    networkPassphrase: Networks.TESTNET,
    contractId: recorded.provenance.contractId,
    calls: [{ method: 'symbol', args: [] }],
  }, { simulateTransaction: async () => result });
  assert.equal(rows[0].resourceFeeStroops, '6151');
  assert.equal(rows[0].minimumTotalFeeStroops, '6251');
  assert.ok(rows[0].instructions! > 0);
  assert.equal(rows[0].readOnlyKeys!.length, 1);
  assert.deepEqual(rows[0].readWriteKeys, []);
  assert.equal(rows[0].error, undefined);
});
