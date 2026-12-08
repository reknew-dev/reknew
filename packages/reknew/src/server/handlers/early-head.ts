import { safeJsonSerialize } from '../../runtime/cache/canonical-json';
import { sanitizeHeadAttributes } from '../../runtime/react/head';
import type { CspDirectives } from '../../types';

const DIRECTIVE_KEY_MAP: Record<keyof CspDirectives, string> = {
  defaultSrc: 'default-src',
  scriptSrc: 'script-src',
  styleSrc: 'style-src',
  imgSrc: 'img-src',
  fontSrc: 'font-src',
  connectSrc: 'connect-src',
  frameSrc: 'frame-src',
  mediaSrc: 'media-src',
  workerSrc: 'worker-src',
  manifestSrc: 'manifest-src',
  objectSrc: 'object-src',
  baseUri: 'base-uri',
};

const EXCLUDED_HTML_ATTR_KEYS = new Set(['lang']);

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Generates a cryptographically secure 16-byte random base64 string for CSP.
 */
export function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte !== undefined) {
      binary += String.fromCharCode(byte);
    }
  }
  return btoa(binary);
}

/**
 * Creates Content-Security-Policy header value with nonce.
 */
export function createCspHeader(nonce: string, customTemplate?: string): string {
  if (customTemplate) {
    return customTemplate.replace(/\{nonce\}/g, nonce);
  }
  return `default-src 'self'; script-src 'self' 'nonce-${nonce}' 'strict-dynamic'; style-src 'self' 'unsafe-inline';`;
}

/**
 * Builds Content-Security-Policy header value from a custom template or declarative directives.
 */
export function buildCspHeader(
  nonce: string,
  options?: { template?: string; directives?: CspDirectives },
): string {
  if (options?.template) {
    return createCspHeader(nonce, options.template);
  }
  if (!options?.directives) {
    return createCspHeader(nonce);
  }

  const directivesMap = new Map<string, string[]>([
    ['default-src', ["'self'"]],
    ['script-src', ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"]],
    ['style-src', ["'self'", "'unsafe-inline'"]],
  ]);

  for (const [key, values] of Object.entries(options.directives)) {
    if (!Array.isArray(values)) {
      continue;
    }
    const directiveName = DIRECTIVE_KEY_MAP[key as keyof CspDirectives];
    if (!directiveName) {
      continue;
    }
    const existing = directivesMap.get(directiveName) ?? [];
    const merged = Array.from(new Set([...existing, ...values]));
    if (merged.length > 0) {
      directivesMap.set(directiveName, merged);
    }
  }

  const serialized: string[] = [];
  for (const [name, values] of directivesMap.entries()) {
    if (values.length > 0) {
      serialized.push(`${name} ${values.join(' ')};`);
    }
  }
  return serialized.join(' ');
}

function formatSafeDocumentAttributes(
  attributes: Record<string, string> | undefined,
  excludeKeys?: Set<string>,
): string {
  if (!attributes) {
    return '';
  }
  let result = '';
  for (const [key, value] of sanitizeHeadAttributes(attributes)) {
    if (excludeKeys?.has(key.toLowerCase())) {
      continue;
    }
    result += ` ${key}="${escapeHtmlAttr(value)}"`;
  }
  return result;
}

export interface EarlyHeadOptions {
  nonce: string;
  headHtml?: string;
  stylesheets?: string[];
  lang?: string;
  rootId?: string;
  htmlAttributes?: Record<string, string>;
  bodyAttributes?: Record<string, string>;
}

/**
 * Generates initial HTML chunk up to the root container.
 */
export function generateEarlyHeadHtml(options: EarlyHeadOptions): string {
  const lang = escapeHtmlAttr(options.lang ?? 'en');
  const rootId = escapeHtmlAttr(options.rootId ?? 'root');
  const nonce = escapeHtmlAttr(options.nonce);
  const htmlAttrStr = formatSafeDocumentAttributes(options.htmlAttributes, EXCLUDED_HTML_ATTR_KEYS);
  const bodyAttrStr = formatSafeDocumentAttributes(options.bodyAttributes);
  const stylesheetTags =
    options.stylesheets && options.stylesheets.length > 0
      ? options.stylesheets
          .map((href) => `\n  <link rel="stylesheet" href="${escapeHtmlAttr(href)}"/>`)
          .join('')
      : '';
  const head = options.headHtml ? `\n  ${options.headHtml}` : '';

  return `<!DOCTYPE html>
<html lang="${lang}"${htmlAttrStr}>
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <script nonce="${nonce}">
    window.__REKNEW_Q__ = [];
    window.__REKNEW_PUSH__ = function(k, v) { window.__REKNEW_Q__.push([k, v]); };
  </script>${stylesheetTags}${head}
</head>
<body${bodyAttrStr}>
  <div id="${rootId}">`;
}

export interface ClosingHtmlOptions {
  initialCacheJson: string;
}

/**
 * Generates closing HTML chunk with initial cache injection.
 */
export function generateClosingHtml(options: ClosingHtmlOptions): string {
  return `</div>
  <script type="application/json" id="__REKNEW_CACHE__">${options.initialCacheJson}</script>
</body>
</html>`;
}

/**
 * Generates a streaming push script chunk for runtime DataCache updates.
 */
export function generatePushScript(nonce: string, key: string, data: unknown): string {
  return `<script nonce="${escapeHtmlAttr(nonce)}">window.__REKNEW_PUSH__(${safeJsonSerialize(key)}, ${safeJsonSerialize(data)});</script>`;
}
