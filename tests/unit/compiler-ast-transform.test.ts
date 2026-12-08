import { parse } from '@babel/parser';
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
      id: '/src/entities/article/model/article.ts',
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
      id: '/src/entities/article/model/article.ts',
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

  it('eliminates unused top-level server declarations and cascading imports via fixed-point DCE while keeping client-referenced helpers', () => {
    const input = `
import { PrismaClient } from '@prisma/client';
import { formatDate } from './date';
import { serverLoader } from 'reknew';

const db = new PrismaClient();

function queryPosts() {
  return db.post.findMany();
}

function formatTitle(title: string) {
  return title.trim();
}

export const postsLoader = serverLoader(
  async () => {
    const rows = await queryPosts();
    return rows.map((r) => ({ ...r, date: formatDate(r.createdAt) }));
  },
  { scope: 'public' },
);

export function PostTitle({ title }: { title: string }) {
  return <h1>{formatTitle(title)}</h1>;
}
`;

    const result = transformServerCode(input, {
      id: '/src/entities/post/model.server.ts',
      ssr: false,
    });

    expect(result.code).not.toContain('PrismaClient');
    expect(result.code).not.toContain('@prisma/client');
    expect(result.code).not.toContain('new PrismaClient');
    expect(result.code).not.toContain('const db');
    expect(result.code).not.toContain('queryPosts');
    expect(result.code).not.toContain('formatDate');
    expect(result.code).toContain('formatTitle');
    expect(result.code).toContain('__createLoaderProxy');
  });

  it('strips Vite query strings from options.id before computing deterministic loader and action hashes', () => {
    const input = `
import { serverLoader, serverAction } from 'reknew';

export const feedLoader = serverLoader(async () => ({ items: [] }), { scope: 'public' });
export const saveAction = serverAction(async () => ({ ok: true }));
`;

    const cleanClient = transformServerCode(input, {
      id: '/src/entities/feed/model.server.ts',
      ssr: false,
    });
    const queryClient = transformServerCode(input, {
      id: '/src/entities/feed/model.server.ts?v=123&t=456',
      ssr: false,
    });
    const querySsr = transformServerCode(input, {
      id: '/src/entities/feed/model.server.ts?v=123&t=456',
      ssr: true,
    });

    const cleanLoaderId = cleanClient.code.match(/__createLoaderProxy\("([^"]+)"/)?.[1];
    const queryLoaderId = queryClient.code.match(/__createLoaderProxy\("([^"]+)"/)?.[1];
    const cleanActionId = cleanClient.code.match(/__createActionProxy\("([^"]+)"/)?.[1];
    const queryActionId = queryClient.code.match(/__createActionProxy\("([^"]+)"/)?.[1];

    expect(cleanLoaderId).toBeDefined();
    expect(queryLoaderId).toBe(cleanLoaderId);
    expect(cleanActionId).toBeDefined();
    expect(queryActionId).toBe(cleanActionId);
    expect(querySsr.code).toContain(`id: "${cleanLoaderId}"`);
    expect(querySsr.code).toContain(`id: "${cleanActionId}"`);
  });

  it('preserves JSX component tags, namespace components, and local components in TSX DCE', () => {
    const input = `
import { serverLoader } from 'reknew';
import { Card } from './Card';
import * as UI from './ui';
import { UnusedServerHelper } from './server-only';

function PostBadge({ count }: { count: number }) {
  return <span>{count}</span>;
}

const MyIcon = () => <svg />;

const serverOnlyDb = UnusedServerHelper();

export const postLoader = serverLoader(async () => ({ count: serverOnlyDb }), { scope: 'public' });

export default function Page() {
  const post = postLoader.read({});
  return (
    <Card>
      <UI.Button />
      <MyIcon />
      <PostBadge count={post.count} />
    </Card>
  );
}
`;

    const result = transformServerCode(input, {
      id: '/src/app/page.tsx',
      ssr: false,
    });

    expect(result.code).toContain("from './Card'");
    expect(result.code).toContain("from './ui'");
    expect(result.code).toContain('function PostBadge');
    expect(result.code).toContain('const MyIcon');
    expect(result.code).not.toContain('UnusedServerHelper');
    expect(result.code).not.toContain('serverOnlyDb');
    expect(() =>
      parse(result.code, { sourceType: 'module', plugins: ['typescript', 'jsx'] }),
    ).not.toThrow();
  });

  it('preserves TypeScript runtime value expressions (as, satisfies, non-null, instantiation) in DCE', () => {
    const input = `
import { serverLoader } from 'reknew';
import { fmt } from './fmt';
import { genericFn } from './gen';
import { db } from './db';

const helper = (x: string) => x.toUpperCase();
const maybe = { a: 1 } as { a: number } | null;
const serverSecret = db.query();

export const l = serverLoader(async () => serverSecret, { scope: 'public' });
export const inst = genericFn<string>;

export function Page() {
  const f = fmt as (s: string) => string;
  const h = helper satisfies (s: string) => string;
  return f(h(String(maybe!.a)));
}
`;

    const result = transformServerCode(input, {
      id: '/src/app/ts-expr.tsx',
      ssr: false,
    });

    expect(result.code).toContain("from './fmt'");
    expect(result.code).toContain("from './gen'");
    expect(result.code).toContain('const helper');
    expect(result.code).toContain('const maybe');
    expect(result.code).not.toContain('serverSecret');
    expect(result.code).not.toContain("from './db'");
  });

  it('eliminates unused ClassDeclaration, unused declarators in multi-declarator const, and shadowed bindings', () => {
    const input = `
import { PrismaClient } from '@prisma/client';
import { serverLoader } from 'reknew';

class Repo {
  client = new PrismaClient();
}

const repo = new Repo();
const db = new PrismaClient();
const secret = new PrismaClient(), pub = 42;

export const l = serverLoader(async () => ({ r: repo, s: secret }), { scope: 'public' });

export function ClientComp({ db }: { db: string }) {
  return String(pub) + db;
}
`;

    const result = transformServerCode(input, {
      id: '/src/app/shadow.tsx',
      ssr: false,
    });

    expect(result.code).not.toContain('PrismaClient');
    expect(result.code).not.toContain('class Repo');
    expect(result.code).not.toContain('const repo');
    expect(result.code).not.toContain('const db');
    expect(result.code).not.toContain('secret');
    expect(result.code).toContain('pub = 42');
    expect(result.code).toContain('function ClientComp({ db }');
    expect(() =>
      parse(result.code, { sourceType: 'module', plugins: ['typescript', 'jsx'] }),
    ).not.toThrow();
  });

  it('rewrites serverLoader imported from reknew/server to import __createLoaderProxy from reknew', () => {
    const input = `
import { serverLoader } from 'reknew/server';

export const myLoader = serverLoader(async () => ({ ok: true }), { scope: 'public' });
`;

    const result = transformServerCode(input, {
      id: '/src/entities/server-import.ts',
      ssr: false,
    });

    expect(result.code).not.toContain("from 'reknew/server'");
    expect(result.code).toContain("import { __createLoaderProxy } from 'reknew'");
    expect(result.code).toContain('__createLoaderProxy(');
  });

  it('supports aliased serverLoader/serverAction imports in SSR mode', () => {
    const input = `
import { serverLoader as createMyLoader, serverAction as createMyAction } from 'reknew';

export const postsLoader = createMyLoader(async () => [], { scope: 'public' });
export const savePost = createMyAction(async () => ({ ok: true }));
`;

    const clientResult = transformServerCode(input, {
      id: '/src/entities/aliased.ts',
      ssr: false,
    });
    const ssrResult = transformServerCode(input, {
      id: '/src/entities/aliased.ts',
      ssr: true,
    });

    const loaderId = clientResult.code.match(/__createLoaderProxy\("([^"]+)"/)?.[1];
    const actionId = clientResult.code.match(/__createActionProxy\("([^"]+)"/)?.[1];

    expect(loaderId).toBeDefined();
    expect(actionId).toBeDefined();
    expect(ssrResult.code).toContain(`id: "${loaderId}"`);
    expect(ssrResult.code).toContain(`id: "${actionId}"`);
  });

  it('parses generic arrow functions in .ts files and removes multiline unused import specifiers cleanly', () => {
    const input = `
import { serverLoader } from 'reknew';
import DefaultUsed, {
  unusedA,
  unusedB,
} from './mod';

const identity = <T>(x: T): T => x;

export const l = serverLoader(async () => ({ a: unusedA, b: unusedB }), { scope: 'public' });

export function run(v: string) {
  return DefaultUsed(identity(v));
}
`;

    const result = transformServerCode(input, {
      id: '/src/entities/generic.ts',
      ssr: false,
    });

    expect(result.code).not.toContain('unusedA');
    expect(result.code).not.toContain('unusedB');
    expect(result.code).toContain('DefaultUsed');
    expect(result.code).toContain('const identity');
    expect(() =>
      parse(result.code, { sourceType: 'module', plugins: ['typescript'] }),
    ).not.toThrow();
  });

  it('throws on remaining reknew/server client references and strips unused reknew/server imports', () => {
    const leaked = `
import { getRequestContext, serverLoader } from 'reknew/server';

export const l = serverLoader(async () => ({ ok: true }), { scope: 'public' });
export function ClientLeak() {
  return getRequestContext();
}
`;
    expect(() => transformServerCode(leaked, { id: '/src/app/leak.tsx', ssr: false })).toThrow(
      /reknew\/server/,
    );

    const safeUnused = `
import { getRequestContext, serverLoader } from 'reknew/server';
import './init-db.server';

export const l = serverLoader(async () => {
  return getRequestContext();
}, { scope: 'public' });
`;
    const safeRes = transformServerCode(safeUnused, {
      id: '/src/entities/model.server.ts',
      ssr: false,
    });
    expect(safeRes.code).not.toContain("from 'reknew/server'");
    expect(safeRes.code).not.toContain('./init-db.server');
  });

  it('handles multi-declarator DCE cleanly without dangling commas', () => {
    const input = `
import { serverLoader } from 'reknew';

const a = 1, b = 2, c = 3;
export const l = serverLoader(async () => a + c, { scope: 'public' });
export const kept = b;
`;
    const result = transformServerCode(input, { id: '/src/entities/multi.ts', ssr: false });
    expect(result.code).not.toContain('a = 1');
    expect(result.code).not.toContain('c = 3');
    expect(result.code).toContain('b = 2');
    expect(() =>
      parse(result.code, { sourceType: 'module', plugins: ['typescript'] }),
    ).not.toThrow();
  });

  it('resolves TS-wrapped and local variable options identically across SSR and client', () => {
    const input = `
import { serverLoader } from 'reknew';

const opts = { scope: 'public', staleTime: 5000 } as const;
export const varLoader = serverLoader(async () => ({ ok: true }), opts);
export const wrappedLoader = serverLoader(async () => ({ ok: true }), { scope: 'public' } satisfies { scope: 'public' });
`;
    const clientRes = transformServerCode(input, { id: '/src/entities/opts.ts', ssr: false });
    const ssrRes = transformServerCode(input, { id: '/src/entities/opts.ts', ssr: true });

    expect(clientRes.code).toContain('"scope":"public"');
    expect(clientRes.code).toContain('"staleTime":5000');
    const varId = clientRes.code.match(
      /__createLoaderProxy\("([^"]+)",\s*\{"scope":"public","staleTime":5000/,
    )?.[1];
    expect(varId).toBeDefined();
    expect(ssrRes.code).toContain(`id: "${varId}"`);
    expect(ssrRes.code).toContain('...opts');
  });

  it('ignores unimported local serverLoader and transforms namespace import rk.serverLoader', () => {
    const unimported = `
function serverLoader(fn: () => unknown) { return fn(); }
export const x = serverLoader(() => 42);
`;
    const unimportedRes = transformServerCode(unimported, {
      id: '/src/entities/local.ts',
      ssr: false,
    });
    expect(unimportedRes.code).not.toContain('__createLoaderProxy');

    const nsInput = `
import * as rk from 'reknew';
export const nsLoader = rk.serverLoader(async () => ({ ok: true }), { scope: 'public' });
`;
    const nsRes = transformServerCode(nsInput, { id: '/src/entities/ns.ts', ssr: false });
    expect(nsRes.code).toContain('__createLoaderProxy(');
    expect(nsRes.code).toContain('"scope":"public"');
  });

  it('preserves TSEnumMember initializers and tracks ForOfStatement shadowing during DCE', () => {
    const input = `
import { serverLoader } from 'reknew';

const ENUM_BASE = 100;
const item = { value: 'shadowed-unused' };
export enum Status {
  Active = ENUM_BASE + 1,
}
export function listNames(arr: Array<{ name: string }>) {
  const out: string[] = [];
  for (const item of arr) {
    out.push(item.name);
  }
  return out;
}
export const l = serverLoader(async () => item.value, { scope: 'public' });
`;
    const res = transformServerCode(input, { id: '/src/entities/enum-for.ts', ssr: false });
    expect(res.code).toContain('ENUM_BASE = 100');
    expect(res.code).not.toContain('shadowed-unused');
  });

  it('throws compile error when reknew/server hook is referenced as a value outside call sites', () => {
    const input = `
import { serverLoader } from 'reknew/server';
export const ok = serverLoader(async () => 1);
export const leakedRef = serverLoader;
`;
    expect(() => transformServerCode(input, { id: '/src/entities/leak.ts', ssr: false })).toThrow(
      /cannot reference "serverLoader" imported from "reknew\/server"/,
    );
  });

  it('throws compile error when serverLoader options argument is non-static or external', () => {
    const input = `
import { serverLoader } from 'reknew';
import { extOpts } from './opts';
export const l = serverLoader(async () => 1, extOpts);
`;
    expect(() =>
      transformServerCode(input, { id: '/src/entities/ext-opts.ts', ssr: false }),
    ).toThrow(/must be an inline object literal or a local top-level const object/);
  });

  it('rejects spread options, dynamic id/scope, invalid serverAction options, and reknew hook value refs, while supporting exported const options', () => {
    expect(() =>
      transformServerCode(
        `import { serverLoader } from 'reknew';\nconst base = { scope: 'public' };\nexport const l = serverLoader(async () => 1, { ...base });`,
        { id: '/src/entities/spread.ts', ssr: false },
      ),
    ).toThrow(/cannot contain spread elements/);

    expect(() =>
      transformServerCode(
        `import { serverLoader } from 'reknew';\nconst dyn = 'public';\nexport const l = serverLoader(async () => 1, { scope: dyn });`,
        { id: '/src/entities/dyn-scope.ts', ssr: false },
      ),
    ).toThrow(/option "scope" must be a static literal/);

    expect(() =>
      transformServerCode(
        `import { serverAction } from 'reknew';\nimport { opts } from './opts';\nexport const a = serverAction(async () => 1, opts);`,
        { id: '/src/entities/bad-action.ts', ssr: false },
      ),
    ).toThrow(/must be an inline object literal or a local top-level const object/);

    expect(() =>
      transformServerCode(
        `import { serverLoader } from 'reknew';\nexport const l = serverLoader(async () => 1);\nexport const ref = serverLoader;`,
        { id: '/src/entities/reknew-ref.ts', ssr: false },
      ),
    ).toThrow(/cannot reference "serverLoader" imported from "reknew" outside a direct call/);

    const exportedOptsRes = transformServerCode(
      `import { serverLoader } from 'reknew';\nexport const sharedOpts = { scope: 'public', id: 'exportedOptsId' } as const;\nexport const l = serverLoader(async () => 1, sharedOpts);`,
      { id: '/src/entities/exp-opts.ts', ssr: false },
    );
    expect(exportedOptsRes.code).toContain('__createLoaderProxy("exportedOptsId"');
    expect(exportedOptsRes.code).toContain('"scope":"public"');
  });

  it('produces identical deterministic loader and action IDs across different projectRoot paths', () => {
    const source = [
      "import { serverAction, serverLoader } from 'reknew';",
      "export const fetchItems = serverLoader(async () => ({ items: [] }), { scope: 'public' });",
      'export const saveItem = serverAction(async (input: { name: string }) => input);',
    ].join('\n');

    const aliceClient = transformServerCode(source, {
      id: '/Users/alice/app/src/a.server.ts',
      projectRoot: '/Users/alice/app',
      ssr: false,
    });
    const ciClient = transformServerCode(source, {
      id: '/home/ci/work/src/a.server.ts',
      projectRoot: '/home/ci/work',
      ssr: false,
    });

    expect(aliceClient.code).toBe(ciClient.code);
    expect(aliceClient.code).toMatch(/loader_fetchItems_[0-9a-f]{8}/);
    expect(aliceClient.code).toMatch(/action_saveItem_[0-9a-f]{8}/);

    const aliceSsr = transformServerCode(source, {
      id: '/Users/alice/app/src/a.server.ts',
      projectRoot: '/Users/alice/app',
      ssr: true,
    });
    const ciSsr = transformServerCode(source, {
      id: '/home/ci/work/src/a.server.ts',
      projectRoot: '/home/ci/work',
      ssr: true,
    });

    expect(aliceSsr.code).toBe(ciSsr.code);
  });

  it('eliminates mutually recursive server-only helper functions and their server imports via mark-and-sweep DCE', () => {
    const source = [
      "import { serverLoader } from 'reknew';",
      "import { db } from './db.server';",
      'function helperA(): unknown { return helperB(); }',
      'function helperB(): unknown { return db.query() || helperA(); }',
      "export const myLoader = serverLoader(async () => helperA(), { scope: 'public' });",
    ].join('\n');

    const result = transformServerCode(source, {
      id: '/src/mutually-recursive.ts',
      ssr: false,
    });

    expect(result.code).toContain('__createLoaderProxy');
    expect(result.code).not.toContain('helperA');
    expect(result.code).not.toContain('helperB');
    expect(result.code).not.toContain('./db.server');
  });

  it('strips dead sibling declarators around serverLoader in multi-declarator const without MagicString conflicts', () => {
    const source = [
      "import { PrismaClient } from '@prisma/client';",
      "import { serverLoader } from 'reknew';",
      "const db = new PrismaClient(), myLoader = serverLoader(async () => db.query(), { scope: 'public' });",
      'export { myLoader };',
    ].join('\n');

    const result = transformServerCode(source, {
      id: '/src/multi-decl-loader.ts',
      ssr: false,
    });

    expect(result.code).not.toContain('PrismaClient');
    expect(result.code).not.toContain('db.query');
    expect(result.code).not.toContain('serverLoader(');
    expect(result.code).toContain('myLoader = __createLoaderProxy(');
    expect(() =>
      parse(result.code, { sourceType: 'module', plugins: ['typescript', 'jsx'] }),
    ).not.toThrow();
  });

  it('keeps valid ESM when middle declarator is serverLoader and both outer declarators are dead', () => {
    const source = [
      "import { PrismaClient } from '@prisma/client';",
      "import { serverLoader } from 'reknew';",
      "const a = new PrismaClient(), b = serverLoader(async () => a.x(), { scope: 'public' }), c = new PrismaClient();",
      'export { b };',
    ].join('\n');

    const result = transformServerCode(source, {
      id: '/src/multi-decl-middle.ts',
      ssr: false,
    });

    expect(result.code).not.toContain('PrismaClient');
    expect(result.code).not.toContain('a.x()');
    expect(result.code).toContain('b = __createLoaderProxy(');
    expect(() =>
      parse(result.code, { sourceType: 'module', plugins: ['typescript', 'jsx'] }),
    ).not.toThrow();
  });

  it('removes unexported unused serverLoader and avoids injecting unused proxy import', () => {
    const source = [
      "import { PrismaClient } from '@prisma/client';",
      "import { serverLoader } from 'reknew';",
      'const db = new PrismaClient();',
      'const internalLoader = serverLoader(async () => db.query());',
      'export const ok = 1;',
    ].join('\n');

    const result = transformServerCode(source, {
      id: '/src/unexported-loader.ts',
      ssr: false,
    });

    expect(result.code).not.toContain('internalLoader');
    expect(result.code).not.toContain('PrismaClient');
    expect(result.code).not.toContain('__createLoaderProxy');
    expect(result.code).toContain('export const ok = 1;');
    expect(() =>
      parse(result.code, { sourceType: 'module', plugins: ['typescript', 'jsx'] }),
    ).not.toThrow();
  });

  it('strips non-RPC value exports from .server modules in client transforms while keeping tags, types, and RPC proxies', () => {
    const source = [
      "import { serverLoader, createTag } from 'reknew';",
      "import { db } from './db';",
      'export type Post = { id: string; title: string };',
      "export const SECRET = 's';",
      'export const mockDb = { a: 1 };',
      'export function queryDb() {',
      '  return db.find();',
      '}',
      "export const ArticleTag = createTag('article');",
      'export const articleLoader = serverLoader(async () => db.find(), {',
      "  id: 'article_loader',",
      "  scope: 'public',",
      '});',
    ].join('\n');

    const result = transformServerCode(source, {
      id: '/src/entities/article/model/article.server.ts',
      ssr: false,
    });

    expect(result.code).not.toContain('SECRET');
    expect(result.code).not.toContain('mockDb');
    expect(result.code).not.toContain('queryDb');
    expect(result.code).not.toContain('./db');
    expect(result.code).toContain('export type Post');
    expect(result.code).toContain('ArticleTag');
    expect(result.code).toContain('createTag');
    expect(result.code).toContain('__createLoaderProxy');
    expect(() =>
      parse(result.code, { sourceType: 'module', plugins: ['typescript', 'jsx'] }),
    ).not.toThrow();
  });
});
