export class PublicLoaderSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicLoaderSecurityError';
  }
}

export interface RequestContextData {
  requestId: string;
  currentScope?: 'public' | 'private';
  memoizeLoader<T>(loaderId: string, args: unknown, executor: () => Promise<T>): Promise<T>;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  getCookies(): Record<string, string>;
  getHeaders(): Headers;
  getSessionUser<T = unknown>(): T | undefined;
  assertCanAccessPrivate(resourceName: string): void;
}

export function runWithRequestContext<T>(
  _context: RequestContextData,
  _fn: () => T | Promise<T>,
): Promise<T> {
  throw new Error('Not implemented');
}

export function getRequestContext(): RequestContextData | undefined {
  throw new Error('Not implemented');
}

export function createRequestContext(
  _init?: Partial<Omit<RequestContextData, 'memoizeLoader' | 'fetch' | 'assertCanAccessPrivate'>>,
): RequestContextData {
  throw new Error('Not implemented');
}
