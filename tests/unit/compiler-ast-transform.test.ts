import { describe, expect, it } from 'vitest';
import { transformServerCode } from '../../packages/reknew/src/compiler/ast-transform';

describe('Compiler AST transform for serverLoader', () => {
  it('transforms serverLoader into __createLoaderProxy with explicit options in client mode', () => {
    const input = `
import { serverLoader } from 'reknew';

export const articleLoader = serverLoader(
  async ({ postId }: { postId: string }) => {
    const post = await db.post.findUnique({ where: { id: postId } });
    return post;
  },
  {
    id: 'loader_article_custom',
    scope: 'public',
    staleTime: 30000,
    gcTime: 180000,
    revalidateOnFocus: false,
  }
);
`;

    const result = transformServerCode(input, {
      id: '/src/entities/article/model/article.server.ts',
      ssr: false,
    });

    expect(result.code).toContain('__createLoaderProxy');
    expect(result.code).not.toContain('serverLoader(');
    expect(result.code).not.toContain('db.post.findUnique');
    expect(result.code).toContain('"loader_article_custom"');
    expect(result.code).toContain('"scope":"public"');
    expect(result.code).toContain('"staleTime":30000');
    expect(result.code).toContain('"gcTime":180000');
    expect(result.code).toContain('"revalidateOnFocus":false');
  });

  it('generates deterministic id and default meta when options are minimal or omitted', () => {
    const input = `
import { serverLoader } from 'reknew';

export const userProfileLoader = serverLoader(async () => {
  return await fetchSecretUser();
});
`;

    const result = transformServerCode(input, {
      id: '/src/features/user/model/user.server.ts',
      ssr: false,
    });

    expect(result.code).toContain('__createLoaderProxy');
    expect(result.code).not.toContain('fetchSecretUser');
    expect(result.code).toContain('loader_userProfileLoader_');
    expect(result.code).toContain('"scope":"private"');
    expect(result.code).toContain('"staleTime":0');
    expect(result.code).toContain('"gcTime":300000');
    expect(result.code).toContain('"revalidateOnFocus":true');
  });

  it('leaves source code unchanged when ssr is true', () => {
    const input = `
import { serverLoader } from 'reknew';

export const articleLoader = serverLoader(async () => ({ ok: true }));
`;

    const result = transformServerCode(input, {
      id: '/src/article.server.ts',
      ssr: true,
    });

    expect(result.code).toBe(input);
  });
});
