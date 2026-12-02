export type ReadBodyResult = { ok: true; text: string } | { ok: false; reason: 'too_large' };

export type ReadBytesResult = { ok: true; bytes: Uint8Array } | { ok: false; reason: 'too_large' };

export async function readBytesWithLimit(
  request: Pick<Request, 'headers' | 'body' | 'arrayBuffer'>,
  maxBytes: number,
): Promise<ReadBytesResult> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
  }

  if (!request.body) {
    const buffer = new Uint8Array(await request.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
    return { ok: true, bytes: buffer };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: 'too_large' };
        }
        chunks.push(value);
      }
    }

    const bytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, bytes };
  } finally {
    reader.releaseLock();
  }
}

export async function readTextWithLimit(
  request: Request,
  maxBytes: number,
): Promise<ReadBodyResult> {
  const result = await readBytesWithLimit(request, maxBytes);
  if (!result.ok) {
    return result;
  }
  return { ok: true, text: new TextDecoder().decode(result.bytes) };
}
