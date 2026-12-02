import type { CSSProperties, ImgHTMLAttributes, Ref, SyntheticEvent } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { preload } from 'react-dom';

const DEFAULT_BREAKPOINTS = [384, 640, 750, 1080, 1200, 1920];
const DEFAULT_ALLOWED_WIDTHS = [
  16, 32, 48, 64, 96, 128, 200, 256, 300, 384, 400, 480, 500, 600, 640, 750, 800, 828, 1024, 1080,
  1200, 1920, 2048, 3840,
];
const IMAGE_CONFIG_SYMBOL = Symbol.for('reknew.ImageConfig');

function snapToAllowedWidth(requested: number, allowed: readonly number[]): number {
  if (allowed.length === 0) {
    return requested;
  }
  const sorted = Array.from(new Set(allowed)).sort((a, b) => a - b);
  for (const candidate of sorted) {
    if (candidate >= requested) {
      return candidate;
    }
  }
  return sorted[sorted.length - 1] ?? requested;
}

export type ImageLoader = (params: { src: string; width: number; quality: number }) => string;

export interface ImageConfig {
  breakpoints?: number[];
  loader?: 'built-in' | ImageLoader;
}

export function configureImages(config: ImageConfig): void {
  (globalThis as Record<symbol, ImageConfig | undefined>)[IMAGE_CONFIG_SYMBOL] = { ...config };
}

export function getImageConfig(): ImageConfig {
  return (globalThis as Record<symbol, ImageConfig | undefined>)[IMAGE_CONFIG_SYMBOL] ?? {};
}

export interface ImageProps
  extends Omit<ImgHTMLAttributes<HTMLImageElement>, 'placeholder' | 'ref'> {
  src: string;
  alt: string;
  width?: number;
  height?: number;
  sizes?: string;
  priority?: boolean;
  placeholder?: 'empty' | 'reuse';
  quality?: number;
  breakpoints?: number[];
  loader?: 'built-in' | ImageLoader;
  style?: CSSProperties;
  ref?: Ref<HTMLImageElement>;
}

function buildImageUrl(
  src: string,
  width: number,
  quality: number,
  loader?: 'built-in' | ImageLoader,
): string {
  if (typeof loader === 'function') {
    return loader({ src, width, quality });
  }
  const hashIndex = src.indexOf('#');
  const basePart = hashIndex !== -1 ? src.slice(0, hashIndex) : src;
  const hashPart = hashIndex !== -1 ? src.slice(hashIndex) : '';
  const searchParams = new URLSearchParams();
  searchParams.set('url', basePart);
  searchParams.set('w', String(width));
  searchParams.set('q', String(quality));
  return `/_reknew/image?${searchParams.toString()}${hashPart}`;
}

function findReusedImageSource(src: string): string | undefined {
  if (typeof window === 'undefined' || typeof window.performance?.getEntriesByType !== 'function') {
    return undefined;
  }

  window.performance.setResourceTimingBufferSize?.(1000);

  let targetUrl: URL;
  try {
    targetUrl = new URL(src, window.location.origin);
  } catch {
    return undefined;
  }

  const entries = window.performance.getEntriesByType('resource');

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i] as (PerformanceEntry & { initiatorType?: string }) | undefined;
    if (!entry?.name) {
      continue;
    }
    if (entry.initiatorType && entry.initiatorType !== 'img') {
      continue;
    }
    try {
      const entryUrl = new URL(entry.name, window.location.origin);
      if (entryUrl.origin !== targetUrl.origin || entryUrl.href === targetUrl.href) {
        continue;
      }
      let candidatePathname = entryUrl.pathname;
      if (entryUrl.pathname === '/_reknew/image') {
        const wrappedUrl = entryUrl.searchParams.get('url');
        if (!wrappedUrl) {
          continue;
        }
        const resolvedWrapped = new URL(wrappedUrl, window.location.origin);
        if (resolvedWrapped.origin !== targetUrl.origin) {
          continue;
        }
        candidatePathname = resolvedWrapped.pathname;
      }
      if (candidatePathname === targetUrl.pathname) {
        return entry.name;
      }
    } catch {}
  }

  return undefined;
}

export function Image({
  src,
  alt,
  width,
  height,
  sizes,
  priority = false,
  placeholder = 'empty',
  quality = 80,
  breakpoints,
  loader,
  loading: loadingProp,
  decoding: decodingProp,
  style: styleProp,
  onLoad,
  ref,
  ...restProps
}: ImageProps) {
  const localImgRef = useRef<HTMLImageElement | null>(null);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const isLoaded = loadedSrc === src;
  const [reused, setReused] = useState<{ forSrc: string; url: string } | null>(null);
  const reusedSrc = reused?.forSrc === src ? reused.url : undefined;

  const mergedRef = useCallback(
    (node: HTMLImageElement | null) => {
      localImgRef.current = node;
      let refCleanup: (() => void) | undefined;
      if (typeof ref === 'function') {
        const result = ref(node);
        if (typeof result === 'function') {
          refCleanup = result;
        }
      } else if (ref && typeof ref === 'object') {
        (ref as { current: HTMLImageElement | null }).current = node;
      }
      return () => {
        localImgRef.current = null;
        if (typeof refCleanup === 'function') {
          refCleanup();
        } else if (typeof ref === 'function') {
          ref(null);
        } else if (ref && typeof ref === 'object') {
          (ref as { current: HTMLImageElement | null }).current = null;
        }
      };
    },
    [ref],
  );

  useEffect(() => {
    if (placeholder !== 'reuse' || isLoaded) {
      setReused(null);
      return;
    }
    if (localImgRef.current?.complete && localImgRef.current.naturalWidth > 0) {
      setLoadedSrc(src);
      setReused(null);
      return;
    }
    const found = findReusedImageSource(src);
    setReused(found ? { forSrc: src, url: found } : null);
  }, [placeholder, isLoaded, src]);

  const globalConfig = getImageConfig();
  const resolvedBreakpoints = breakpoints ?? globalConfig.breakpoints ?? DEFAULT_BREAKPOINTS;
  const resolvedLoader = loader ?? globalConfig.loader ?? 'built-in';
  const hasCustomBreakpoints = breakpoints !== undefined || globalConfig.breakpoints !== undefined;

  const isNonTransformableSrc = /^(?:data:|blob:)/i.test(src.trim());
  let srcset: string | undefined;

  if (!(resolvedLoader === 'built-in' && isNonTransformableSrc)) {
    if (sizes) {
      srcset = resolvedBreakpoints
        .map((bp) => `${buildImageUrl(src, bp, quality, resolvedLoader)} ${bp}w`)
        .join(', ');
    } else if (typeof width === 'number') {
      if (resolvedLoader === 'built-in') {
        const allowedForSnap = hasCustomBreakpoints
          ? [...resolvedBreakpoints, ...resolvedBreakpoints.map((w) => w * 2)]
          : DEFAULT_ALLOWED_WIDTHS;
        const w1x = snapToAllowedWidth(width, allowedForSnap);
        const w2x = snapToAllowedWidth(width * 2, allowedForSnap);
        srcset = `${buildImageUrl(src, w1x, quality, resolvedLoader)} 1x, ${buildImageUrl(src, w2x, quality, resolvedLoader)} 2x`;
      } else {
        srcset = `${buildImageUrl(src, width, quality, resolvedLoader)} 1x, ${buildImageUrl(src, width * 2, quality, resolvedLoader)} 2x`;
      }
    }
  }

  if (priority) {
    preload(src, {
      as: 'image',
      imageSrcSet: srcset,
      imageSizes: sizes,
      fetchPriority: 'high',
    });
  }

  const computedLoading = priority ? 'eager' : (loadingProp ?? 'lazy');
  const computedDecoding = priority ? undefined : (decodingProp ?? 'async');
  const computedFetchPriority = priority ? 'high' : undefined;

  let computedStyle = styleProp;
  if (placeholder === 'reuse' && !isLoaded && reusedSrc) {
    const escapedReusedSrc = reusedSrc.replace(/["\\\n\r]/g, '\\$&');
    computedStyle = {
      backgroundImage: `url("${escapedReusedSrc}")`,
      backgroundSize: 'cover',
      ...styleProp,
    };
  }

  const handleLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    if (placeholder === 'reuse') {
      setLoadedSrc(src);
    }
    onLoad?.(event);
  };

  return (
    <img
      ref={mergedRef}
      src={src}
      alt={alt}
      width={width}
      height={height}
      sizes={sizes}
      srcSet={srcset}
      loading={computedLoading}
      decoding={computedDecoding}
      fetchPriority={computedFetchPriority}
      style={computedStyle}
      onLoad={handleLoad}
      {...restProps}
    />
  );
}
