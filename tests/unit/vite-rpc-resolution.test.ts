import { describe, expect, it } from 'vitest';
import { reknew } from '../../packages/reknew/src/compiler/vite-plugin';

describe('Vite root-relative RPC resolution and dev server preloading', () => {
  it('allows root-relative server module when it contains serverLoader without throwing client boundary error', () => {
    const plugin = reknew({
      root: process.cwd(),
    });

    const resolveId = plugin.resolveId as (
      source: string,
      importer: string | undefined,
      options?: { ssr?: boolean },
    ) => unknown;

    expect(() =>
      resolveId(
        '/examples/basic-blog/src/entities/article/model/article.server.ts',
        '/examples/basic-blog/app/page.tsx',
        { ssr: false },
      ),
    ).not.toThrow();
  });
});
