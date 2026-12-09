import { describe, expect, it } from 'vitest';
import {
  buildCspHeader,
  createCspHeader,
  generateClosingHtml,
  generateCspNonce,
  generateEarlyHeadHtml,
  generatePushScript,
} from '../../packages/reknew/src/server/handlers/early-head';

describe('Early head generation and CSP nonce', () => {
  it('generates unique cryptographically secure CSP nonces', () => {
    const nonce1 = generateCspNonce();
    const nonce2 = generateCspNonce();

    expect(typeof nonce1).toBe('string');
    expect(typeof nonce2).toBe('string');
    expect(nonce1).not.toBe(nonce2);
    expect(nonce1.length).toBeGreaterThanOrEqual(16);
    expect(nonce2.length).toBeGreaterThanOrEqual(16);
  });

  it('formats CSP header with generated nonce', () => {
    const nonce = 'random-nonce-xyz';
    const defaultCsp = createCspHeader(nonce);

    expect(defaultCsp).toContain(`'nonce-${nonce}'`);
    expect(defaultCsp).toContain("script-src 'self'");

    const customCsp = createCspHeader(nonce, "script-src 'nonce-{nonce}'; default-src 'none'");
    expect(customCsp).toBe(`script-src 'nonce-${nonce}'; default-src 'none'`);
  });

  it('generates early head HTML chunk with window.__REKNEW_Q__ and window.__REKNEW_PUSH__', () => {
    const nonce = 'secure-nonce-123';
    const headHtml = '<title>Reknew App</title><meta name="description" content="Meta"/>';
    const html = generateEarlyHeadHtml({
      nonce,
      headHtml,
      lang: 'ko',
      rootId: 'root',
    });

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<html lang="ko">');
    expect(html).toContain('<meta charset="utf-8"/>');
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1"/>');
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain('window.__REKNEW_Q__ = [];');
    expect(html).toContain(
      'window.__REKNEW_PUSH__ = function(k, v) { window.__REKNEW_Q__.push([k, v]); };',
    );
    expect(html).toContain(headHtml);
    expect(html).toContain('<div id="root">');
    expect(html).not.toContain('</div>');
  });

  it('generates closing HTML with #__REKNEW_CACHE__ payload', () => {
    const initialCacheJson = '{"post:1":{"title":"Test"}}';
    const html = generateClosingHtml({ initialCacheJson });

    expect(html).toContain('</div>');
    expect(html).toContain(
      `<script type="application/json" id="__REKNEW_CACHE__">${initialCacheJson}</script>`,
    );
    expect(html).toContain('</body>\n</html>');
  });

  it('generates streaming push script with nonce and safeJsonSerialize escaping', () => {
    const nonce = 'push-nonce-456';
    const key = 'article:1</script><script>alert(1)</script>';
    const data = {
      content: '</script><script>evil()</script>',
    };

    const script = generatePushScript(nonce, key, data);
    expect(script).toContain(`<script nonce="${nonce}">`);
    expect(script).not.toContain('</script><script>alert(1)</script>');
    expect(script).toContain('\\u003c/script\\u003e');
    expect(script).toContain('window.__REKNEW_PUSH__(');
  });

  it('escapes HTML attribute characters in lang, rootId, and nonce', () => {
    const html = generateEarlyHeadHtml({
      nonce: 'n"><script>alert(1)</script>',
      lang: 'en" onload="alert(1)',
      rootId: 'app"><img src=x onerror=alert(1)>',
    });

    expect(html).not.toContain('onload="alert(1)"');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&quot;');
  });

  it('merges declarative CSP directives while preserving default script-src nonce', () => {
    const header = buildCspHeader('n1', {
      directives: {
        imgSrc: ["'self'", 'https://ik.imagekit.io'],
        connectSrc: ["'self'", 'https://*.supabase.co'],
      },
    });

    expect(header).toContain("default-src 'self';");
    expect(header).toContain("script-src 'self' 'nonce-n1' 'strict-dynamic';");
    expect(header).toContain("style-src 'self' 'unsafe-inline';");
    expect(header).toContain("img-src 'self' https://ik.imagekit.io;");
    expect(header).toContain("connect-src 'self' https://*.supabase.co;");
  });

  it('renders sanitized htmlAttributes and bodyAttributes while stripping dangerous attributes', () => {
    const html = generateEarlyHeadHtml({
      nonce: 'n2',
      lang: 'en',
      htmlAttributes: { class: 'h-full', onclick: 'xss()', lang: 'fr' },
      bodyAttributes: { class: 'bg-background', onerror: 'evil()' },
    });

    expect(html).toContain('<html lang="en" class="h-full">');
    expect(html).toContain('<body class="bg-background">');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('lang="fr"');
  });
});
