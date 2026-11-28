import { describe, expect, it } from 'vitest';
import {
  generateRoutesDeclaration,
  type RouteRecord,
} from '../../packages/reknew/src/compiler/manifest-generator';

describe('routes.d.ts generator', () => {
  it('generates ValidRoutePath and RouteParams declaration for static, dynamic and catch-all routes', () => {
    const sampleRoutes: RouteRecord[] = [
      {
        id: 'root',
        path: '/',
        pageFile: 'app/page.tsx',
        layoutFiles: ['app/layout.tsx'],
        paramNames: [],
      },
      {
        id: 'posts',
        path: '/posts',
        pageFile: 'app/posts/page.tsx',
        layoutFiles: ['app/layout.tsx'],
        paramNames: [],
      },
      {
        id: 'posts_[postId]',
        path: '/posts/:postId',
        pageFile: 'app/posts/[postId]/page.tsx',
        layoutFiles: ['app/layout.tsx'],
        paramNames: ['postId'],
      },
      {
        id: 'blog_[...slug]',
        path: '/blog/*slug',
        pageFile: 'app/blog/[...slug]/page.tsx',
        layoutFiles: ['app/layout.tsx'],
        paramNames: ['slug'],
        isCatchAll: true,
      },
    ];

    const dts = generateRoutesDeclaration(sampleRoutes);

    expect(dts).toContain('export type ValidRoutePath =');
    expect(dts).toContain("'/'");
    expect(dts).toContain("'/posts'");
    expect(dts).toContain(['`', '/posts/', '$', '{string}', '`'].join(''));
    expect(dts).toContain(['`', '/blog/', '$', '{string}', '`'].join(''));

    expect(dts).toContain('export interface RouteParams {');
    expect(dts).toContain("'/': Record<string, never>;");
    expect(dts).toContain("'/posts/:postId': { postId: string };");
    expect(dts).toContain("'/blog/*slug': { slug: string };");

    expect(dts).toContain("declare module 'reknew/types' {");
    expect(dts).toContain('export interface ReknewRouteMap extends RouteParams {}');
    expect(dts).toContain('export interface ReknewRouteConfig {');
    expect(dts).toContain('validPath: ValidRoutePath;');
    expect(dts).not.toContain('export type AppRoutePath');
    expect(dts).toContain("declare module 'virtual:reknew/server-manifest'");
  });

  it('includes base and nested ValidRoutePath for optional catch-all and avoids duplicate RouteParams keys', () => {
    const routes: RouteRecord[] = [
      {
        id: 'docs_[...slug]',
        path: '/docs/*slug',
        pageFile: 'app/docs/[...slug]/page.tsx',
        layoutFiles: [],
        paramNames: ['slug'],
        isCatchAll: true,
      },
      {
        id: 'docs_[[...slug]]',
        path: '/docs/*slug?',
        pageFile: 'app/docs/[[...slug]]/page.tsx',
        layoutFiles: [],
        paramNames: ['slug'],
        isCatchAll: true,
      },
    ];

    const dts = generateRoutesDeclaration(routes);
    expect(dts).toContain("  | '/docs'");
    expect(dts).toContain(['`', '/docs/', '$', '{string}', '`'].join(''));
    expect(dts).toContain("'/docs/*slug': { slug: string };");
    expect(dts).toContain("'/docs/*slug?': { slug?: string };");
  });
});
