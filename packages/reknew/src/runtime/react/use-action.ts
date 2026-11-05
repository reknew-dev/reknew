import type { ActionClientProxy, UseActionOptions, UseActionResult } from '../../types';

export function __createActionProxy<TArgs, TResult>(
  id: string,
  dispatcher: (args: TArgs) => Promise<TResult>,
): ActionClientProxy<TArgs, TResult> {
  const actionFn = ((args: TArgs) => dispatcher(args)) as (args: TArgs) => Promise<TResult>;
  return Object.assign(actionFn, { id });
}

export function useAction<TArgs, TResult>(
  _action: ActionClientProxy<TArgs, TResult>,
  _options: UseActionOptions<TArgs, TResult> = {},
): UseActionResult<TArgs, TResult> {
  throw new Error('Not implemented');
}
