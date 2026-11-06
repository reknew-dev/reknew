import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrefetchQueue } from '../../packages/reknew/src/runtime/react/prefetch-queue';

describe('createPrefetchQueue', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('limits concurrent running tasks to 2 by default', async () => {
    const queue = createPrefetchQueue({ concurrency: 2 });
    let activeTasks = 0;
    let maxActiveTasks = 0;

    const createTask = (delayMs: number) => () =>
      new Promise<void>((resolve) => {
        activeTasks += 1;
        maxActiveTasks = Math.max(maxActiveTasks, activeTasks);
        setTimeout(() => {
          activeTasks -= 1;
          resolve();
        }, delayMs);
      });

    const p1 = queue.enqueue(createTask(30), 'task-1');
    const p2 = queue.enqueue(createTask(30), 'task-2');
    const p3 = queue.enqueue(createTask(30), 'task-3');
    const p4 = queue.enqueue(createTask(30), 'task-4');

    expect(queue.getActiveCount()).toBe(2);
    expect(queue.getQueueLength()).toBe(2);

    await Promise.all([p1, p2, p3, p4]);

    expect(maxActiveTasks).toBe(2);
    expect(queue.getActiveCount()).toBe(0);
    expect(queue.getQueueLength()).toBe(0);
  });

  it('skips task execution when navigator.connection?.saveData is true', async () => {
    const originalConnection = (navigator as unknown as { connection?: { saveData?: boolean } })
      .connection;
    Object.defineProperty(navigator, 'connection', {
      value: { saveData: true },
      configurable: true,
      writable: true,
    });

    const queue = createPrefetchQueue();
    const taskFn = vi.fn().mockResolvedValue('executed');

    const result = await queue.enqueue(taskFn, 'task-save-data');

    expect(taskFn).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
    expect(queue.getActiveCount()).toBe(0);

    Object.defineProperty(navigator, 'connection', {
      value: originalConnection,
      configurable: true,
      writable: true,
    });
  });

  it('deduplicates tasks with the same key', async () => {
    const queue = createPrefetchQueue();
    const taskFn1 = vi.fn().mockResolvedValue('first');
    const taskFn2 = vi.fn().mockResolvedValue('second');

    const p1 = queue.enqueue(taskFn1, 'unique-key');
    const p2 = queue.enqueue(taskFn2, 'unique-key');

    await Promise.all([p1, p2]);

    expect(taskFn1).toHaveBeenCalledTimes(1);
    expect(taskFn2).not.toHaveBeenCalled();
  });

  it('continues queue processing even if a task fails', async () => {
    const queue = createPrefetchQueue({ concurrency: 1 });
    const failTask = vi.fn().mockRejectedValue(new Error('Network error'));
    const successTask = vi.fn().mockResolvedValue('ok');

    await expect(queue.enqueue(failTask, 'fail-task')).rejects.toThrow('Network error');
    const result = await queue.enqueue(successTask, 'success-task');

    expect(result).toBe('ok');
    expect(queue.getActiveCount()).toBe(0);
  });
});
