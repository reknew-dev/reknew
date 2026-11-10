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
    expect(parts[1]).toBe('guest');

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
});
