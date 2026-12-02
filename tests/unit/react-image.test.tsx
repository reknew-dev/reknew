import { act, fireEvent, render } from '@testing-library/react';
import { createRef } from 'react';
import * as reactDom from 'react-dom';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureImages, Image } from '../../packages/reknew/src/runtime/react/image';
import { handleImageRequest } from '../../packages/reknew/src/server';

vi.mock('react-dom', async () => {
  const actual = await vi.importActual<typeof reactDom>('react-dom');
  return {
    ...actual,
    preload: vi.fn(),
  };
});

describe('<Image> component', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    configureImages({});
  });

  it('generates 1x and 2x descriptor when sizes is omitted (Rule 1)', () => {
    const { container } = render(
      <Image src="/images/hero.jpg" alt="Hero image" width={400} height={300} />,
    );

    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe('/images/hero.jpg');
    expect(img?.getAttribute('alt')).toBe('Hero image');
    expect(img?.getAttribute('width')).toBe('400');
    expect(img?.getAttribute('height')).toBe('300');
    expect(img?.getAttribute('srcset')).toBe(
      '/_reknew/image?url=%2Fimages%2Fhero.jpg&w=400&q=80 1x, /_reknew/image?url=%2Fimages%2Fhero.jpg&w=800&q=80 2x',
    );
    expect(img?.getAttribute('sizes')).toBeNull();
    expect(img?.getAttribute('loading')).toBe('lazy');
    expect(img?.getAttribute('decoding')).toBe('async');
  });

  it('generates breakpoint w descriptor when sizes is provided (Rule 2)', () => {
    const { container } = render(
      <Image src="/images/banner.jpg" alt="Banner image" sizes="(max-width: 768px) 100vw, 50vw" />,
    );

    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    const srcset = img?.getAttribute('srcset');
    expect(srcset).toBe(
      '/_reknew/image?url=%2Fimages%2Fbanner.jpg&w=384&q=80 384w, /_reknew/image?url=%2Fimages%2Fbanner.jpg&w=640&q=80 640w, /_reknew/image?url=%2Fimages%2Fbanner.jpg&w=750&q=80 750w, /_reknew/image?url=%2Fimages%2Fbanner.jpg&w=1080&q=80 1080w, /_reknew/image?url=%2Fimages%2Fbanner.jpg&w=1200&q=80 1200w, /_reknew/image?url=%2Fimages%2Fbanner.jpg&w=1920&q=80 1920w',
    );
    expect(img?.getAttribute('sizes')).toBe('(max-width: 768px) 100vw, 50vw');
  });

  it('supports custom loader function for srcset generation', () => {
    const { container } = render(
      <Image
        src="/assets/photo.png"
        alt="Custom CDN photo"
        width={300}
        quality={90}
        loader={({ src, width, quality }) =>
          `https://cdn.example.com${src}?width=${width}&q=${quality}`
        }
      />,
    );

    const img = container.querySelector('img');
    expect(img?.getAttribute('srcset')).toBe(
      'https://cdn.example.com/assets/photo.png?width=300&q=90 1x, https://cdn.example.com/assets/photo.png?width=600&q=90 2x',
    );
  });

  it('invokes react-dom preload() and sets high priority when priority is true (Rule 3)', () => {
    const { container } = render(
      <Image src="/images/lcp.jpg" alt="LCP image" width={600} priority />,
    );

    const img = container.querySelector('img');
    expect(img?.getAttribute('fetchpriority')).toBe('high');
    expect(img?.getAttribute('loading')).toBe('eager');

    expect(reactDom.preload).toHaveBeenCalledWith('/images/lcp.jpg', {
      as: 'image',
      imageSrcSet:
        '/_reknew/image?url=%2Fimages%2Flcp.jpg&w=600&q=80 1x, /_reknew/image?url=%2Fimages%2Flcp.jpg&w=1200&q=80 2x',
      imageSizes: undefined,
      fetchPriority: 'high',
    });
  });

  it('passes ref directly without React.forwardRef wrapper', () => {
    const ref = createRef<HTMLImageElement>();
    render(<Image ref={ref} src="/images/ref.jpg" alt="Ref image" />);

    expect(ref.current).toBeInstanceOf(HTMLImageElement);
    expect(ref.current?.getAttribute('src')).toBe('/images/ref.jpg');
  });

  it('reuses previous resource entry background when placeholder="reuse" and clears it on load', () => {
    const mockEntries: Partial<PerformanceResourceTiming>[] = [
      { name: '/images/thumbnail.jpg?w=100&q=50' },
      { name: '/images/gallery.jpg?w=80' },
    ];

    const bufferSpy = vi.fn();
    Object.defineProperty(window.performance, 'setResourceTimingBufferSize', {
      value: bufferSpy,
      configurable: true,
      writable: true,
    });

    vi.spyOn(window.performance, 'getEntriesByType').mockReturnValue(
      mockEntries as PerformanceEntryList,
    );

    const { container } = render(
      <Image src="/images/gallery.jpg?w=1200" alt="Gallery detail" placeholder="reuse" />,
    );

    expect(bufferSpy).toHaveBeenCalledWith(1000);
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.style.backgroundImage).toContain('/images/gallery.jpg?w=80');
    expect(img?.style.backgroundSize).toBe('cover');

    if (img) {
      fireEvent.load(img);
    }
    expect(img?.style.backgroundImage).toBe('');
  });

  it('hydrates without mismatch when placeholder="reuse" and applies backgroundImage only after mount', async () => {
    const mockEntries: Partial<PerformanceResourceTiming>[] = [{ name: '/images/hero.jpg?w=80' }];
    vi.spyOn(window.performance, 'getEntriesByType').mockReturnValue(
      mockEntries as PerformanceEntryList,
    );

    const ssrHtml = renderToString(
      <Image src="/images/hero.jpg?w=1200" alt="Hero" placeholder="reuse" />,
    );
    expect(ssrHtml).not.toContain('background-image');

    const container = document.createElement('div');
    container.innerHTML = ssrHtml;
    document.body.appendChild(container);

    let root: ReturnType<typeof hydrateRoot> | undefined;
    try {
      await act(async () => {
        root = hydrateRoot(
          container,
          <Image src="/images/hero.jpg?w=1200" alt="Hero" placeholder="reuse" />,
        );
      });

      const img = container.querySelector('img');
      expect(img?.style.backgroundImage).toContain('/images/hero.jpg?w=80');
    } finally {
      await act(async () => {
        root?.unmount();
      });
      container.remove();
    }
  });

  it('matches normalized absolute URLs without self-matching or prefix collisions, resets on src change, and skips already-complete images', () => {
    const mockEntries: Partial<PerformanceResourceTiming>[] = [
      { name: `${window.location.origin}/images/hero.jpg?w=80` },
      { name: `${window.location.origin}/images/hero.jpg.bak?w=40` },
      { name: `${window.location.origin}/images/hero.jpg?w=1200` },
      { name: `${window.location.origin}/images/second.jpg?w=80` },
    ];
    vi.spyOn(window.performance, 'getEntriesByType').mockReturnValue(
      mockEntries as PerformanceEntryList,
    );

    const { container, rerender } = render(
      <Image src="/images/hero.jpg?w=1200" alt="Hero" placeholder="reuse" />,
    );
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.style.backgroundImage).toContain('/images/hero.jpg?w=80');
    expect(img?.style.backgroundImage).not.toContain('w=1200');
    expect(img?.style.backgroundImage).not.toContain('.bak');

    if (img) {
      fireEvent.load(img);
    }
    expect(img?.style.backgroundImage).toBe('');

    rerender(<Image src="/images/second.jpg?w=1200" alt="Second" placeholder="reuse" />);
    expect(img?.style.backgroundImage).toContain('/images/second.jpg?w=80');

    const alreadyCachedContainer = document.createElement('div');
    document.body.appendChild(alreadyCachedContainer);
    const originalCompleteDesc = Object.getOwnPropertyDescriptor(
      HTMLImageElement.prototype,
      'complete',
    );
    const originalNaturalWidthDesc = Object.getOwnPropertyDescriptor(
      HTMLImageElement.prototype,
      'naturalWidth',
    );
    Object.defineProperty(HTMLImageElement.prototype, 'complete', {
      configurable: true,
      get: () => true,
    });
    Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', {
      configurable: true,
      get: () => 800,
    });

    try {
      const cachedResult = render(
        <Image src="/images/hero.jpg?w=1200" alt="Cached" placeholder="reuse" />,
        { container: alreadyCachedContainer },
      );
      const cachedImg = cachedResult.container.querySelector('img');
      expect(cachedImg?.style.backgroundImage).toBe('');
    } finally {
      if (originalCompleteDesc) {
        Object.defineProperty(HTMLImageElement.prototype, 'complete', originalCompleteDesc);
      }
      if (originalNaturalWidthDesc) {
        Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', originalNaturalWidthDesc);
      }
      alreadyCachedContainer.remove();
    }
  });

  it('ignores cross-origin resource timing entries, inserts query params before #hash, and runs React 19 ref cleanup', () => {
    const mockEntries: Partial<PerformanceResourceTiming>[] = [
      {
        name: 'https://evil-cdn.example/images/hero.jpg?w=80',
        initiatorType: 'img',
      },
    ];
    vi.spyOn(window.performance, 'getEntriesByType').mockReturnValue(
      mockEntries as PerformanceEntryList,
    );

    const refCleanup = vi.fn();
    const refCallback = vi.fn(() => refCleanup);

    const { container, unmount } = render(
      <Image
        src="/images/hero.jpg#hero-anchor"
        alt="Hash Hero"
        width={640}
        placeholder="reuse"
        ref={refCallback}
      />,
    );

    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.style.backgroundImage).toBe('');
    expect(img?.getAttribute('srcset')).toContain(
      '/_reknew/image?url=%2Fimages%2Fhero.jpg&w=640&q=80#hero-anchor 1x',
    );

    unmount();
    expect(refCleanup).toHaveBeenCalledTimes(1);
  });

  it('invokes callback ref(null) on unmount when ref callback returns no cleanup', () => {
    const refCalls: Array<HTMLImageElement | null> = [];
    const { unmount } = render(
      <Image
        src="/images/plain.jpg"
        alt="Plain"
        width={320}
        ref={(node) => {
          refCalls.push(node);
        }}
      />,
    );

    expect(refCalls[0]).not.toBeNull();
    unmount();
    expect(refCalls[refCalls.length - 1]).toBeNull();
  });

  it('skips built-in srcset generation for data: and blob: URLs while preserving src', () => {
    const { container } = render(
      <div>
        <Image src="data:image/png;base64,AAA" alt="Data Image" width={200} />
        <Image src="blob:https://example.com/123" alt="Blob Image" width={200} />
      </div>,
    );

    const imgs = container.querySelectorAll('img');
    expect(imgs).toHaveLength(2);
    expect(imgs[0]?.getAttribute('src')).toBe('data:image/png;base64,AAA');
    expect(imgs[0]?.getAttribute('srcset')).toBeNull();
    expect(imgs[1]?.getAttribute('src')).toBe('blob:https://example.com/123');
    expect(imgs[1]?.getAttribute('srcset')).toBeNull();
  });

  it('overwrites existing w and q query parameters without duplicating them in srcset', () => {
    const { container } = render(
      <Image src="/images/gallery.jpg?w=1200&q=50&fit=cover" alt="x" width={400} />,
    );

    const img = container.querySelector('img');
    expect(img?.getAttribute('srcset')).toBe(
      '/_reknew/image?url=%2Fimages%2Fgallery.jpg%3Fw%3D1200%26q%3D50%26fit%3Dcover&w=400&q=80 1x, /_reknew/image?url=%2Fimages%2Fgallery.jpg%3Fw%3D1200%26q%3D50%26fit%3Dcover&w=800&q=80 2x',
    );
  });

  it('uses global breakpoints configured via configureImages()', () => {
    configureImages({ breakpoints: [320, 640] });

    const { container } = render(<Image src="/a.jpg" alt="a" sizes="100vw" />);
    const img = container.querySelector('img');
    expect(img?.getAttribute('srcset')).toBe(
      '/_reknew/image?url=%2Fa.jpg&w=320&q=80 320w, /_reknew/image?url=%2Fa.jpg&w=640&q=80 640w',
    );
  });

  it('reuses prior /_reknew/image?url=... resource entries when placeholder="reuse" renders full-size src', () => {
    const mockEntries: Partial<PerformanceResourceTiming>[] = [
      {
        name: `${window.location.origin}/_reknew/image?url=%2Fimages%2Fcover.jpg&w=384&q=80`,
        initiatorType: 'img',
      },
    ];
    vi.spyOn(window.performance, 'getEntriesByType').mockReturnValue(
      mockEntries as PerformanceEntryList,
    );

    const { container } = render(<Image src="/images/cover.jpg" alt="Cover" placeholder="reuse" />);
    const img = container.querySelector('img');
    expect(img?.style.backgroundImage).toContain(
      '/_reknew/image?url=%2Fimages%2Fcover.jpg&w=384&q=80',
    );
  });

  it('snaps built-in 1x and 2x widths up to DEFAULT_ALLOWED_WIDTHS and passes handleImageRequest validation', async () => {
    const { container } = render(<Image src="/card.jpg" alt="Card" width={450} height={300} />);
    const img = container.querySelector('img');
    const srcset = img?.getAttribute('srcset') ?? '';

    expect(srcset).toBe(
      '/_reknew/image?url=%2Fcard.jpg&w=480&q=80 1x, /_reknew/image?url=%2Fcard.jpg&w=1024&q=80 2x',
    );

    const urls = srcset.split(', ').map((part) => part.split(' ')[0] ?? '');
    for (const url of urls) {
      const res = await handleImageRequest(new Request(`https://example.com${url}`), {
        loadLocalAsset: async () => ({
          bytes: new Uint8Array([1, 2, 3]),
          contentType: 'image/jpeg',
        }),
      });
      expect(res.status).toBe(200);
    }
  });

  it('snaps built-in 1x and 2x widths up against custom breakpoints configured via configureImages()', () => {
    configureImages({ breakpoints: [320, 640, 1280] });

    const { container } = render(<Image src="/card.jpg" alt="Card" width={450} />);
    const img = container.querySelector('img');
    expect(img?.getAttribute('srcset')).toBe(
      '/_reknew/image?url=%2Fcard.jpg&w=640&q=80 1x, /_reknew/image?url=%2Fcard.jpg&w=1280&q=80 2x',
    );
  });

  it('passes exact un-snapped 1x and 2x widths to custom loader functions', () => {
    const { container } = render(
      <Image
        src="/card.jpg"
        alt="Custom Card"
        width={450}
        quality={85}
        loader={({ src, width, quality }) =>
          `https://cdn.example.com${src}?w=${width}&q=${quality}`
        }
      />,
    );

    const img = container.querySelector('img');
    expect(img?.getAttribute('srcset')).toBe(
      'https://cdn.example.com/card.jpg?w=450&q=85 1x, https://cdn.example.com/card.jpg?w=900&q=85 2x',
    );
  });
});
