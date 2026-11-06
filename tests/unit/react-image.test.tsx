import { render } from '@testing-library/react';
import { createRef } from 'react';
import * as reactDom from 'react-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Image } from '../../packages/reknew/src/runtime/react/image';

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
      '/images/hero.jpg?w=400&q=80 1x, /images/hero.jpg?w=800&q=80 2x',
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
    expect(srcset).toContain('/images/banner.jpg?w=640&q=80 640w');
    expect(srcset).toContain('/images/banner.jpg?w=1200&q=80 1200w');
    expect(srcset).toContain('/images/banner.jpg?w=1920&q=80 1920w');
    expect(img?.getAttribute('sizes')).toBe('(max-width: 768px) 100vw, 50vw');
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
      imageSrcSet: '/images/lcp.jpg?w=600&q=80 1x, /images/lcp.jpg?w=1200&q=80 2x',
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

  it('reuses previous resource entry background when placeholder="reuse"', () => {
    const mockEntries: Partial<PerformanceResourceTiming>[] = [
      { name: '/images/thumbnail.jpg?w=100&q=50' },
      { name: '/images/gallery.jpg?w=80' },
    ];

    vi.spyOn(window.performance, 'getEntriesByType').mockReturnValue(
      mockEntries as PerformanceEntryList,
    );

    const { container } = render(
      <Image src="/images/gallery.jpg?w=1200" alt="Gallery detail" placeholder="reuse" />,
    );

    const img = container.querySelector('img');
    expect(img?.style.backgroundImage).toContain('/images/gallery.jpg?w=80');
    expect(img?.style.backgroundSize).toBe('cover');
  });
});
