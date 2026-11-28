export interface DeriveUserScopeOptions {
  request: Request;
  resolveUserScope?: (req: Request) => Promise<string> | string;
  sessionUser?: unknown;
  userScopeSecret?: string;
}

async function computeUserScopeHmac(userId: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(userId));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function deriveUserScope(options: DeriveUserScopeOptions): Promise<string> {
  if (options.resolveUserScope) {
    return await options.resolveUserScope(options.request);
  }
  if (
    options.sessionUser !== undefined &&
    options.sessionUser !== null &&
    options.userScopeSecret
  ) {
    const userId =
      typeof options.sessionUser === 'object' && 'id' in options.sessionUser
        ? String((options.sessionUser as { id: unknown }).id)
        : String(options.sessionUser);
    if (userId.length > 0) {
      return `hmac_${await computeUserScopeHmac(userId, options.userScopeSecret)}`;
    }
  }
  return 'guest';
}
