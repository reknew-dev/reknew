import { describe, expect, it } from 'vitest';
import {
  analyzeRouteModule,
  extractHeadModule,
} from '../../packages/reknew/src/compiler/manifest-generator';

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

  it('extracts hoistable loader passed as first argument to 3-arg createHead', () => {
    const code = `
import { createHead } from 'reknew';
import { headArticleLoader } from './article.server';

export const head = createHead(
  headArticleLoader,
  ({ params }) => ({ postId: params.postId }),
  ({ data }) => ({ title: data.title })
);

export default function Page() {
  return <div>Post</div>;
}
`;

    const result = analyzeRouteModule(code, 'app/posts/[postId]/page.tsx');
    expect(result.hasHead).toBe(true);
    expect(result.hoistedLoaders).toEqual([
      {
        loaderName: 'headArticleLoader',
        argsSource: 'params',
        paramKeyMap: { postId: 'postId' },
      },
    ]);
  });

  it('extracts lightweight head chunk stripping page component and UI imports', () => {
    const code = `
import { createHead } from 'reknew';
import { articleLoader } from '../entities/article.server';
import { HeavyChart } from '../widgets/HeavyChart';

export const head = createHead(
  articleLoader,
  ({ params }) => ({ postId: params.postId }),
  ({ data }) => ({ title: data.title, preloadImages: ['/hero.jpg'] })
);

export default function PostPage() {
  return <HeavyChart />;
}
`;

    const headChunkCode = extractHeadModule(code);
    expect(headChunkCode).toContain('export const head = createHead');
    expect(headChunkCode).toContain('articleLoader');
    expect(headChunkCode).not.toContain('HeavyChart');
    expect(headChunkCode).not.toContain('PostPage');
  });

  it('hoists useCache with destructured useParams and 2-arg createHead, and follows re-exports', () => {
    const code = `
import { useCache, useParams, createHead } from 'reknew';
import { postLoader } from '../entities/post.server';
import { staticMetaLoader } from '../entities/meta.server';
export { SharedWidget } from '../widgets/SharedWidget';
export * from '../features/extra';

export const head = createHead(staticMetaLoader, ({ data }) => ({ title: data.title }));

export default function PostPage() {
  const { postId } = useParams();
  const data = useCache(postLoader, { postId });
  return <div>{data.title}</div>;
}
`;
    const result = analyzeRouteModule(code, 'app/posts/[postId]/page.tsx');
    expect(result.hasHead).toBe(true);
    expect(result.relativeImports).toContain('../widgets/SharedWidget');
    expect(result.relativeImports).toContain('../features/extra');
    expect(result.hoistedLoaders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          loaderName: 'postLoader',
          argsSource: 'params',
          paramKeyMap: { postId: 'postId' },
        }),
        expect.objectContaining({
          loaderName: 'staticMetaLoader',
          argsSource: 'params',
        }),
      ]),
    );
  });

  it('extracts head module with local constants/helpers, export { head }, and TS angle-bracket casts in .ts', () => {
    const code = `
import { createHead } from 'reknew';
import { siteLoader } from '../entities/site.server';

const PREFIX = 'Reknew';
function formatTitle(t: string) {
  return PREFIX + ': ' + t;
}
const head = createHead(siteLoader, ({ data }) => ({ title: formatTitle(data.title) }));
export { head };
`;
    const headChunkCode = extractHeadModule(code);
    expect(headChunkCode).toContain('const PREFIX');
    expect(headChunkCode).toContain('function formatTitle');
    expect(headChunkCode).toContain('export { head }');

    const tsCode = `
import { useCache } from 'reknew';
export const helper = (v: unknown) => <string>v;
`;
    expect(() => analyzeRouteModule(tsCode, 'src/shared/helper.ts')).not.toThrow();
  });

  it('hoists useLoaderData calls and searchParams.get() argument mappings', () => {
    const code = `
import { useLoaderData } from 'reknew';
import { postLoader, searchLoader } from '../entities/post.server';

export default function Page({ params, searchParams }: { params: { id: string }; searchParams: URLSearchParams }) {
  const post = useLoaderData(postLoader, { postId: params.id });
  const results = searchLoader.read({ q: searchParams.get('q') });
  return <div>{post.title}{results.length}</div>;
}
`;
    const analysis = analyzeRouteModule(code, 'app/posts/[id]/page.tsx');
    expect(analysis.hoistedLoaders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          loaderName: 'postLoader',
          argsSource: 'params',
          paramKeyMap: { postId: 'id' },
        }),
        expect.objectContaining({
          loaderName: 'searchLoader',
          argsSource: 'searchParams',
          searchParamKeyMap: { q: 'q' },
        }),
      ]),
    );
  });

  it('retains exported helper declarations referenced by head in extractHeadModule', () => {
    const code = [
      "import { createHead } from 'reknew';",
      "export const SITE_NAME = 'Reknew';",
      'export const head = createHead(() => ({ title: SITE_NAME }));',
      'export default function Page() { return null; }',
    ].join('\n');

    const extracted = extractHeadModule(code, 'app/page.tsx');
    expect(extracted).toContain("export const SITE_NAME = 'Reknew';");
    expect(extracted).toContain('export const head = createHead');
  });
});
