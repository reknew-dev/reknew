import type { ClientLoaderMeta, LoaderClientProxy } from '../../types';

export function __createLoaderProxy<TArgs, TData>(
  id: string,
  options: ClientLoaderMeta,
): LoaderClientProxy<TArgs, TData> {
  const proxy: LoaderClientProxy<TArgs, TData> = {
    id,
    options,
    read(_args: TArgs): TData {
      throw new Error('Not implemented');
    },
  };
  return proxy;
}

export function useLoaderData<TArgs, TData>(
  _loader: LoaderClientProxy<TArgs, TData>,
  _args: TArgs,
): TData {
  throw new Error('Not implemented');
}

export const __useLoaderData = useLoaderData;
