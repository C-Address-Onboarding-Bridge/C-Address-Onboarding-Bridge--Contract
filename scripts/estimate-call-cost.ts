import { Contract, rpc } from '@stellar/stellar-sdk';
import { buildSimulationTx, TypedArg } from '../sdk/src/encoding';

export interface CallConfig {
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  calls?: { method: string; args: TypedArg[] }[];
  representative?: { source: string; target: string; asset: string; amount: string; feeBps: number };
}

/** Real addresses/amounts are supplied by the operator; no fixture balances are assumed. */
export function representativeCalls(input: NonNullable<CallConfig['representative']>): NonNullable<CallConfig['calls']> {
  const source = { value: input.source, type: 'address' };
  const target = { value: input.target, type: 'address' };
  const asset = { value: input.asset, type: 'address' };
  const amount = { value: input.amount, type: 'i128' };
  const none = { value: null };
  return [
    { method: 'fund_c_address', args: [source, target, asset, amount, none, none] },
    { method: 'batch_fund_c_address', args: [source, { value: [target, target] }, { value: [amount, amount] }, asset, none, none] },
    { method: 'set_fee_bps', args: [{ value: input.feeBps, type: 'u32' }, none] },
    { method: 'pause', args: [none] },
    { method: 'add_asset', args: [asset, none] },
  ];
}

export interface CallEstimate {
  method: string;
  instructions?: number;
  readOnlyKeys?: string[];
  readWriteKeys?: string[];
  resourceFeeStroops?: string;
  minimumTotalFeeStroops?: string;
  error?: string;
}

/** Only simulation is performed: no signing, assembly or submission. */
export async function estimateCalls(
  config: CallConfig,
  server: Pick<rpc.Server, 'simulateTransaction'> = new rpc.Server(config.rpcUrl),
): Promise<CallEstimate[]> {
  const calls = config.calls ?? (config.representative ? representativeCalls(config.representative) : []);
  if (!Array.isArray(calls) || calls.length === 0 || calls.length > 100) {
    throw new Error('calls must contain between 1 and 100 representative invocations');
  }
  const contract = new Contract(config.contractId);
  const rows: CallEstimate[] = [];
  for (const call of calls) {
    try {
      const tx = buildSimulationTx(contract, call.method, call.args, config.networkPassphrase, 30);
      const result = await server.simulateTransaction(tx);
      if (!rpc.Api.isSimulationSuccess(result)) {
        rows.push({ method: call.method, error: 'error' in result ? String(result.error) : 'Simulation incomplete' });
        continue;
      }
      if ('restorePreamble' in result && result.restorePreamble) {
        rows.push({ method: call.method, error: 'Storage restoration required before estimating this call' });
        continue;
      }
      const resources = result.transactionData.build().resources();
      rows.push({
        method: call.method,
        instructions: resources.instructions(),
        readOnlyKeys: resources.footprint().readOnly().map(key => key.toXDR('base64')),
        readWriteKeys: resources.footprint().readWrite().map(key => key.toXDR('base64')),
        resourceFeeStroops: result.minResourceFee,
        minimumTotalFeeStroops: (BigInt(result.minResourceFee) + 100n).toString(),
      });
    } catch {
      rows.push({ method: call.method, error: 'Unable to simulate call; check arguments, contract state and RPC availability' });
    }
  }
  return rows;
}
