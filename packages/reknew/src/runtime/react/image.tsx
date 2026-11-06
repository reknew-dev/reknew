import type { CSSProperties, ImgHTMLAttributes, Ref } from 'react';
import { preload } from 'react-dom';

const DEFAULT_BREAKPOINTS = [640, 750, 828, 1080, 1200, 1920, 2048, 3840];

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
  style?: CSSProperties;
  ref?: Ref<HTMLImageElement>;
}

function buildImageUrl(src: string, width: number, quality: number): string {
  const separator = src.includes('?') ? '&' : '?';
  return `${src}${separator}w=${width}&q=${quality}`;
}

function findReusedImageSource(src: string): string | undefined {
  if (typeof window === 'undefined' || typeof window.performance?.getEntriesByType !== 'function') {
    return undefined;
  }

  const baseSrc = src.split('?')[0] ?? src;
  const entries = window.performance.getEntriesByType('resource');

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.name?.includes(baseSrc) && entry.name !== src) {
      return entry.name;
    }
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
  loading: loadingProp,
  decoding: decodingProp,
  style: styleProp,
  ref,
  ...restProps
}: ImageProps) {
  let srcset: string | undefined;

  if (sizes) {
    srcset = breakpoints.map((bp) => `${buildImageUrl(src, bp, quality)} ${bp}w`).join(', ');
  } else if (typeof width === 'number') {
    srcset = `${buildImageUrl(src, width, quality)} 1x, ${buildImageUrl(src, width * 2, quality)} 2x`;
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
  if (placeholder === 'reuse') {
    const reusedSrc = findReusedImageSource(src);
    if (reusedSrc) {
      computedStyle = {
        backgroundImage: `url("${reusedSrc}")`,
        backgroundSize: 'cover',
        ...styleProp,
      };
    }
  }

  return (
    <img
      ref={ref}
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
      {...restProps}
    />
  );
}
