export function parseCookieHeader(cookieHeader: string | null): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  if (!cookieHeader) {
    return result;
  }
  for (const pair of cookieHeader.split(';')) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const name = pair.slice(0, eqIdx).trim();
    const rawVal = pair.slice(eqIdx + 1).trim();
    if (!name || Object.hasOwn(result, name)) {
      continue;
    }
    try {
      result[name] = decodeURIComponent(rawVal);
    } catch {
      result[name] = rawVal;
    }
  }
  return result;
}
