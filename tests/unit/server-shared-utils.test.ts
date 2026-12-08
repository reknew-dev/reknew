import { describe, expect, it } from 'vitest';
import { parseCookieHeader } from '../../packages/reknew/src/server/cookies';
import { validateMutationCsrf } from '../../packages/reknew/src/server/csrf';
import { createRequestContext } from '../../packages/reknew/src/server/request-context';
import { mergePendingContextHeaders } from '../../packages/reknew/src/server/response-headers';
import {
  isControlEnvelope,
  isErrorEnvelope,
  isNotFoundEnvelope,
  isRedirectEnvelope,
} from '../../packages/reknew/src/shared/envelopes';

describe('shared envelopes and server HTTP utilities', () => {
  describe('envelopes', () => {
    it('identifies valid control envelopes and rejects primitives, null, or malformed redirect objects', () => {
      expect(isRedirectEnvelope({ $type: 'redirect', location: '/login' })).toBe(true);
      expect(isRedirectEnvelope({ $type: 'redirect' })).toBe(false);
      expect(isRedirectEnvelope({ $type: 'redirect', location: 123 })).toBe(false);
      expect(isNotFoundEnvelope({ $type: 'notFound' })).toBe(true);
      expect(isErrorEnvelope({ $type: 'error', message: 'boom' })).toBe(true);

      expect(isControlEnvelope({ $type: 'redirect', location: '/' })).toBe(true);
      expect(isControlEnvelope({ $type: 'notFound' })).toBe(true);
      expect(isControlEnvelope({ $type: 'error' })).toBe(true);
      expect(isControlEnvelope(null)).toBe(false);
      expect(isControlEnvelope(undefined)).toBe(false);
      expect(isControlEnvelope('redirect')).toBe(false);
      expect(isControlEnvelope({ $type: 'redirect' })).toBe(false);
    });
  });

  describe('parseCookieHeader', () => {
    it('parses cookies with first-wins deduplication, decoding, malformed encoding fallback, and null prototype', () => {
      const empty = parseCookieHeader(null);
      expect(Object.getPrototypeOf(empty)).toBeNull();
      expect(Object.keys(empty)).toEqual([]);

      const parsed = parseCookieHeader(
        'session=first; greeting=hello%20world; session=second; broken=%E0%A4%A; =ignored',
      );
      expect(Object.getPrototypeOf(parsed)).toBeNull();
      expect(parsed.session).toBe('first');
      expect(parsed.greeting).toBe('hello world');
      expect(parsed.broken).toBe('%E0%A4%A');
    });
  });

  describe('validateMutationCsrf', () => {
    it('rejects missing X-Reknew-Request header, host mismatch, or invalid Origin with 403 and accepts valid requests', async () => {
      const missingHeader = validateMutationCsrf(
        new Request('https://example.com/_reknew/action/a1', { method: 'POST' }),
      );
      expect(missingHeader?.status).toBe(403);

      const mismatch = validateMutationCsrf(
        new Request('https://example.com/_reknew/action/a1', {
          method: 'POST',
          headers: {
            'x-reknew-request': '1',
            origin: 'https://evil.test',
          },
        }),
      );
      expect(mismatch?.status).toBe(403);

      const invalidOrigin = validateMutationCsrf(
        new Request('https://example.com/_reknew/action/a1', {
          method: 'POST',
          headers: {
            'x-reknew-request': '1',
            origin: 'not a url',
          },
        }),
      );
      expect(invalidOrigin?.status).toBe(403);

      const valid = validateMutationCsrf(
        new Request('https://example.com/_reknew/action/a1', {
          method: 'POST',
          headers: {
            'x-reknew-request': '1',
            origin: 'https://example.com',
          },
        }),
      );
      expect(valid).toBeNull();
    });
  });

  describe('mergePendingContextHeaders', () => {
    it('merges pending cookies and non-protected headers onto response without duplicating or overwriting protected headers', () => {
      const ctx = createRequestContext({ currentScope: 'private' });
      ctx.setHeader('x-custom', 'from-ctx');
      ctx.setHeader('content-type', 'text/plain');
      ctx.appendHeader('vary', 'Accept-Encoding');
      ctx.setCookie('sid', 'abc', { path: '/' });

      const raw = new Response('ok', {
        status: 200,
        headers: { 'content-type': 'application/json', vary: 'Origin' },
      });
      const merged = mergePendingContextHeaders(raw, ctx);
      expect(merged.headers.get('x-custom')).toBe('from-ctx');
      expect(merged.headers.get('content-type')).toBe('application/json');
      expect(merged.headers.get('vary')).toContain('Accept-Encoding');
      expect(merged.headers.get('set-cookie')).toContain('sid=abc');
    });
  });
});
