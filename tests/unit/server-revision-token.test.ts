import { describe, expect, it } from 'vitest';
import {
  createRevisionToken,
  verifyRevisionToken,
} from '../../packages/reknew/src/server/revision-token';

describe('Revision token utility (rev)', () => {
  const secret1 = 'primary-secret-key-32-chars-long!';
  const secret2 = 'previous-secret-key-32-chars-long';

  it('generates a signed revision token with expected format and tags', async () => {
    const expireAt = Date.now() + 15_000;
    const token = await createRevisionToken({
      expireAt,
      userScope: 'guest',
      invalidatedTags: ['posts-list', 'article:1'],
      secret: secret1,
    });

    expect(typeof token).toBe('string');
    const parts = token.split('.');
    expect(parts.length).toBe(4);
    expect(Number(parts[0])).toBe(expireAt);
    expect(parts[1]).toBe(Buffer.from('guest', 'utf8').toString('base64url'));

    const result = await verifyRevisionToken({
      token,
      secrets: [secret1],
    });

    expect(result.valid).toBe(true);
    expect(result.expireAt).toBe(expireAt);
    expect(result.tags).toEqual(['posts-list', 'article:1']);
  });

  it('supports secret rotation with [currentSecret, prevSecret]', async () => {
    const expireAt = Date.now() + 15_000;
    const tokenSignedWithPrev = await createRevisionToken({
      expireAt,
      userScope: 'user_42',
      invalidatedTags: ['cart:42'],
      secret: secret2,
    });

    const result = await verifyRevisionToken({
      token: tokenSignedWithPrev,
      secrets: [secret1, secret2],
    });

    expect(result.valid).toBe(true);
    expect(result.tags).toEqual(['cart:42']);
  });

  it('fails verification when token is expired', async () => {
    const pastExpireAt = Date.now() - 1000;
    const token = await createRevisionToken({
      expireAt: pastExpireAt,
      invalidatedTags: ['posts-list'],
      secret: secret1,
    });

    const result = await verifyRevisionToken({
      token,
      secrets: [secret1],
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toBe('expired');
  });

  it('fails verification when signature is invalid or forged', async () => {
    const expireAt = Date.now() + 15_000;
    const token = await createRevisionToken({
      expireAt,
      invalidatedTags: ['posts-list'],
      secret: secret1,
    });

    const forgedToken = `${token.slice(0, -5)}abcde`;
    const result = await verifyRevisionToken({
      token: forgedToken,
      secrets: [secret1],
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toBe('invalid_signature');
  });

  it('fails verification when token format is corrupted', async () => {
    const result = await verifyRevisionToken({
      token: 'not-a-valid-token',
      secrets: [secret1],
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toBe('invalid_format');
  });

  it('checks loaderTags intersection when provided', async () => {
    const expireAt = Date.now() + 15_000;
    const token = await createRevisionToken({
      expireAt,
      invalidatedTags: ['posts-list'],
      secret: secret1,
    });

    const matchedResult = await verifyRevisionToken({
      token,
      loaderTags: ['posts-list', 'other-tag'],
      secrets: [secret1],
    });
    expect(matchedResult.valid).toBe(true);

    const unmatchedResult = await verifyRevisionToken({
      token,
      loaderTags: ['unrelated-tag'],
      secrets: [secret1],
    });
    expect(unmatchedResult.valid).toBe(false);
    expect(unmatchedResult.reason).toBe('unmatched_tags');
  });

  it('supports UTF-8 tags even when Buffer is unavailable (TextEncoder/TextDecoder fallback)', async () => {
    const originalBuffer = globalThis.Buffer;
    (globalThis as unknown as { Buffer: unknown }).Buffer = undefined;

    try {
      const expireAt = Date.now() + 15_000;
      const token = await createRevisionToken({
        expireAt,
        userScope: 'user_kr',
        invalidatedTags: ['게시글:1', '사용자:홍길동'],
        secret: secret1,
      });

      const result = await verifyRevisionToken({
        token,
        expectedUserScope: 'user_kr',
        loaderTags: ['게시글:1'],
        secrets: [secret1],
      });

      expect(result.valid).toBe(true);
      expect(result.tags).toEqual(['게시글:1', '사용자:홍길동']);
    } finally {
      (globalThis as unknown as { Buffer: unknown }).Buffer = originalBuffer;
    }
  });

  it('verifies HMAC signature before checking scope or tags so forged tokens always fail with invalid_signature', async () => {
    const expireAt = Date.now() + 15_000;
    const token = await createRevisionToken({
      expireAt,
      userScope: 'user_a',
      invalidatedTags: ['tag_a'],
      secret: secret1,
    });

    const forgedToken = `${token.slice(0, -5)}00000`;
    const result = await verifyRevisionToken({
      token: forgedToken,
      expectedUserScope: 'user_b',
      loaderTags: ['tag_b'],
      secrets: [secret1],
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toBe('invalid_signature');
  });

  it('verifies HMAC before expiration check, rejects non-numeric expireAt as invalid_format, and enforces unmatched_tags for empty loaderTags', async () => {
    const forgedPast = await verifyRevisionToken({
      token: '1.user_b.W10.forgedsig',
      expectedUserScope: 'user_a',
      secrets: [secret1],
    });
    expect(forgedPast.valid).toBe(false);
    expect(forgedPast.reason).toBe('invalid_signature');

    const nonNumericExpire = await verifyRevisionToken({
      token: 'notanumber.guest.W10.forgedsig',
      secrets: [secret1],
    });
    expect(nonNumericExpire.valid).toBe(false);
    expect(nonNumericExpire.reason).toBe('invalid_format');

    const validToken = await createRevisionToken({
      expireAt: Date.now() + 15_000,
      userScope: 'user_a',
      invalidatedTags: ['post:1'],
      secret: secret1,
    });

    const emptyLoaderTags = await verifyRevisionToken({
      token: validToken,
      expectedUserScope: 'user_a',
      loaderTags: [],
      secrets: [secret1],
    });
    expect(emptyLoaderTags.valid).toBe(false);
    expect(emptyLoaderTags.reason).toBe('unmatched_tags');

    const mismatchedScope = await verifyRevisionToken({
      token: validToken,
      expectedUserScope: 'user_b',
      loaderTags: ['post:1'],
      secrets: [secret1],
    });
    expect(mismatchedScope.valid).toBe(false);
    expect(mismatchedScope.reason).toBe('mismatched_scope');
  });

  it('rejects guest tokens when expectedUserScope is explicitly non-guest and validates secret/userScope', async () => {
    const guestToken = await createRevisionToken({
      expireAt: Date.now() + 15_000,
      userScope: 'guest',
      invalidatedTags: ['post:1'],
      secret: secret1,
    });

    const res = await verifyRevisionToken({
      token: guestToken,
      expectedUserScope: 'user_a',
      loaderTags: ['post:1'],
      secrets: [secret1],
    });
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('mismatched_scope');

    await expect(
      createRevisionToken({
        invalidatedTags: ['post:1'],
        secret: '',
      }),
    ).rejects.toThrow();

    await expect(
      createRevisionToken({
        invalidatedTags: ['post:1'],
        secret: secret1,
        userScope: '',
      }),
    ).rejects.toThrow();

    for (const dottedScope of ['alice@example.com', 'user.with.dot']) {
      const dottedToken = await createRevisionToken({
        expireAt: Date.now() + 15_000,
        userScope: dottedScope,
        invalidatedTags: ['post:1'],
        secret: secret1,
      });
      const ok = await verifyRevisionToken({
        token: dottedToken,
        expectedUserScope: dottedScope,
        loaderTags: ['post:1'],
        secrets: [secret1],
      });
      expect(ok.valid).toBe(true);

      const mismatch = await verifyRevisionToken({
        token: dottedToken,
        expectedUserScope: 'other.user',
        loaderTags: ['post:1'],
        secrets: [secret1],
      });
      expect(mismatch.valid).toBe(false);
      expect(mismatch.reason).toBe('mismatched_scope');
    }
  });
});
