import type { ControlEnvelope, ErrorEnvelope, NotFoundEnvelope, RedirectEnvelope } from '../types';

export function isRedirectEnvelope(value: unknown): value is RedirectEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).$type === 'redirect' &&
    typeof (value as Record<string, unknown>).location === 'string'
  );
}

export function isNotFoundEnvelope(value: unknown): value is NotFoundEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).$type === 'notFound'
  );
}

export function isErrorEnvelope(value: unknown): value is ErrorEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).$type === 'error'
  );
}

export function isControlEnvelope(value: unknown): value is ControlEnvelope {
  return isRedirectEnvelope(value) || isNotFoundEnvelope(value) || isErrorEnvelope(value);
}
