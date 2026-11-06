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

export function createPrefetchQueue(_options: PrefetchQueueOptions = {}): PrefetchQueue {
  return {
    async enqueue<T>(_task: () => Promise<T>, _key?: string): Promise<T | undefined> {
      return undefined;
    },
    isQueued(_key: string): boolean {
      return false;
    },
    clear(): void {},
    getActiveCount(): number {
      return 0;
    },
    getQueueLength(): number {
      return 0;
    },
  };
}
