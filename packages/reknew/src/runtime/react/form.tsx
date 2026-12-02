import type { ComponentProps, FormHTMLAttributes, ReactNode, Ref } from 'react';
import type { ActionClientProxy, UseActionOptions } from '../../types';
import { useAction } from './use-action';

/** Props for the declarative Form component bound to a serverAction proxy. */
export interface FormProps<TResult = unknown>
  extends Omit<FormHTMLAttributes<HTMLFormElement>, 'action' | 'onError' | 'ref'> {
  action: ActionClientProxy<FormData, TResult>;
  onSuccess?: UseActionOptions<FormData, TResult>['onSuccess'];
  onError?: UseActionOptions<FormData, TResult>['onError'];
  optimistic?: UseActionOptions<FormData, TResult>['optimistic'];
  ref?: Ref<HTMLFormElement>;
  children?: ReactNode;
}

/**
 * Declarative form element that submits FormData via `useAction` without full-page reloads,
 * preserving progressive enhancement attributes (`action` and `method="post"`).
 */
export function Form<TResult = unknown>({
  action,
  onSuccess,
  onError,
  optimistic,
  method = 'post',
  encType,
  onSubmit,
  ref,
  children,
  ...rest
}: FormProps<TResult>) {
  const { execute } = useAction(action, { optimistic, onSuccess, onError });
  const actionUrl = `/_reknew/action/${encodeURIComponent(action.id)}`;

  const handleSubmit: NonNullable<ComponentProps<'form'>['onSubmit']> = (event) => {
    onSubmit?.(event);
    if (event.defaultPrevented) {
      return;
    }
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    void execute(formData).catch(() => {});
  };

  return (
    <form
      {...rest}
      ref={ref}
      action={actionUrl}
      method={method}
      encType={encType}
      onSubmit={handleSubmit}
    >
      {children}
    </form>
  );
}
