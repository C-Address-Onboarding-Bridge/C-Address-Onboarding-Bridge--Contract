/**
 * Chunk bookkeeping for {@link OnboardingBridgeSDK.batchFundCAddresses} (#1291).
 *
 * A batch larger than {@link BATCH_TX_LIMIT} is sent as one transaction per
 * chunk. These helpers describe each chunk to the progress callback and tell
 * a caller, after a partial failure, exactly which chunks went through and
 * which recipients still need funding. The chunk size is always
 * {@link BATCH_TX_LIMIT}, which must equal `MAX_BATCH_SIZE` in
 * `contracts/onboarding-bridge/src/lib.rs`; a test reads the contract source
 * to keep the two in step.
 */
import type { BatchChunkProgress, TransactionResult } from './types';

/** Number of chunks a batch of `total` recipients is split into. */
export function batchChunkCount(total: number, chunkSize: number): number {
  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new RangeError(`chunkSize must be a positive integer (got ${chunkSize})`);
  }
  return Math.ceil(Math.max(0, total) / chunkSize);
}

/** Outcome of a whole batch, split by chunk. */
export interface BatchChunkSummary {
  /** Indexes (0-based) of chunks that were accepted (`pending` or `success`). */
  succeeded: number[];
  /** Indexes of chunks that failed, or were never sent. */
  failed: number[];
  /**
   * The `[start, end)` recipient ranges of the failed chunks, in the order the
   * caller passed `targets` — slice `targets`/`amounts` with them to retry.
   */
  failedRanges: Array<[start: number, end: number]>;
  /** True when every chunk was accepted. */
  complete: boolean;
}

/**
 * Summarise the array returned by `batchFundCAddresses` (one result per chunk).
 *
 * @param results   - The per-chunk results, in order.
 * @param total     - The number of recipients in the original request.
 * @param chunkSize - The chunk size used: {@link BATCH_TX_LIMIT}, which matches
 *                    the contract's `MAX_BATCH_SIZE`.
 */
export function summarizeBatchChunks(
  results: TransactionResult[],
  total: number,
  chunkSize: number,
): BatchChunkSummary {
  const count = batchChunkCount(total, chunkSize);
  const succeeded: number[] = [];
  const failed: number[] = [];
  const failedRanges: Array<[number, number]> = [];
  for (let i = 0; i < count; i++) {
    const r = results[i];
    if (r && r.status !== 'failed') {
      succeeded.push(i);
    } else {
      failed.push(i);
      failedRanges.push([i * chunkSize, Math.min(total, (i + 1) * chunkSize)]);
    }
  }
  return { succeeded, failed, failedRanges, complete: failed.length === 0 };
}

/** Build the per-chunk detail passed as the progress callback's fourth argument. */
export function batchChunkProgress(
  results: TransactionResult[],
  offset: number,
  targets: string[],
  amounts: Array<string | number | bigint>,
  total: number,
  chunkSize: number,
): BatchChunkProgress {
  const index = Math.floor(offset / chunkSize);
  const sent = results.slice(0, index + 1);
  const summary = summarizeBatchChunks(sent, Math.min(total, offset + targets.length), chunkSize);
  return {
    index,
    count: batchChunkCount(total, chunkSize),
    offset,
    targets: [...targets],
    amounts: amounts.map((a) => BigInt(a)),
    result: sent[index],
    results: sent,
    succeeded: summary.succeeded,
    failed: summary.failed,
  };
}
