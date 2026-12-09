export function validateMutationCsrf(request: Request): Response | null {
  if (request.headers.get('x-reknew-request') !== '1') {
    return new Response('Forbidden: Missing X-Reknew-Request header', { status: 403 });
  }
  const origin = request.headers.get('origin');
  const expectedHost = request.headers.get('host') ?? new URL(request.url).host;
  if (origin && expectedHost) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== expectedHost) {
        return new Response('Forbidden: Origin mismatch', { status: 403 });
      }
    } catch {
      return new Response('Forbidden: Invalid Origin', { status: 403 });
    }
  }
  return null;
}
