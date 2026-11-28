function unwrapToJson(value: unknown): unknown {
  if (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { toJSON?: unknown }).toJSON === 'function'
  ) {
    const next = (value as { toJSON: () => unknown }).toJSON();
    if (next !== value) {
      return unwrapToJson(next);
    }
  }
  return value;
}

export function canonicalJson(args?: unknown): string {
  const unwrapped = unwrapToJson(args);
  if (unwrapped === undefined || typeof unwrapped === 'function' || typeof unwrapped === 'symbol') {
    return '{}';
  }
  return serializeCanonical(unwrapped);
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

  const unwrappedValue = unwrapToJson(value);
  if (unwrappedValue !== value) {
    if (
      unwrappedValue === undefined ||
      typeof unwrappedValue === 'function' ||
      typeof unwrappedValue === 'symbol'
    ) {
      return 'null';
    }
    return serializeCanonical(unwrappedValue);
  }

  if (Array.isArray(value)) {
    const items = value.map((item) => {
      const unwrapped = unwrapToJson(item);
      return unwrapped === undefined ||
        typeof unwrapped === 'function' ||
        typeof unwrapped === 'symbol'
        ? 'null'
        : serializeCanonical(unwrapped);
    });
    return `[${items.join(',')}]`;
  }

  if (type === 'object') {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort();
    const entries: string[] = [];

    for (const key of sortedKeys) {
      const unwrapped = unwrapToJson(record[key]);
      if (
        unwrapped !== undefined &&
        typeof unwrapped !== 'function' &&
        typeof unwrapped !== 'symbol'
      ) {
        entries.push(`${JSON.stringify(key)}:${serializeCanonical(unwrapped)}`);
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

export function isFullCacheKey(key: string): boolean {
  let searchFrom = 0;
  while (searchFrom < key.length) {
    const sepIdx = key.indexOf(':', searchFrom);
    if (sepIdx === -1) {
      return false;
    }
    try {
      JSON.parse(key.slice(sepIdx + 1));
      return true;
    } catch {
      searchFrom = sepIdx + 1;
    }
  }
  return false;
}
