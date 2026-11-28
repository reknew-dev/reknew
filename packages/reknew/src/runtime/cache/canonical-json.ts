export function canonicalJson(args?: unknown): string {
  if (args === undefined) {
    return '{}';
  }
  return serializeCanonical(args);
}

function serializeCanonical(value: unknown): string {
  if (value === null) {
    return 'null';
  }

  const type = typeof value;
  if (type === 'number') {
    return Number.isFinite(value) ? String(value) : 'null';
  }

  if (type === 'boolean') {
    return String(value);
  }

  if (type === 'string') {
    return JSON.stringify(value);
  }

  if (type === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    const jsonValue = (value as { toJSON: () => unknown }).toJSON();
    if (jsonValue !== value) {
      return serializeCanonical(jsonValue);
    }
  }

  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined || typeof item === 'function' || typeof item === 'symbol'
        ? 'null'
        : serializeCanonical(item),
    );
    return `[${items.join(',')}]`;
  }

  if (type === 'object') {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort();
    const entries: string[] = [];

    for (const key of sortedKeys) {
      const propValue = record[key];
      if (
        propValue !== undefined &&
        typeof propValue !== 'function' &&
        typeof propValue !== 'symbol'
      ) {
        entries.push(`${JSON.stringify(key)}:${serializeCanonical(propValue)}`);
      }
    }

    return `{${entries.join(',')}}`;
  }

  return JSON.stringify(value);
}

export function safeJsonSerialize(value: unknown): string {
  const json = JSON.stringify(value) ?? 'null';
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function assertJsonSerializable(value: unknown, path = 'root'): void {
  validateSerializable(value, path, new Set());
}

function validateSerializable(value: unknown, path: string, seen: Set<object>): void {
  if (value === null || value === undefined) {
    return;
  }

  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') {
    return;
  }

  if (type === 'bigint') {
    throw new TypeError(`Non-serializable BigInt encountered at path "${path}"`);
  }

  if (type === 'function') {
    throw new TypeError(`Non-serializable Function encountered at path "${path}"`);
  }

  if (type === 'symbol') {
    throw new TypeError(`Non-serializable Symbol encountered at path "${path}"`);
  }

  if (type === 'object') {
    const obj = value as object;
    if (seen.has(obj)) {
      throw new TypeError(`Circular reference detected at path "${path}"`);
    }

    if (obj instanceof Date) {
      throw new TypeError(`Non-serializable Date encountered at path "${path}"`);
    }

    if (obj instanceof Map) {
      throw new TypeError(`Non-serializable Map encountered at path "${path}"`);
    }

    if (obj instanceof Set) {
      throw new TypeError(`Non-serializable Set encountered at path "${path}"`);
    }

    if (obj instanceof RegExp) {
      throw new TypeError(`Non-serializable RegExp encountered at path "${path}"`);
    }

    seen.add(obj);

    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        const itemPath = path === 'root' ? `[${i}]` : `${path}[${i}]`;
        validateSerializable(obj[i], itemPath, seen);
      }
    } else {
      const record = obj as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        const propPath = path === 'root' ? key : `${path}.${key}`;
        validateSerializable(record[key], propPath, seen);
      }
    }

    seen.delete(obj);
  }
}

export function normalizeLoaderData<T>(raw: T): T {
  if (raw === undefined) {
    return undefined as T;
  }
  if (typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production') {
    assertJsonSerializable(raw);
  }
  return JSON.parse(JSON.stringify(raw)) as T;
}

export function parseCacheKey(key: string): { loaderId: string; args: unknown } {
  let searchFrom = 0;
  while (searchFrom < key.length) {
    const separatorIdx = key.indexOf(':', searchFrom);
    if (separatorIdx === -1) {
      break;
    }
    const candidateArgs = key.slice(separatorIdx + 1);
    try {
      const parsedArgs = JSON.parse(candidateArgs) as unknown;
      return { loaderId: key.slice(0, separatorIdx), args: parsedArgs };
    } catch {
      searchFrom = separatorIdx + 1;
    }
  }
  const fallbackIdx = key.indexOf(':');
  return {
    loaderId: fallbackIdx !== -1 ? key.slice(0, fallbackIdx) : key,
    args: undefined,
  };
}
