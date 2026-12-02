import { describe, expect, it, vi } from 'vitest';
import { createEdgeHandler, handleImageRequest } from '../../packages/reknew/src/server';

describe('/_reknew/image handleImageRequest', () => {
  it('rejects disallowed widths (400), invalid quality (400), missing url (400), and non-GET/HEAD methods (405)', async () => {
    const postRes = await handleImageRequest(
      new Request('https://example.com/_reknew/image?url=%2Fa.jpg&w=384&q=80', { method: 'POST' }),
    );
    expect(postRes.status).toBe(405);

    const missingUrlRes = await handleImageRequest(
      new Request('https://example.com/_reknew/image?w=384&q=80'),
    );
    expect(missingUrlRes.status).toBe(400);

    const badWidthRes = await handleImageRequest(
      new Request('https://example.com/_reknew/image?url=%2Fa.jpg&w=999&q=80'),
    );
    expect(badWidthRes.status).toBe(400);

    const badQualityRes = await handleImageRequest(
      new Request('https://example.com/_reknew/image?url=%2Fa.jpg&w=384&q=150'),
    );
    expect(badQualityRes.status).toBe(400);
  });

  it('blocks unlisted remoteDomains and private/metadata IPs with 403 Forbidden (SSRF guard)', async () => {
    const evilRes = await handleImageRequest(
      new Request(
        'https://example.com/_reknew/image?url=https%3A%2F%2Fevil.com%2Fa.jpg&w=384&q=80',
      ),
    );
    expect(evilRes.status).toBe(403);

    const metadataRes = await handleImageRequest(
      new Request(
        'https://example.com/_reknew/image?url=http%3A%2F%2F169.254.169.254%2Fmeta&w=384&q=80',
      ),
      { remoteDomains: ['169.254.169.254'] },
    );
    expect(metadataRes.status).toBe(403);

    const localhostRes = await handleImageRequest(
      new Request(
        'https://example.com/_reknew/image?url=http%3A%2F%2Flocalhost%3A3000%2Fa.jpg&w=384&q=80',
      ),
      { remoteDomains: ['localhost'] },
    );
    expect(localhostRes.status).toBe(403);

    const privateIpRes = await handleImageRequest(
      new Request('https://example.com/_reknew/image?url=http%3A%2F%2F10.0.0.1%2Fa.jpg&w=384&q=80'),
      { remoteDomains: ['10.0.0.1'] },
    );
    expect(privateIpRes.status).toBe(403);
  });

  it('rejects local path traversal attempts without invoking loadLocalAsset', async () => {
    const loadLocalAsset = vi.fn(async () => ({
      bytes: new Uint8Array([1, 2, 3]),
      contentType: 'image/png',
    }));

    const relTraversalRes = await handleImageRequest(
      new Request('https://example.com/_reknew/image?url=..%2F..%2Fetc%2Fpasswd&w=384&q=80'),
      { loadLocalAsset },
    );
    expect([400, 403]).toContain(relTraversalRes.status);

    const rootedTraversalRes = await handleImageRequest(
      new Request('https://example.com/_reknew/image?url=%2F..%2F..%2Fetc%2Fpasswd&w=384&q=80'),
      { loadLocalAsset },
    );
    expect([400, 403]).toContain(rootedTraversalRes.status);
    expect(loadLocalAsset).not.toHaveBeenCalled();
  });

  it('negotiates Accept image/webp, runs transformImage for 2x widths, and sets immutable cache headers', async () => {
    const srcBytes = new Uint8Array([10, 20, 30]);
    const outBytes = new Uint8Array([99, 98, 97]);
    const loadLocalAsset = vi.fn(async (pathname: string) =>
      pathname === '/images/hero.jpg' ? { bytes: srcBytes, contentType: 'image/jpeg' } : null,
    );
    const transformImage = vi.fn(async () => ({
      bytes: outBytes,
      contentType: 'image/webp',
    }));

    const res = await handleImageRequest(
      new Request('https://example.com/_reknew/image?url=%2Fimages%2Fhero.jpg&w=768&q=85', {
        headers: { accept: 'image/webp,image/png,*/*' },
      }),
      {
        allowedWidths: [384, 640],
        loadLocalAsset,
        transformImage,
      },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/webp');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(res.headers.get('Vary')).toBe('Accept');
    expect(transformImage).toHaveBeenCalledWith({
      bytes: srcBytes,
      width: 768,
      quality: 85,
      format: 'webp',
    });
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(outBytes);
  });

  it('falls back to original bytes when transformer is absent and adds sandbox CSP for SVG assets', async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71]);
    const svgBytes = new TextEncoder().encode('<svg><script>alert(1)</script></svg>');

    const pngRes = await handleImageRequest(
      new Request('https://example.com/_reknew/image?url=%2Flogo.png&w=384&q=80', {
        headers: { accept: 'image/avif,image/webp,*/*' },
      }),
      {
        loadLocalAsset: async () => ({ bytes: pngBytes, contentType: 'image/png' }),
      },
    );
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get('Content-Type')).toBe('image/png');
    expect(new Uint8Array(await pngRes.arrayBuffer())).toEqual(pngBytes);

    const svgRes = await handleImageRequest(
      new Request('https://example.com/_reknew/image?url=%2Ficon.svg&w=384&q=80', {
        headers: { accept: 'image/webp,*/*' },
      }),
      {
        loadLocalAsset: async () => ({ bytes: svgBytes, contentType: 'image/svg+xml' }),
      },
    );
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get('Content-Type')).toBe('image/svg+xml');
    expect(svgRes.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    expect(new Uint8Array(await svgRes.arrayBuffer())).toEqual(svgBytes);
  });

  it('dispatches /_reknew/image through createEdgeHandler using images options', async () => {
    const handler = createEdgeHandler({
      manifest: {
        routes: [],
        match: () => null,
      },
      images: {
        breakpoints: [320, 640],
        loadLocalAsset: async (p) =>
          p === '/hero.png'
            ? { bytes: new Uint8Array([1, 2, 3, 4]), contentType: 'image/png' }
            : null,
      },
    });

    const res = await handler.fetch(
      new Request('https://edge.example.com/_reknew/image?url=%2Fhero.png&w=320&q=80'),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
  });

  it('rejects non-image source MIME types with 415 Unsupported Media Type', async () => {
    const htmlRes = await handleImageRequest(
      new Request('https://example.com/_reknew/image?url=%2Fevil.html&w=384&q=80'),
      {
        loadLocalAsset: async () => ({
          bytes: new TextEncoder().encode('<script>alert(1)</script>'),
          contentType: 'text/html; charset=utf-8',
        }),
      },
    );
    expect(htmlRes.status).toBe(415);

    const jsRes = await handleImageRequest(
      new Request('https://example.com/_reknew/image?url=%2Fevil.js&w=384&q=80'),
      {
        loadLocalAsset: async () => ({
          bytes: new TextEncoder().encode('alert(1)'),
          contentType: 'application/javascript',
        }),
      },
    );
    expect(jsRes.status).toBe(415);
  });

  it('enforces sandbox CSP on all image responses including PNG and transformed WebP', async () => {
    const pngRes = await handleImageRequest(
      new Request('https://example.com/_reknew/image?url=%2Flogo.png&w=384&q=80'),
      {
        loadLocalAsset: async () => ({
          bytes: new Uint8Array([137, 80, 78, 71]),
          contentType: 'image/png',
        }),
      },
    );
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");

    const webpRes = await handleImageRequest(
      new Request('https://example.com/_reknew/image?url=%2Fphoto.jpg&w=384&q=80', {
        headers: { accept: 'image/webp,*/*' },
      }),
      {
        loadLocalAsset: async () => ({
          bytes: new Uint8Array([1, 2, 3]),
          contentType: 'image/jpeg',
        }),
        transformImage: async () => ({
          bytes: new Uint8Array([4, 5, 6]),
          contentType: 'image/webp',
        }),
      },
    );
    expect(webpRes.status).toBe(200);
    expect(webpRes.headers.get('Content-Type')).toBe('image/webp');
    expect(webpRes.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
  });
});
