import type { CSSProperties, ImgHTMLAttributes, Ref } from 'react';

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

export function Image(props: ImageProps) {
  return <img alt={props.alt} {...props} />;
}
