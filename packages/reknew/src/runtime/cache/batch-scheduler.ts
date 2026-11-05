import type { BatchRequestItem, BatchResponsePayload } from '../../types';
import { canonicalJson } from './canonical-json';

export interface BatchScheduler {
  schedule(item: BatchRequestItem): Promise<unknown>;
  flush(): Promise<void>;
}

interface QueuedItem {
  item: BatchRequestItem;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

export function createBatchScheduler(
  fetcher: (items: BatchRequestItem[]) => Promise<BatchResponsePayload>,
  options: { maxBatchSize?: number; delayMs?: number } = {},
): BatchScheduler {
  const maxBatchSize = options.maxBatchSize ?? 25;
  const delayMs = options.delayMs ?? 4;
  let queue: QueuedItem[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  async function flushQueue(): Promise<void> {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }

    if (queue.length === 0) {
      return;
    }

    const currentQueue = queue;
    queue = [];

    const chunks: QueuedItem[][] = [];
    for (let i = 0; i < currentQueue.length; i += maxBatchSize) {
      chunks.push(currentQueue.slice(i, i + maxBatchSize));
    }

    await Promise.all(
      chunks.map(async (chunk) => {
        const requestItems = chunk.map((entry) => entry.item);
        try {
          const response = await fetcher(requestItems);
          const updated = response.updated ?? {};
          const notModified = new Set(response.notModified ?? []);

          for (const entry of chunk) {
            const key = `${entry.item.loaderId}:${canonicalJson(entry.item.args)}`;
            if (updated[key] !== undefined) {
              entry.resolve(updated[key]?.data);
            } else if (notModified.has(key)) {
              entry.resolve(undefined);
            } else {
              entry.resolve(undefined);
            }
          }
        } catch (error) {
          for (const entry of chunk) {
            entry.reject(error);
          }
        }
      }),
    );
  }

  function schedule(item: BatchRequestItem): Promise<unknown> {
    return new Promise((resolve, reject) => {
      queue.push({ item, resolve, reject });

      if (timer === null) {
        timer = setTimeout(() => {
          void flushQueue();
        }, delayMs);
      }
    });
  }

  return {
    schedule,
    flush: flushQueue,
  };
}
