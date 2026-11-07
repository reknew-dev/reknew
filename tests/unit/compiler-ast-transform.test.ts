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

  it('preserves function bodies and options while injecting deterministic id when ssr is true', () => {
    const input = `
import { serverLoader } from 'reknew';

export const articleLoader = serverLoader(async () => ({ ok: true }));
`;

    const result = transformServerCode(input, {
      id: '/src/article.server.ts',
      ssr: true,
    });

    expect(result.code).toContain('async () => ({ ok: true })');
    expect(result.code).toContain('id: "loader_articleLoader_');
  });

  it('transforms serverAction into __createActionProxy with explicit or generated id', () => {
    const input = `
import { serverAction } from 'reknew';

export const updatePostAction = serverAction(
  async ({ id }: { id: string }) => {
    await db.post.update({ where: { id } });
    return { success: true };
  },
  { id: 'custom_update_action' }
);

export const deletePostAction = serverAction(async ({ id }: { id: string }) => {
  await db.post.delete({ where: { id } });
});
`;

    const result = transformServerCode(input, {
      id: '/src/actions/post.server.ts',
      ssr: false,
    });

    expect(result.code).toContain('__createActionProxy');
    expect(result.code).not.toContain('serverAction(');
    expect(result.code).not.toContain('db.post.update');
    expect(result.code).not.toContain('db.post.delete');
    expect(result.code).toContain('__createActionProxy("custom_update_action")');
    expect(result.code).toContain('__createActionProxy("action_deletePostAction_');
  });

  it('strips unused server-only imports whose identifiers only appeared in serverLoader/serverAction', () => {
    const input = `
import { serverLoader, createTag } from 'reknew';
import { db } from './db.server';
import { marked } from 'marked';
import { z } from 'zod';
import { clientHelper, serverHelper } from './helpers';

export const articleTag = createTag('article');

export const articleLoader = serverLoader(
  async ({ postId }: { postId: string }) => {
    z.string().parse(postId);
    serverHelper(postId);
    const post = await db.post.findUnique({ where: { id: postId } });
    return {
      content: marked(post.content),
    };
  },
  { id: 'article_loader', scope: 'public' }
);

export const clientUtil = () => clientHelper('ready');
`;

    const result = transformServerCode(input, {
      id: '/src/entities/article/model/article.server.ts',
      ssr: false,
    });

    expect(result.code).toContain('__createLoaderProxy');
    expect(result.code).toContain('createTag');
    expect(result.code).toContain('clientHelper');
    expect(result.code).toContain('clientUtil');

    expect(result.code).not.toContain('./db.server');
    expect(result.code).not.toContain('db');
    expect(result.code).not.toContain('marked');
    expect(result.code).not.toContain('zod');
    expect(result.code).not.toContain('serverHelper');
  });

  it('injects identical deterministic loader and action IDs in ssr mode', () => {
    const input = `
import { serverLoader, serverAction } from 'reknew';

export const articleLoader = serverLoader(async ({ id }: { id: string }) => {
  return { id };
});

export const updateAction = serverAction(async ({ id }: { id: string }) => {
  return { ok: true };
});
`;

    const clientResult = transformServerCode(input, {
      id: '/src/entities/article/model/article.server.ts',
      ssr: false,
    });

    const ssrResult = transformServerCode(input, {
      id: '/src/entities/article/model/article.server.ts',
      ssr: true,
    });

    const loaderClientMatch = clientResult.code.match(/__createLoaderProxy\("([^"]+)"/);
    const actionClientMatch = clientResult.code.match(/__createActionProxy\("([^"]+)"/);

    expect(loaderClientMatch?.[1]).toBeDefined();
    expect(actionClientMatch?.[1]).toBeDefined();

    expect(ssrResult.code).toContain(`id: "${loaderClientMatch?.[1]}"`);
    expect(ssrResult.code).toContain(`id: "${actionClientMatch?.[1]}"`);
  });
});
