const PRIME64_1 = 11400714785074694791n;
const PRIME64_2 = 14029467366897019727n;
const PRIME64_3 = 1609587929392839161n;
const PRIME64_4 = 9650029242287828579n;
const PRIME64_5 = 2870177450012600261n;
const MASK64 = 0xffffffffffffffffn;

function rotl(x: bigint, r: bigint): bigint {
  return ((x << r) | (x >> (64n - r))) & MASK64;
}

function mergeRound(acc: bigint, v: bigint): bigint {
  const roundVal = (rotl((v * PRIME64_2) & MASK64, 31n) * PRIME64_1) & MASK64;
  return ((acc ^ roundVal) * PRIME64_1 + PRIME64_4) & MASK64;
}

export function xxHash64(input: string, seed = 0n): string {
  const bytes = new TextEncoder().encode(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = BigInt(bytes.length);
  let h64 = 0n;
  let i = 0;

  if (bytes.length >= 32) {
    let v1 = (seed + PRIME64_1 + PRIME64_2) & MASK64;
    let v2 = (seed + PRIME64_2) & MASK64;
    let v3 = seed & MASK64;
    let v4 = (seed - PRIME64_1) & MASK64;
    const limit = bytes.length - 32;

    while (i <= limit) {
      v1 =
        (rotl((v1 + ((view.getBigUint64(i, true) * PRIME64_2) & MASK64)) & MASK64, 31n) *
          PRIME64_1) &
        MASK64;
      i += 8;
      v2 =
        (rotl((v2 + ((view.getBigUint64(i, true) * PRIME64_2) & MASK64)) & MASK64, 31n) *
          PRIME64_1) &
        MASK64;
      i += 8;
      v3 =
        (rotl((v3 + ((view.getBigUint64(i, true) * PRIME64_2) & MASK64)) & MASK64, 31n) *
          PRIME64_1) &
        MASK64;
      i += 8;
      v4 =
        (rotl((v4 + ((view.getBigUint64(i, true) * PRIME64_2) & MASK64)) & MASK64, 31n) *
          PRIME64_1) &
        MASK64;
      i += 8;
    }

    h64 = (rotl(v1, 1n) + rotl(v2, 7n) + rotl(v3, 12n) + rotl(v4, 18n)) & MASK64;
    h64 = mergeRound(h64, v1);
    h64 = mergeRound(h64, v2);
    h64 = mergeRound(h64, v3);
    h64 = mergeRound(h64, v4);
  } else {
    h64 = (seed + PRIME64_5) & MASK64;
  }

  h64 = (h64 + len) & MASK64;

  while (i + 8 <= bytes.length) {
    const k1 = (rotl((view.getBigUint64(i, true) * PRIME64_2) & MASK64, 31n) * PRIME64_1) & MASK64;
    h64 = (rotl(h64 ^ k1, 27n) * PRIME64_1 + PRIME64_4) & MASK64;
    i += 8;
  }

  if (i + 4 <= bytes.length) {
    h64 =
      (rotl(h64 ^ ((BigInt(view.getUint32(i, true)) * PRIME64_1) & MASK64), 23n) * PRIME64_2 +
        PRIME64_3) &
      MASK64;
    i += 4;
  }

  while (i < bytes.length) {
    const b = bytes[i];
    if (b !== undefined) {
      h64 = (rotl(h64 ^ ((BigInt(b) * PRIME64_5) & MASK64), 11n) * PRIME64_1) & MASK64;
    }
    i++;
  }

  h64 = ((h64 ^ (h64 >> 33n)) * PRIME64_2) & MASK64;
  h64 = ((h64 ^ (h64 >> 29n)) * PRIME64_3) & MASK64;
  h64 = (h64 ^ (h64 >> 32n)) & MASK64;

  return h64.toString(16).padStart(16, '0');
}

export function generateWeakEtag(content: string): string {
  return `W/"${xxHash64(content)}"`;
}

export function parseIfNoneMatch(header: string | null | undefined): string[] {
  if (!header) {
    return [];
  }

  const trimmed = header.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const result: string[] = [];
  const parts = trimmed.split(',');

  for (let idx = 0; idx < parts.length; idx++) {
    const part = parts[idx];
    if (part !== undefined) {
      const token = part.trim();
      if (token.length > 0) {
        result.push(token);
      }
    }
  }

  return result;
}

function extractOpaqueTag(tag: string): string {
  const trimmed = tag.trim();
  if (trimmed.startsWith('W/"') && trimmed.endsWith('"') && trimmed.length >= 4) {
    return trimmed.slice(3, -1);
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function matchesIfNoneMatch(
  ifNoneMatchHeader: string | null | undefined,
  currentEtag: string,
): boolean {
  if (!ifNoneMatchHeader || currentEtag.length === 0) {
    return false;
  }

  const tags = parseIfNoneMatch(ifNoneMatchHeader);
  if (tags.length === 0) {
    return false;
  }

  const currentOpaque = extractOpaqueTag(currentEtag);

  for (let idx = 0; idx < tags.length; idx++) {
    const candidate = tags[idx];
    if (candidate === '*') {
      return true;
    }
    if (candidate !== undefined && extractOpaqueTag(candidate) === currentOpaque) {
      return true;
    }
  }

  return false;
}
