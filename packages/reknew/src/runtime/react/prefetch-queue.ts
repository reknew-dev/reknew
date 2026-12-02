export interface PrefetchQueueOptions {
  concurrency?: number;
  cooldownMs?: number;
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
  key?: string;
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
  const cooldownMs = options.cooldownMs ?? 0;
  const shouldSkip = options.shouldSkipPrefetch ?? defaultShouldSkipPrefetch;

  let generation = 0;
  let activeCount = 0;
  const queue: QueuedItem[] = [];
  const inFlightKeys = new Set<string>();
  const recentCompletedAt = new Map<string, number>();

  const drain = () => {
    activeCount = Math.max(0, activeCount - 1);
    if (queue.length > 0 && activeCount < concurrency) {
      const next = queue.shift();
      if (next) {
        runTask(next.task, next.resolve, next.reject, next.key);
      }
    }
  };

  const runTask = <T>(
    task: () => Promise<T>,
    resolve: (value: unknown) => void,
    reject: (reason?: unknown) => void,
    key?: string,
  ) => {
    const taskGen = generation;
    activeCount += 1;
    const release = (markCompleted: boolean) => {
      if (taskGen !== generation) {
        return;
      }
      if (key) {
        inFlightKeys.delete(key);
        if (markCompleted && cooldownMs > 0) {
          recentCompletedAt.set(key, Date.now());
        }
      }
      drain();
    };
    let taskPromise: Promise<T>;
    try {
      taskPromise = Promise.resolve(task());
    } catch (error) {
      release(false);
      reject(error);
      return;
    }
    taskPromise.then(
      (value) => {
        release(true);
        resolve(value);
      },
      (error) => {
        release(false);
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
        if (inFlightKeys.has(key)) {
          return Promise.resolve(undefined);
        }
        if (cooldownMs > 0) {
          const now = Date.now();
          for (const [recentKey, ts] of recentCompletedAt.entries()) {
            if (now - ts >= cooldownMs) {
              recentCompletedAt.delete(recentKey);
            }
          }
          const completedAt = recentCompletedAt.get(key);
          if (completedAt !== undefined && now - completedAt < cooldownMs) {
            return Promise.resolve(undefined);
          }
        }
        inFlightKeys.add(key);
      }

      if (activeCount < concurrency) {
        return new Promise<T>((resolve, reject) => {
          runTask(task, resolve as (value: unknown) => void, reject, key);
        });
      }

      return new Promise<T>((resolve, reject) => {
        queue.push({
          key,
          task: task as () => Promise<unknown>,
          resolve: resolve as (value: unknown) => void,
          reject,
        });
      });
    },

    isQueued(key: string): boolean {
      return inFlightKeys.has(key);
    },

    clear(): void {
      generation += 1;
      const pending = queue.splice(0, queue.length);
      for (const item of pending) {
        item.resolve(undefined);
      }
      inFlightKeys.clear();
      recentCompletedAt.clear();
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
