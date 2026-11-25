import type { CSSProperties, ImgHTMLAttributes, Ref, SyntheticEvent } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { preload } from 'react-dom';

const DEFAULT_BREAKPOINTS = [384, 640, 750, 1080, 1200, 1920];

export type ImageLoader = (params: { src: string; width: number; quality: number }) => string;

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
  const separator = src.includes('?') ? '&' : '?';
  return `${src}${separator}w=${width}&q=${quality}`;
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
    const entry = entries[i];
    if (!entry?.name) {
      continue;
    }
    try {
      const entryUrl = new URL(entry.name, window.location.origin);
      if (entryUrl.pathname === targetUrl.pathname && entryUrl.href !== targetUrl.href) {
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
  breakpoints = DEFAULT_BREAKPOINTS,
  loader = 'built-in',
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
  const [reusedSrc, setReusedSrc] = useState<string | undefined>(undefined);

  const mergedRef = useCallback(
    (node: HTMLImageElement | null) => {
      localImgRef.current = node;
      if (typeof ref === 'function') {
        return ref(node);
      }
      if (ref && typeof ref === 'object') {
        (ref as { current: HTMLImageElement | null }).current = node;
      }
      return undefined;
    },
    [ref],
  );

  useEffect(() => {
    if (placeholder !== 'reuse' || isLoaded) {
      setReusedSrc(undefined);
      return;
    }
    if (localImgRef.current?.complete && localImgRef.current.naturalWidth > 0) {
      setLoadedSrc(src);
      setReusedSrc(undefined);
      return;
    }
    setReusedSrc(findReusedImageSource(src));
  }, [placeholder, isLoaded, src]);

  let srcset: string | undefined;

  if (sizes) {
    srcset = breakpoints
      .map((bp) => `${buildImageUrl(src, bp, quality, loader)} ${bp}w`)
      .join(', ');
  } else if (typeof width === 'number') {
    srcset = `${buildImageUrl(src, width, quality, loader)} 1x, ${buildImageUrl(src, width * 2, quality, loader)} 2x`;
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
