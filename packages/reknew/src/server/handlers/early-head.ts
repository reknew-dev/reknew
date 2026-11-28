import { safeJsonSerialize } from '../../runtime/cache/canonical-json';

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

export interface EarlyHeadOptions {
  nonce: string;
  headHtml?: string;
  stylesheets?: string[];
  lang?: string;
  rootId?: string;
}

/**
 * Generates initial HTML chunk up to the root container.
 */
export function generateEarlyHeadHtml(options: EarlyHeadOptions): string {
  const lang = escapeHtmlAttr(options.lang ?? 'en');
  const rootId = escapeHtmlAttr(options.rootId ?? 'root');
  const nonce = escapeHtmlAttr(options.nonce);
  const stylesheetTags =
    options.stylesheets && options.stylesheets.length > 0
      ? options.stylesheets
          .map((href) => `\n  <link rel="stylesheet" href="${escapeHtmlAttr(href)}"/>`)
          .join('')
      : '';
  const head = options.headHtml ? `\n  ${options.headHtml}` : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <script nonce="${nonce}">
    window.__REKNEW_Q__ = [];
    window.__REKNEW_PUSH__ = function(k, v) { window.__REKNEW_Q__.push([k, v]); };
  </script>${stylesheetTags}${head}
</head>
<body>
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
