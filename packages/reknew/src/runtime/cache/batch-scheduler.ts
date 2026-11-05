import type { BatchRequestItem, BatchResponsePayload } from '../../types';

export interface BatchScheduler {
  schedule(item: BatchRequestItem): Promise<unknown>;
  flush(): Promise<void>;
}

export function createBatchScheduler(
  _fetcher: (items: BatchRequestItem[]) => Promise<BatchResponsePayload>,
  _options: { maxBatchSize?: number; delayMs?: number } = {},
): BatchScheduler {
  throw new Error('Not implemented');
}
