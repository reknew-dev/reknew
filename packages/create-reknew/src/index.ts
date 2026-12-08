import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

function resolveReknewDependencyRange(): string {
  const injectedVersion = process.env.REKNEW_VERSION;
  if (injectedVersion) {
    return `^${injectedVersion}`;
  }
  const reknewPkgPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../reknew/package.json',
  );
  const reknewPkg = JSON.parse(readFileSync(reknewPkgPath, 'utf8')) as { version: string };
  return `^${reknewPkg.version}`;
}

function buildTemplateFiles(projectName: string): Record<string, string> {
  const pkgJson = {
    name: projectName,
    private: true,
    type: 'module',
    scripts: {
      dev: 'reknew dev',
      build: 'reknew build',
      start: 'reknew start',
      typecheck: 'tsc --noEmit',
    },
    dependencies: {
      react: '^19.2.0',
      'react-dom': '^19.2.0',
      reknew: resolveReknewDependencyRange(),
    },
    devDependencies: {
      '@types/react': '^19.0.0',
      '@types/react-dom': '^19.0.0',
      typescript: '^5.8.0',
      vite: '^8.3.6',
    },
  };

  const tsconfigJson = {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      jsx: 'react-jsx',
      strict: true,
      noUncheckedIndexedAccess: true,
      skipLibCheck: true,
      noEmit: true,
    },
    include: ['app/**/*', 'src/**/*', '.reknew/routes.d.ts', 'vite.config.ts'],
  };

  return {
    'package.json': `${JSON.stringify(pkgJson, null, 2)}\n`,
    'tsconfig.json': `${JSON.stringify(tsconfigJson, null, 2)}\n`,
    'vite.config.ts': `import reknew from 'reknew/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [reknew()],
});
`,
    '.gitignore': `node_modules
dist
.reknew
.env
`,
    'app/layout.tsx': `import type { ReactNode } from 'react';
import { Link } from 'reknew';

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <div style={{ fontFamily: 'system-ui, sans-serif', margin: '0 auto', maxWidth: 720, padding: '2rem' }}>
      <header style={{ borderBottom: '1px solid #e5e7eb', marginBottom: '2rem', paddingBottom: '1rem' }}>
        <nav>
          <Link to="/" style={{ fontWeight: 700, textDecoration: 'none' }}>
            Reknew App
          </Link>
        </nav>
      </header>
      <main>{children}</main>
    </div>
  );
}
`,
    'app/page.tsx': `import { createHead, serverLoader } from 'reknew';

const greetingLoader = serverLoader(
  async () => ({
    heading: 'Render what is new, reuse what you knew.',
    timestamp: new Date().toISOString(),
  }),
  {
    id: 'homeGreetingLoader',
    scope: 'public',
    staleTime: 30_000,
  },
);

export const head = createHead(
  greetingLoader,
  () => ({}),
  ({ data }) => ({
    title: data.heading,
  }),
);

export default function HomePage() {
  const data = greetingLoader.read();

  return (
    <section>
      <h1>{data.heading}</h1>
      <p>Server data loaded at: {data.timestamp}</p>
    </section>
  );
}
`,
    'app/not-found.tsx': `import { Link } from 'reknew';

export default function NotFoundPage() {
  return (
    <section>
      <h1>404 - Page Not Found</h1>
      <p>The page you requested could not be found.</p>
      <Link to="/">Return Home</Link>
    </section>
  );
}
`,
    'app/error.tsx': `export default function ErrorPage({
  error,
  reset,
}: {
  error: unknown;
  reset: () => void;
}) {
  const message = error instanceof Error ? error.message : String(error);

  return (
    <section>
      <h1>Something went wrong</h1>
      <p>{message}</p>
      <button type="button" onClick={reset}>
        Try again
      </button>
    </section>
  );
}
`,
    'app/api/health/route.ts': `export function GET() {
  return Response.json({ ok: true });
}
`,
    'AGENTS.md': `# Project Instructions for AI Coding Agents

This application is built with **Reknew** (React 19 + Vite meta-framework). It is **not** Next.js or Remix.

## Read Before Writing Code

Always consult the version-matched documentation bundled in \`node_modules/reknew/\` before creating routes, loaders, actions, API endpoints, or middleware:

1. Start with \`node_modules/reknew/skills/reknew/SKILL.md\` (concise rules, anti-hallucination table, and canonical patterns).
2. For complete details, read \`node_modules/reknew/docs/llms-full.txt\` or individual guides in \`node_modules/reknew/docs/\`.

## Non-Negotiable Rules

- **No directives:** Never write \`'use client'\` or \`'use server'\`.
- **Correct imports:** Import client/shared APIs (\`serverLoader\`, \`serverAction\`, \`useLoaderData\`, \`useAction\`, \`Link\`, \`Image\`, \`Form\`, \`createHead\`, \`useParams\`, \`useSearchParams\`, \`redirect\`, \`notFound\`) from \`'reknew'\`, server-only APIs (\`getRequestContext\`) from \`'reknew/server'\`, and types from \`'reknew/types'\`. Never import from \`next/*\`.
- **Routing boundary:** Route files (\`page.tsx\`, \`layout.tsx\`, \`loading.tsx\`, \`error.tsx\`, \`not-found.tsx\`, \`route.ts\`, \`middleware.ts\`) live exclusively in \`app/\`. Keep shared components, models, and \`*.server.ts\` files in \`src/\`.
- **Loader hook rules:** \`loader.read()\` invokes React hooks internally—call it only at the top level of components or custom hooks (never inside conditionals, loops, or event handlers). Zero-arg and all-optional loaders can be called as \`loader.read()\`. Use \`useCache().fetch()\` in event handlers, or \`useLoaderData(loader, args)\` when strict hook linting requires a \`use*\` prefix.
- **Public vs Private safety:** Never access cookies, headers, session users, or authenticated \`ctx.fetch()\` calls inside \`scope: 'public'\` loaders. In mixed routes (\`public\` + \`private\`), wrap \`private\` loader reads inside a local \`<Suspense>\` boundary to preserve \`SHELL\` streaming.
- **Verification:** Run \`pnpm typecheck\` and \`pnpm build\` after making changes.
`,
  };
}

/**
 * Scaffolds a zero-friction single-template Reknew application into `targetDir`.
 */
export function scaffoldProject(targetDir: string, projectName: string): void {
  const resolvedTarget = resolve(targetDir);
  if (existsSync(resolvedTarget)) {
    if (!statSync(resolvedTarget).isDirectory()) {
      throw new Error(
        `[create-reknew] Target path "${resolvedTarget}" already exists and is not a directory.`,
      );
    }
    if (readdirSync(resolvedTarget).length > 0) {
      throw new Error(
        `[create-reknew] Target directory "${resolvedTarget}" already exists and is not empty.`,
      );
    }
  } else {
    mkdirSync(resolvedTarget, { recursive: true });
  }

  const sanitizedName = projectName.trim() || 'my-reknew-app';
  const files = buildTemplateFiles(sanitizedName);

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = resolve(resolvedTarget, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf8');
  }
}

/**
 * Executes the `create-reknew` CLI with optional project name argument or single readline prompt.
 */
export async function runCreateCli(argv: string[], cwd = process.cwd()): Promise<void> {
  const rawArg = argv.find((arg) => arg.length > 0 && !arg.startsWith('-'));
  let rawProjectInput = rawArg?.trim();

  if (!rawProjectInput) {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      const answer = await rl.question('Project name (my-reknew-app): ');
      rawProjectInput = answer.trim() || 'my-reknew-app';
    } finally {
      rl.close();
    }
  }

  const resolvedCwd = resolve(cwd);
  const targetDir = resolve(resolvedCwd, rawProjectInput);
  const projectName = rawProjectInput === '.' ? basename(resolvedCwd) : basename(rawProjectInput);

  scaffoldProject(targetDir, projectName);

  const displayDir = rawProjectInput === '.' ? '.' : rawProjectInput;
  console.log(`\nCreated Reknew app "${projectName}" at ${targetDir}`);
  console.log('\nNext steps:');
  if (displayDir !== '.') {
    console.log(`  cd ${displayDir}`);
  }
  console.log('  pnpm install');
  console.log('  pnpm dev');
}

function resolveRealPath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

const mainArg = process.argv[1];
const isDirectExecution =
  typeof mainArg === 'string' &&
  mainArg.length > 0 &&
  resolveRealPath(fileURLToPath(import.meta.url)) === resolveRealPath(mainArg);

if (isDirectExecution) {
  void runCreateCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
