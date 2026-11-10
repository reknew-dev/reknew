import { afterEach, beforeEach } from 'vitest';
import { DataCacheContext } from '../packages/reknew/src/runtime/react/context';
import { ParamsContext, RouterContext } from '../packages/reknew/src/runtime/react/router';

export type ErrorFilter = string | RegExp | ((message: string) => boolean);

const activeExpectedFilters: ErrorFilter[] = [];

/**
 * Registers an expected error pattern for the current test.
 * Any console.error matching this filter will not fail the test.
 */
export function allowExpectedError(filter: ErrorFilter): () => void {
  activeExpectedFilters.push(filter);
  return () => {
    const idx = activeExpectedFilters.indexOf(filter);
    if (idx !== -1) {
      activeExpectedFilters.splice(idx, 1);
    }
  };
}

/**
 * Executes a function expecting a console.error to be triggered.
 */
export async function expectConsoleError<T>(
  fn: () => T | Promise<T>,
  filter: ErrorFilter = () => true,
): Promise<T> {
  const unregister = allowExpectedError(filter);
  try {
    return await fn();
  } finally {
    unregister();
  }
}

const FORBIDDEN_REACT_PATTERNS: RegExp[] = [
  /Warning:/i,
  /conditional-use-of-use/i,
  /Hydration failed/i,
  /hydration mismatch/i,
  /did not match server-rendered HTML/i,
  /Text content does not match/i,
  /Invalid hook call/i,
  /Hooks can only be called inside of the body of a function component/i,
  /change in the order of Hooks/i,
  /not wrapped in act\(/i,
  /Cannot update a component while rendering a different component/i,
  /Maximum update depth exceeded/i,
  /Can't perform a React state update on an unmounted component/i,
];

let unexpectedErrors: string[] = [];

const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;
const originalFetch = globalThis.fetch;

export function resetContextRenderer(ctx: unknown): void {
  if (ctx && typeof ctx === 'object') {
    (ctx as Record<string, unknown>)._currentRenderer = null;
    (ctx as Record<string, unknown>)._currentRenderer2 = null;
  }
}

export function resetAllContextRenderers(): void {
  resetContextRenderer(DataCacheContext);
  resetContextRenderer(RouterContext);
  resetContextRenderer(ParamsContext);
}

function createDebugSafeFetch(original: typeof fetch): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : (input as { url: string }).url;
    if (urlStr?.includes('/_reknew/debug')) {
      return new Response(null, { status: 204 });
    }
    return original(input, init);
  };
}

function formatArgs(args: unknown[]): string {
  return args
    .map((arg) => {
      if (arg instanceof Error) {
        return arg.stack || arg.message;
      }
      if (typeof arg === 'object' && arg !== null) {
        try {
          return JSON.stringify(arg);
        } catch {
          return String(arg);
        }
      }
      return String(arg);
    })
    .join(' ');
}

function matchesFilter(msg: string, filter: ErrorFilter): boolean {
  if (typeof filter === 'string') {
    return msg.includes(filter);
  }
  if (filter instanceof RegExp) {
    return filter.test(msg);
  }
  return filter(msg);
}

function isAllowedError(msg: string): boolean {
  return activeExpectedFilters.some((filter) => matchesFilter(msg, filter));
}

function handleConsoleMessage(type: 'error' | 'warn', args: unknown[]): void {
  const message = formatArgs(args);

  for (const pattern of FORBIDDEN_REACT_PATTERNS) {
    if (pattern.test(message)) {
      throw new Error(
        `[React 19 Invariant Violation Gate] Detected forbidden React warning in console.${type}:\n${message}`,
      );
    }
  }

  if (type === 'error') {
    if (isAllowedError(message)) {
      return;
    }
    unexpectedErrors.push(message);
  }
}

beforeEach(() => {
  activeExpectedFilters.length = 0;
  unexpectedErrors = [];

  resetAllContextRenderers();

  if (typeof originalFetch === 'function') {
    const safeFetch = createDebugSafeFetch(originalFetch);
    globalThis.fetch = safeFetch;
    if (typeof window !== 'undefined') {
      window.fetch = safeFetch;
    }
  }

  console.error = (...args: unknown[]) => {
    handleConsoleMessage('error', args);
  };

  console.warn = (...args: unknown[]) => {
    handleConsoleMessage('warn', args);
    originalConsoleWarn(...args);
  };
});

afterEach(() => {
  console.error = originalConsoleError;
  console.warn = originalConsoleWarn;
  if (typeof originalFetch === 'function') {
    globalThis.fetch = originalFetch;
    if (typeof window !== 'undefined') {
      window.fetch = originalFetch;
    }
  }

  resetAllContextRenderers();

  if (unexpectedErrors.length > 0) {
    const errorDetails = unexpectedErrors.map((err, i) => `  [${i + 1}] ${err}`).join('\n');
    throw new Error(
      `[Zero-Console-Error Gate] Test produced ${unexpectedErrors.length} unexpected console.error call(s):\n${errorDetails}`,
    );
  }
});
