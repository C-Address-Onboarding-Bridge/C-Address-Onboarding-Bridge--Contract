/**
 * #1291: batchFundCAddresses chunks by the contract's batch limit and reports
 * each chunk, with partial results, to onProgress.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { Account, Keypair, StrKey, Transaction } from '@stellar/stellar-sdk';
import { BATCH_TX_LIMIT, OnboardingBridgeSDK } from '../bridge';
import { batchChunkCount, summarizeBatchChunks } from '../batch';
import type { BatchChunkProgress } from '../types';

const NETWORK = 'Test SDF Network ; September 2015';
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 1));
const ASSET = StrKey.encodeContract(Buffer.alloc(32, 2));
const signer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9));

function makeSdk(provider: any): OnboardingBridgeSDK {
  const sdk = new OnboardingBridgeSDK({
    contractId: CONTRACT_ID,
    rpcUrl: 'https://soroban-testnet.stellar.org',
    networkPassphrase: NETWORK,
    retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
  } as any);
  (sdk as any).provider = provider;
  return sdk;
}

function makeProvider(sendStatus: (n: number) => string = () => 'PENDING') {
  const sent: Transaction[] = [];
  const provider = {
    getAccount: jest.fn(async () => new Account(signer.publicKey(), '100')),
    prepareTransaction: jest.fn(async (tx: Transaction) => tx),
    sendTransaction: jest.fn(async (tx: Transaction) => {
      sent.push(tx);
      return { hash: `h${sent.length}`, status: sendStatus(sent.length) };
    }),
    getTransaction: jest.fn(async () => ({ status: 'SUCCESS' })),
    simulateTransaction: jest.fn(),
  };
  return { provider, sent };
}

/** Number of (target, amount) pairs in a built batch_fund_c_address call. */
function chunkLength(tx: Transaction): number {
  const op: any = tx.operations[0];
  return op.func.invokeContract().args()[1].vec().length;
}

const targets = Array.from({ length: 250 }, (_, i) => {
  const raw = Buffer.alloc(32);
  raw.writeUInt32BE(i + 10);
  return StrKey.encodeContract(raw);
});
const amounts = targets.map((_, i) => String(1_000 + i));

describe('batch chunk size (#1291)', () => {
  it('BATCH_TX_LIMIT equals MAX_BATCH_SIZE in the contract source', () => {
    const lib = readFileSync(join(__dirname, '../../../contracts/onboarding-bridge/src/lib.rs'), 'utf8');
    const match = lib.match(/const MAX_BATCH_SIZE: u32 = (\d+);/);
    expect(match).not.toBeNull();
    expect(BATCH_TX_LIMIT).toBe(Number(match![1]));
  });

  it('batchChunkCount rounds up and refuses a bad chunk size', () => {
    expect(batchChunkCount(250, BATCH_TX_LIMIT)).toBe(3);
    expect(batchChunkCount(200, BATCH_TX_LIMIT)).toBe(2);
    expect(batchChunkCount(0, BATCH_TX_LIMIT)).toBe(0);
    expect(() => batchChunkCount(10, 0)).toThrow(RangeError);
  });
});

describe('batchFundCAddresses with 3 chunks (#1291)', () => {
  it('sends 100 + 100 + 50 and reports each chunk with its partial results', async () => {
    const { provider, sent } = makeProvider();
    const progress: Array<[number, number, string | undefined, BatchChunkProgress | undefined]> = [];

    const results = await makeSdk(provider).batchFundCAddresses(
      { source: signer.publicKey(), targets, amounts, asset: ASSET },
      signer,
      (completed, total, txHash, chunk) => progress.push([completed, total, txHash, chunk]),
    );

    expect(sent.map(chunkLength)).toEqual([100, 100, 50]);
    expect(results.map((r) => r.status)).toEqual(['pending', 'pending', 'pending']);
    expect(progress.map(([c, t, h]) => [c, t, h])).toEqual([[100, 250, 'h1'], [200, 250, 'h2'], [250, 250, 'h3']]);

    const chunks = progress.map(([, , , chunk]) => chunk!);
    expect(chunks.map((c) => [c.index, c.count, c.offset, c.targets.length])).toEqual([
      [0, 3, 0, 100],
      [1, 3, 100, 100],
      [2, 3, 200, 50],
    ]);
    // Partial results grow by one chunk per call.
    expect(chunks.map((c) => c.results.map((r) => r.hash))).toEqual([['h1'], ['h1', 'h2'], ['h1', 'h2', 'h3']]);
    expect(chunks[2].targets[0]).toBe(targets[200]);
    expect(chunks[2].amounts[49]).toBe(1_249n);
    expect(typeof chunks[1].amounts[0]).toBe('bigint');
    expect(chunks[2].succeeded).toEqual([0, 1, 2]);
    expect(chunks[2].failed).toEqual([]);
  });

  it('when the middle chunk fails, progress and the summary say which chunks succeeded', async () => {
    const { provider } = makeProvider((n) => (n === 2 ? 'ERROR' : 'PENDING'));
    const chunks: BatchChunkProgress[] = [];

    const results = await makeSdk(provider).batchFundCAddresses(
      { source: signer.publicKey(), targets, amounts, asset: ASSET },
      signer,
      (_c, _t, _h, chunk) => chunks.push(chunk!),
    );

    expect(results.map((r) => r.status)).toEqual(['pending', 'failed', 'pending']);
    expect(chunks[1].result.status).toBe('failed');
    expect(chunks[1].succeeded).toEqual([0]);
    expect(chunks[1].failed).toEqual([1]);
    expect(chunks[2].succeeded).toEqual([0, 2]);
    expect(chunks[2].failed).toEqual([1]);

    const summary = summarizeBatchChunks(results, targets.length, BATCH_TX_LIMIT);
    expect(summary).toEqual({ succeeded: [0, 2], failed: [1], failedRanges: [[100, 200]], complete: false });
    // The failed range is exactly what to resend.
    const [[start, end]] = summary.failedRanges;
    expect(targets.slice(start, end)).toEqual(chunks[1].targets);
  });

  it('with a nonce, chunks after a failure are reported as not sent', async () => {
    const { provider } = makeProvider((n) => (n === 2 ? 'ERROR' : 'PENDING'));
    const chunks: BatchChunkProgress[] = [];

    const results = await makeSdk(provider).batchFundCAddresses(
      { source: signer.publicKey(), targets, amounts, asset: ASSET, nonce: 7 },
      signer,
      (_c, _t, _h, chunk) => chunks.push(chunk!),
    );

    expect(chunks.map((c) => c.index)).toEqual([0, 1]);
    expect(summarizeBatchChunks(results, targets.length, BATCH_TX_LIMIT)).toEqual({
      succeeded: [0],
      failed: [1, 2],
      failedRanges: [[100, 200], [200, 250]],
      complete: false,
    });
  });

  it('a summary of a short results array counts the missing chunks as failed', () => {
    expect(summarizeBatchChunks([{ hash: 'h1', status: 'pending' }], 150, BATCH_TX_LIMIT)).toEqual({
      succeeded: [0],
      failed: [1],
      failedRanges: [[100, 150]],
      complete: false,
    });
  });
});
