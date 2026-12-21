import { Contract, rpc } from '@stellar/stellar-sdk';
import { buildSimulationTx, TypedArg } from '../sdk/src/encoding';

export interface CallConfig {
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  calls: { method: string; args: TypedArg[] }[];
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
  if (!Array.isArray(config.calls) || config.calls.length === 0 || config.calls.length > 100) {
    throw new Error('calls must contain between 1 and 100 representative invocations');
  }
  const contract = new Contract(config.contractId);
  const rows: CallEstimate[] = [];
  for (const call of config.calls) {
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
