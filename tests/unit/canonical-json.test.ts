import { describe, expect, it } from 'vitest';
import {
  assertJsonSerializable,
  canonicalJson,
  normalizeLoaderData,
  safeJsonSerialize,
} from '../../packages/reknew/src/runtime/cache/canonical-json';

describe('canonicalJson', () => {
  it('serializes objects with sorted keys regardless of insertion order', () => {
    const first = { b: 1, a: 2, c: 3 };
    const second = { c: 3, a: 2, b: 1 };
    expect(canonicalJson(first)).toBe('{"a":2,"b":1,"c":3}');
    expect(canonicalJson(first)).toBe(canonicalJson(second));
  });

  it('recursively sorts keys in nested objects', () => {
    const value = { z: { y: 2, x: 1 }, a: { d: 4, c: 3 } };
    expect(canonicalJson(value)).toBe('{"a":{"c":3,"d":4},"z":{"x":1,"y":2}}');
  });

  it('omits keys whose values are undefined', () => {
    const value = { a: 1, b: undefined, c: 'hello' };
    expect(canonicalJson(value)).toBe('{"a":1,"c":"hello"}');
  });

  it('preserves array order while sorting keys of nested objects', () => {
    const value = [
      { b: 2, a: 1 },
      { d: 4, c: 3 },
    ];
    expect(canonicalJson(value)).toBe('[{"a":1,"b":2},{"c":3,"d":4}]');
  });

  it('handles undefined and empty input as empty object string', () => {
    expect(canonicalJson()).toBe('{}');
    expect(canonicalJson(undefined)).toBe('{}');
    expect(canonicalJson({})).toBe('{}');
  });

  it('serializes primitive values correctly', () => {
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(42)).toBe('42');
    expect(canonicalJson('reknew')).toBe('"reknew"');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(false)).toBe('false');
  });

  it('invokes toJSON on Date, URL, and custom objects with sorted keys', () => {
    const d1 = new Date('2026-01-01T00:00:00.000Z');
    const d2 = new Date('2020-01-01T00:00:00.000Z');
    expect(canonicalJson(d1)).toBe('"2026-01-01T00:00:00.000Z"');
    expect(canonicalJson(d2)).toBe('"2020-01-01T00:00:00.000Z"');
    expect(canonicalJson(d1)).not.toBe(canonicalJson(d2));

    expect(canonicalJson(new URL('https://example.com/a'))).toBe('"https://example.com/a"');

    const custom = {
      toJSON: () => ({ b: 2, a: 1 }),
    };
    expect(canonicalJson(custom)).toBe('{"a":1,"b":2}');
  });
});

describe('safeJsonSerialize', () => {
  it('escapes characters that could break script tags or inject html', () => {
    const value = { attack: '</script><script>alert("xss")</script>' };
    const serialized = safeJsonSerialize(value);
    expect(serialized).not.toContain('</script>');
    expect(serialized).not.toContain('<script>');
    expect(serialized).toContain('\\u003c/script\\u003e');
    expect(serialized).toContain('\\u003cscript\\u003e');
  });

  it('escapes ampersands and unicode line/paragraph separators', () => {
    const value = {
      amp: 'A & B',
      lineSep: 'Line\u2028Separator',
      paraSep: 'Para\u2029Separator',
    };
    const serialized = safeJsonSerialize(value);
    expect(serialized).toContain('\\u0026');
    expect(serialized).toContain('\\u2028');
    expect(serialized).toContain('\\u2029');
    expect(serialized).not.toContain(' & ');
    expect(serialized).not.toContain('\u2028');
    expect(serialized).not.toContain('\u2029');
  });
});

describe('assertJsonSerializable', () => {
  it('allows valid serializable structures', () => {
    expect(() => {
      assertJsonSerializable({
        str: 'value',
        num: 123,
        bool: true,
        nil: null,
        arr: [1, 'two', { three: null }],
        obj: { nested: true },
      });
    }).not.toThrow();
  });

  it('throws an error with path when encountering a Date', () => {
    expect(() => {
      assertJsonSerializable({ user: { createdAt: new Date() } });
    }).toThrow(/user\.createdAt/);
  });

  it('throws an error with path when encountering Map or Set', () => {
    expect(() => {
      assertJsonSerializable({ items: new Set([1, 2]) });
    }).toThrow(/items/);

    expect(() => {
      assertJsonSerializable({ store: { mapping: new Map() } });
    }).toThrow(/store\.mapping/);
  });

  it('throws an error with path when encountering BigInt or Function', () => {
    expect(() => {
      assertJsonSerializable({ count: BigInt(42) });
    }).toThrow(/count/);

    expect(() => {
      assertJsonSerializable({ fn: () => {} });
    }).toThrow(/fn/);
  });

  it('throws an error on circular references', () => {
    const circular: Record<string, unknown> = { name: 'cycle' };
    circular.self = circular;
    expect(() => {
      assertJsonSerializable(circular);
    }).toThrow(/circular/i);
  });
});

describe('normalizeLoaderData', () => {
  it('normalizes raw loader payload by deep cloning through json roundtrip', () => {
    const original = { id: 'post_1', count: 10 };
    const normalized = normalizeLoaderData(original);
    expect(normalized).toEqual(original);
    expect(normalized).not.toBe(original);
  });

  it('serializes NaN/Infinity as null, safeJsonSerialize(undefined) as null, and returns undefined for normalizeLoaderData(undefined)', () => {
    expect(
      canonicalJson({ a: Number.NaN, b: Number.POSITIVE_INFINITY, c: Number.NEGATIVE_INFINITY }),
    ).toBe('{"a":null,"b":null,"c":null}');
    expect(safeJsonSerialize(undefined)).toBe('null');
    expect(normalizeLoaderData(undefined)).toBeUndefined();
  });

  it('omits function and symbol object properties and serializes them as null in arrays', () => {
    expect(canonicalJson({ a: 1, fn: () => {}, sym: Symbol('x') })).toBe('{"a":1}');
    expect(canonicalJson([1, () => {}, Symbol('x')])).toBe('[1,null,null]');
  });

  it('omits object properties whose toJSON returns undefined and serializes them as null in arrays', () => {
    expect(canonicalJson({ a: 1, b: { toJSON: () => undefined } })).toBe('{"a":1}');
    expect(canonicalJson([{ toJSON: () => undefined }])).toBe('[null]');
  });
});
