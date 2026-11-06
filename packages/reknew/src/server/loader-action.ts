import type { CacheTag, LoaderOptions, NotFoundEnvelope, RedirectEnvelope, Schema } from '../types';

export interface ServerLoader<TArgs = unknown, TData = unknown> {
  (args: TArgs): Promise<TData>;
  readonly id: string;
  readonly scope: 'public' | 'private';
  readonly options: LoaderOptions<TArgs>;
  read(args: TArgs): TData;
}

export interface ServerActionOptions<TArgs = unknown> {
  id?: string;
  schema?: Schema<TArgs>;
}

export interface ServerAction<TArgs = unknown, TResult = unknown> {
  (args: TArgs): Promise<TResult>;
  readonly id: string;
  readonly schema?: Schema<TArgs>;
}

export function createTag<TArgs extends unknown[]>(
  _tagGen: (...args: TArgs) => string,
): (...args: TArgs) => CacheTag {
  throw new Error('Not implemented');
}

export function invalidate(_target: unknown, _args?: unknown): void {
  throw new Error('Not implemented');
}

export function redirect(_location: string, _status = 302): RedirectEnvelope {
  throw new Error('Not implemented');
}

export function notFound(): NotFoundEnvelope {
  throw new Error('Not implemented');
}

export function serverLoader<TArgs, TData>(
  _handler: (args: TArgs) => Promise<TData> | TData,
  _options: LoaderOptions<TArgs> & { id?: string },
): ServerLoader<TArgs, TData> {
  throw new Error('Not implemented');
}

export function serverAction<TArgs, TResult>(
  _handler: (args: TArgs) => Promise<TResult> | TResult,
  _options?: ServerActionOptions<TArgs>,
): ServerAction<TArgs, TResult> {
  throw new Error('Not implemented');
}
