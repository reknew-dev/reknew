export interface PrefetchQueueOptions {
  concurrency?: number;
  shouldSkipPrefetch?: () => boolean;
}

export interface PrefetchQueue {
  enqueue<T>(task: () => Promise<T>, key?: string): Promise<T | undefined>;
  isQueued(key: string): boolean;
  clear(): void;
  getActiveCount(): number;
  getQueueLength(): number;
}

interface QueuedItem {
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

function defaultShouldSkipPrefetch(): boolean {
  if (typeof navigator === 'undefined') {
    return false;
  }
  const nav = navigator as unknown as { connection?: { saveData?: boolean } };
  return nav.connection?.saveData === true;
}

export function createPrefetchQueue(options: PrefetchQueueOptions = {}): PrefetchQueue {
  const concurrency = options.concurrency ?? 2;
  const shouldSkip = options.shouldSkipPrefetch ?? defaultShouldSkipPrefetch;

  let activeCount = 0;
  const queue: QueuedItem[] = [];
  const seenKeys = new Set<string>();

  const drain = () => {
    activeCount -= 1;
    if (queue.length > 0 && activeCount < concurrency) {
      const next = queue.shift();
      if (next) {
        runTask(next.task, next.resolve, next.reject);
      }
    }
  };

  const runTask = <T>(
    task: () => Promise<T>,
    resolve: (value: unknown) => void,
    reject: (reason?: unknown) => void,
  ) => {
    activeCount += 1;
    task().then(
      (value) => {
        drain();
        resolve(value);
      },
      (error) => {
        drain();
        reject(error);
      },
    );
  };

  return {
    enqueue<T>(task: () => Promise<T>, key?: string): Promise<T | undefined> {
      if (shouldSkip()) {
        return Promise.resolve(undefined);
      }

      if (key) {
        if (seenKeys.has(key)) {
          return Promise.resolve(undefined);
        }
        seenKeys.add(key);
      }

      if (activeCount < concurrency) {
        return new Promise<T>((resolve, reject) => {
          runTask(task, resolve as (value: unknown) => void, reject);
        });
      }

      return new Promise<T>((resolve, reject) => {
        queue.push({
          task: task as () => Promise<unknown>,
          resolve: resolve as (value: unknown) => void,
          reject,
        });
      });
    },

    isQueued(key: string): boolean {
      return seenKeys.has(key);
    },

    clear(): void {
      queue.length = 0;
      seenKeys.clear();
      activeCount = 0;
    },

    getActiveCount(): number {
      return activeCount;
    },

    getQueueLength(): number {
      return queue.length;
    },
  };
}
