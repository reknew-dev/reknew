import { describe, expect, it } from 'vitest';
import { allowExpectedError, expectConsoleError } from '../setup-integrity-gate';

describe('Zero-Console-Error & React 19 Invariant Gate', () => {
  it('throws immediately on React 19 invariant warning (Hydration mismatch)', () => {
    expect(() => {
      console.error('Warning: Text content did not match server-rendered HTML');
    }).toThrow('[React 19 Invariant Violation Gate]');
  });

  it('throws immediately on un-acted update warning', () => {
    expect(() => {
      console.warn('Warning: An update to TestComponent inside a test was not wrapped in act(...)');
    }).toThrow('[React 19 Invariant Violation Gate]');
  });

  it('allows expected console.error when registered via allowExpectedError', () => {
    const unregister = allowExpectedError('Intentional error in ErrorBoundary');
    expect(() => {
      console.error('Intentional error in ErrorBoundary');
    }).not.toThrow();
    unregister();
  });

  it('supports expectConsoleError wrapper utility for scoped error boundary testing', async () => {
    await expectConsoleError(() => {
      console.error('ErrorBoundary caught something');
    }, /ErrorBoundary caught/);
  });
});
