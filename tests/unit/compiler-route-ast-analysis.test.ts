import { describe, expect, it } from 'vitest';
import { analyzeRouteModule } from '../../packages/reknew/src/compiler/manifest-generator';

describe('Route AST static analysis (createHead & hoistable serverLoaders)', () => {
  it('detects createHead presence and exported head meta', () => {
    const code = `
import { createHead } from 'reknew';

export const head = createHead(async ({ params }) => {
  return {
    title: 'Post ' + params.id,
  };
});

export default function PostPage() {
  return <div>Post</div>;
}
`;

    const result = analyzeRouteModule(code, 'app/posts/[id]/page.tsx');
    expect(result.hasHead).toBe(true);
  });

  it('detects hoistable serverLoader calls with no args, literal args, and params passthrough', () => {
    const code = `
import { postDetailLoader, categoryListLoader, userSessionLoader } from './loaders';

export default function PostDetailPage({ params }: { params: { id: string } }) {
  const session = userSessionLoader.read();
  const categories = categoryListLoader.read({ category: 'tech', limit: 5 });
  const post = postDetailLoader.read({ postId: params.id });

  return <div>{post.title}</div>;
}
`;

    const result = analyzeRouteModule(code, 'app/posts/[id]/page.tsx');

    expect(result.hoistedLoaders).toHaveLength(3);

    const sessionLoader = result.hoistedLoaders.find((l) => l.loaderName === 'userSessionLoader');
    expect(sessionLoader).toBeDefined();
    expect(sessionLoader?.argsSource).toBe('none');

    const catLoader = result.hoistedLoaders.find((l) => l.loaderName === 'categoryListLoader');
    expect(catLoader).toBeDefined();
    expect(catLoader?.argsSource).toBe('literal');
    expect(catLoader?.literalArgs).toEqual({ category: 'tech', limit: 5 });

    const postLoader = result.hoistedLoaders.find((l) => l.loaderName === 'postDetailLoader');
    expect(postLoader).toBeDefined();
    expect(postLoader?.argsSource).toBe('params');
    expect(postLoader?.paramKeyMap).toEqual({ postId: 'id' });
  });

  it('marks hasHead false and returns empty loaders when none are present', () => {
    const code = `
export default function SimpleView() {
  return <h1>Hello World</h1>;
}
`;

    const result = analyzeRouteModule(code, 'app/page.tsx');
    expect(result.hasHead).toBe(false);
    expect(result.hoistedLoaders).toEqual([]);
  });
});
