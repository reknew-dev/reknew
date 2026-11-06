import { createHead, Image, Link } from 'reknew';
import { postsLoader } from '../src/entities/article/model/article.server';

export const head = createHead(
  postsLoader,
  () => ({}),
  () => ({ title: 'Blog Home | Reknew' }),
);

export default function BlogHomePage() {
  const posts = postsLoader.read({});

  return (
    <div data-testid="blog-home">
      <h1>Latest Posts</h1>
      <Image src="/hero.jpg" alt="Hero Banner" width={800} height={400} priority />
      <ul>
        {posts.map((post) => (
          <li key={post.id}>
            <Link to={`/posts/${post.id}`}>{post.title}</Link>
            <span> ({post.likeCount} likes)</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
