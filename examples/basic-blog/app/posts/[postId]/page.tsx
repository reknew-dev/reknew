import { createHead, useAction } from 'reknew';
import {
  articleLoader,
  likeArticleAction,
} from '../../../src/entities/article/model/article.server';

export const head = createHead(
  articleLoader,
  ({ params }) => ({ postId: params.postId }),
  ({ data }) => ({ title: `${data.title} | Reknew Blog` }),
);

export default function PostDetailPage({ params }: { params: { postId: string } }) {
  const post = articleLoader.read({ postId: params.postId });

  const { execute: onLike, isPending } = useAction(likeArticleAction, {
    optimistic: ({ postId }, cache) => {
      cache.setData(articleLoader, { postId }, (prev) =>
        prev ? { ...prev, likeCount: prev.likeCount + 1 } : prev,
      );
    },
  });

  return (
    <article data-testid="post-detail">
      <h1>{post.title}</h1>
      <div data-testid="post-content">{post.contentHtml}</div>
      <button
        type="button"
        data-testid="like-button"
        disabled={isPending}
        onClick={() => onLike({ postId: params.postId })}
      >
        Like ({post.likeCount})
      </button>
    </article>
  );
}
