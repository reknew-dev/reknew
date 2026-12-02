import { createTag, invalidate, serverAction, serverLoader } from 'reknew';

export interface Post {
  id: string;
  title: string;
  contentHtml: string;
  likeCount: number;
}

export const ArticleTag = createTag((postId: string) => `article:${postId}`);
export const PostsTag = createTag(() => 'posts-list');

export const mockDb: Record<string, Post> = {
  '1': {
    id: '1',
    title: 'Welcome to Reknew',
    contentHtml: '<p>Reknew is a React 19 declarative meta-framework.</p>',
    likeCount: 42,
  },
  '2': {
    id: '2',
    title: 'ETag Cache Negotiation',
    contentHtml: '<p>Fast 304 responses keep your app snappy.</p>',
    likeCount: 15,
  },
};

export const postsLoader = serverLoader(
  async () => {
    return Object.values(mockDb).map(({ id, title, likeCount }) => ({
      id,
      title,
      likeCount,
    }));
  },
  {
    scope: 'public',
    schema: { parse: (val: unknown) => (val && typeof val === 'object' ? val : {}) },
    cacheTag: () => [PostsTag()],
    serverStaleTime: 300_000,
    staleTime: 30_000,
  },
);

export const articleLoader = serverLoader(
  async ({ postId }: { postId: string }) => {
    const post = mockDb[postId];
    if (!post) {
      throw new Error(`Post not found: ${postId}`);
    }
    return post;
  },
  {
    scope: 'public',
    schema: {
      parse: (val: unknown) => {
        if (!val || typeof val !== 'object' || !('postId' in val)) {
          throw new Error('Invalid postId');
        }
        return val as { postId: string };
      },
    },
    cacheTag: ({ postId }: { postId: string }) => [ArticleTag(postId)],
    serverStaleTime: 300_000,
    staleTime: 30_000,
  },
);

export const likeArticleAction = serverAction(
  async ({ postId }: { postId: string }) => {
    const post = mockDb[postId];
    if (!post) {
      throw new Error(`Post not found: ${postId}`);
    }
    post.likeCount += 1;
    await invalidate(ArticleTag(postId));
    await invalidate(PostsTag());
    return { ok: true, likeCount: post.likeCount };
  },
  {
    schema: {
      parse: (val: unknown) => {
        if (
          !val ||
          typeof val !== 'object' ||
          typeof (val as { postId?: unknown }).postId !== 'string'
        ) {
          throw new Error('Invalid postId');
        }
        return val as { postId: string };
      },
    },
  },
);
