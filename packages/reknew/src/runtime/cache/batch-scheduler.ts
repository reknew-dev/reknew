import type {
  BatchItemResult,
  BatchRequestItem,
  BatchResponsePayload,
  BatchScheduler,
  BatchSchedulerOptions,
} from '../../types';
import { canonicalJson } from './canonical-json';

export type { BatchItemResult, BatchScheduler, BatchSchedulerOptions };

interface QueuedItem {
  item: BatchRequestItem;
  resolve: (value: BatchItemResult) => void;
  reject: (reason?: unknown) => void;
}

export function createBatchScheduler(
  fetcher: (items: BatchRequestItem[]) => Promise<BatchResponsePayload>,
  options: BatchSchedulerOptions = {},
): BatchScheduler {
  const maxBatchSize = options.maxBatchSize ?? 25;
  const delayMs = options.delayMs ?? 4;
  const warnOnWaterfall = options.warnOnWaterfall ?? false;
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
    const maxBatchBytes = 65_536;
    const encoder = new TextEncoder();
    let currentChunk: QueuedItem[] = [];
    let currentBytes = 16;

    for (const entry of currentQueue) {
      const itemBytes = encoder.encode(JSON.stringify(entry.item)).length + 2;
      if (
        currentChunk.length > 0 &&
        (currentChunk.length >= maxBatchSize || currentBytes + itemBytes > maxBatchBytes)
      ) {
        chunks.push(currentChunk);
        currentChunk = [];
        currentBytes = 16;
      }
      currentChunk.push(entry);
      currentBytes += itemBytes;
    }
    if (currentChunk.length > 0) {
      chunks.push(currentChunk);
    }

    await Promise.all(
      chunks.map(async (chunk) => {
        const requestItems = chunk.map((entry) => entry.item);
        try {
          const response = await fetcher(requestItems);
          const updated = response.updated ?? {};
          const notModified = new Set(response.notModified ?? []);
          const errors = response.errors ?? {};

          for (const entry of chunk) {
            const key = `${entry.item.loaderId}:${canonicalJson(entry.item.args)}`;
            const err = errors[key];
            const up = updated[key];
            if (err !== undefined) {
              entry.reject(new Error(err.message));
            } else if (up !== undefined) {
              entry.resolve({
                data: up.data,
                etag: up.etag,
                tags: up.tags,
                status: 200,
              });
            } else if (notModified.has(key)) {
              entry.resolve({
                status: 304,
              });
            } else {
              entry.resolve({
                status: 404,
              });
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

  function scheduleDetailed(item: BatchRequestItem): Promise<BatchItemResult> {
    if (warnOnWaterfall) {
      console.warn(
        `[Reknew] Dynamic private loader "${item.loaderId}" was scheduled during render and batched via fallback window (${delayMs}ms).`,
      );
    }
    return new Promise((resolve, reject) => {
      queue.push({ item, resolve, reject });

      if (timer === null) {
        timer = setTimeout(() => {
          void flushQueue();
        }, delayMs);
      }
    });
  }

  async function schedule(item: BatchRequestItem): Promise<unknown> {
    const res = await scheduleDetailed(item);
    return res.data;
  }

  function getQueueLength(): number {
    return queue.length;
  }

  return {
    schedule,
    scheduleDetailed,
    flush: flushQueue,
    getQueueLength,
  };
}
