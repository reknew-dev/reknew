import { describe, expect, it } from 'vitest';
import {
  generateWeakEtag,
  matchesIfNoneMatch,
  parseIfNoneMatch,
} from '../../packages/reknew/src/server/etag';

describe('Server Weak ETag and RFC 9110 parser', () => {
  it('generates deterministic xxHash64 weak ETags', () => {
    const etag1 = generateWeakEtag('hello');
    const etag2 = generateWeakEtag('hello');
    const etag3 = generateWeakEtag('reknew');

    expect(etag1).toBe('W/"26c7827d889f6da3"');
    expect(etag2).toBe(etag1);
    expect(etag3).toBe('W/"f9d9a333fedc0ee3"');
  });

  it('parses empty or missing If-None-Match headers into empty list', () => {
    expect(parseIfNoneMatch(undefined)).toEqual([]);
    expect(parseIfNoneMatch(null)).toEqual([]);
    expect(parseIfNoneMatch('')).toEqual([]);
    expect(parseIfNoneMatch('   ')).toEqual([]);
  });

  it('parses wildcard and single or multiple ETag headers', () => {
    expect(parseIfNoneMatch('*')).toEqual(['*']);
    expect(parseIfNoneMatch('"tag1"')).toEqual(['"tag1"']);
    expect(parseIfNoneMatch('W/"tag1"')).toEqual(['W/"tag1"']);
    expect(parseIfNoneMatch('W/"tag1", "tag2",   W/"tag3"')).toEqual([
      'W/"tag1"',
      '"tag2"',
      'W/"tag3"',
    ]);
  });

  it('matches wildcard to any existing non-empty ETag', () => {
    expect(matchesIfNoneMatch('*', 'W/"v1"')).toBe(true);
    expect(matchesIfNoneMatch('*', '')).toBe(false);
    expect(matchesIfNoneMatch(undefined, 'W/"v1"')).toBe(false);
  });

  it('applies RFC 9110 weak comparison rules', () => {
    expect(matchesIfNoneMatch('W/"v1"', 'W/"v1"')).toBe(true);
    expect(matchesIfNoneMatch('"v1"', 'W/"v1"')).toBe(true);
    expect(matchesIfNoneMatch('W/"v1"', '"v1"')).toBe(true);
    expect(matchesIfNoneMatch('"v1"', '"v1"')).toBe(true);
    expect(matchesIfNoneMatch('W/"v1"', 'W/"v2"')).toBe(false);
    expect(matchesIfNoneMatch('W/"v1", W/"v2", "v3"', 'W/"v2"')).toBe(true);
    expect(matchesIfNoneMatch('W/"v1", W/"v2", "v3"', 'W/"v4"')).toBe(false);
  });

  it('computes canonical xxHash64 for inputs >= 32 bytes', () => {
    expect(generateWeakEtag('a'.repeat(32))).toBe('W/"856e843298f99ad7"');
  });
});
