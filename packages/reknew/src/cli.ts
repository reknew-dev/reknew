import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  type AnyServerAction,
  createNodeHandler,
  emitVercelBuildOutput,
  type NodeAdapterOptions,
  resolveServerRuntimeConfig,
  type ViteManifestChunk,
} from 'reknew/server';
import type { AnyServerLoader, ReknewConfig, RouteManifest } from './types';

interface ParsedCliArgs {
  command?: string;
  help: boolean;
  version: boolean;
  port?: number;
  host?: string;
  adapter?: string;
}

interface BuiltServerEntry {
  manifest: RouteManifest;
  getLoaders: () => Record<string, AnyServerLoader>;
  getActions: () => Record<string, AnyServerAction>;
  config?: Partial<ReknewConfig> & Partial<NodeAdapterOptions>;
}

const HELP_TEXT = `Usage: reknew <command> [options]

Commands:
  dev       Start the Reknew development server
  build     Build client and SSR server bundles for production
  start     Start the production HTTP server

Options:
  -p, --port <number>     Port to listen on (default: 3000 for start)
  -h, --host <string>     Host address to bind
      --adapter <name>    Deployment adapter target (e.g. vercel)
      --help              Show help information
  -v, --version           Show CLI version`;

function readCliVersion(): string {
  try {
    const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '../package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0-reserved';
  } catch {
    return '0.0.0-reserved';
  }
}

function parseCliArgs(argv: string[]): ParsedCliArgs {
  const result: ParsedCliArgs = {
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token) {
      continue;
    }
    if (token === '--help' || token === 'help') {
      result.help = true;
    } else if (token === '--version' || token === '-v') {
      result.version = true;
    } else if (token === '--port' || token === '-p') {
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        result.port = Number(next);
        i += 1;
      }
    } else if (token.startsWith('--port=')) {
      const val = token.slice('--port='.length);
      if (/^\d+$/.test(val)) {
        result.port = Number(val);
      }
    } else if (token === '--host' || token === '-h') {
      const next = argv[i + 1];
      if (token === '-h' && (!next || next.startsWith('-'))) {
        result.help = true;
      } else if (next && !next.startsWith('-')) {
        result.host = next;
        i += 1;
      }
    } else if (token.startsWith('--host=')) {
      result.host = token.slice('--host='.length);
    } else if (token === '--adapter') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        result.adapter = next;
        i += 1;
      }
    } else if (token.startsWith('--adapter=')) {
      result.adapter = token.slice('--adapter='.length);
    } else if (!token.startsWith('-') && !result.command) {
      result.command = token;
    }
  }

  return result;
}

function resolveRealPath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

async function runDevCommand(cwd: string, args: ParsedCliArgs): Promise<void> {
  const { createServer: createViteServer } = await import('vite');
  const server = await createViteServer({
    root: cwd,
    server: {
      ...(args.port !== undefined ? { port: args.port } : {}),
      ...(args.host !== undefined ? { host: args.host } : {}),
    },
  });
  await server.listen();
  server.printUrls();
}

async function runBuildCommand(cwd: string, args: ParsedCliArgs): Promise<void> {
  const targetAdapter = args.adapter ?? (process.env.VERCEL === '1' ? 'vercel' : undefined);
  if (targetAdapter && targetAdapter !== 'vercel') {
    console.error(`[reknew] Unknown build adapter: "${targetAdapter}".`);
    process.exitCode = 1;
    return;
  }

  const { build } = await import('vite');
  await build({
    root: cwd,
    build: {
      outDir: 'dist/client',
      emptyOutDir: true,
      manifest: true,
    },
  });
  await build({
    root: cwd,
    ssr: {
      external: ['reknew', 'reknew/server', 'reknew/vite', 'reknew/types', 'react', 'react-dom'],
    },
    build: {
      ssr: true,
      outDir: 'dist/server',
      emptyOutDir: true,
      rollupOptions: {
        input: 'virtual:reknew/server-entry',
        output: {
          entryFileNames: 'entry.js',
        },
      },
    },
  });

  if (targetAdapter === 'vercel') {
    const entryPath = resolve(cwd, 'dist/server/entry.js');
    let vercelConfig: ReknewConfig['vercel'];
    if (existsSync(entryPath)) {
      try {
        const entry = (await import(pathToFileURL(entryPath).href)) as BuiltServerEntry;
        vercelConfig = entry.config?.vercel;
      } catch {}
    }
    await emitVercelBuildOutput({
      cwd,
      vercelConfig,
    });
  }
}

/**
 * Builds Node HTTP adapter options from a compiled Reknew server entry and Vite client manifest.
 */
export function buildNodeOptionsFromEntry(
  entry: BuiltServerEntry,
  viteManifest: Record<string, ViteManifestChunk>,
  clientDistDir: string,
): NodeAdapterOptions {
  const resolved = resolveServerRuntimeConfig(entry.config ?? {});
  return {
    manifest: entry.manifest,
    loaders: entry.getLoaders(),
    actions: entry.getActions(),
    viteManifest,
    clientDistDir,
    ...resolved,
  };
}

async function runStartCommand(cwd: string, args: ParsedCliArgs): Promise<void> {
  const entryPath = resolve(cwd, 'dist/server/entry.js');
  const clientDistDir = resolve(cwd, 'dist/client');
  const manifestPath = resolve(clientDistDir, '.vite/manifest.json');

  if (!existsSync(entryPath) || !existsSync(manifestPath)) {
    console.error('Run "reknew build" first.');
    process.exitCode = 1;
    return;
  }

  const entry = (await import(pathToFileURL(entryPath).href)) as BuiltServerEntry;
  const viteManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
    string,
    ViteManifestChunk
  >;

  const nodeHandler = createNodeHandler(
    buildNodeOptionsFromEntry(entry, viteManifest, clientDistDir),
  );

  const envPort = process.env.PORT ? Number(process.env.PORT) : undefined;
  const port = args.port ?? (envPort !== undefined && Number.isFinite(envPort) ? envPort : 3000);
  const host = args.host ?? process.env.HOST ?? '0.0.0.0';

  const httpServer = createServer((req, res) => {
    void nodeHandler(req, res);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once('error', rejectListen);
    httpServer.listen(port, host, () => resolveListen());
  });

  const displayHost = host === '0.0.0.0' ? 'localhost' : host;
  console.log(`[reknew] Server listening on http://${displayHost}:${port}`);

  const shutdown = () => {
    httpServer.close(() => {
      process.exit(0);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

/**
 * Executes the Reknew CLI entrypoint with the provided argument list and working directory.
 */
export async function runCli(argv: string[], cwd = process.cwd()): Promise<void> {
  const parsed = parseCliArgs(argv);
  const resolvedCwd = resolve(cwd);

  if (parsed.version) {
    console.log(readCliVersion());
    return;
  }

  if (parsed.help || !parsed.command) {
    console.log(HELP_TEXT);
    return;
  }

  if (parsed.command === 'dev') {
    await runDevCommand(resolvedCwd, parsed);
    return;
  }

  if (parsed.command === 'build') {
    await runBuildCommand(resolvedCwd, parsed);
    return;
  }

  if (parsed.command === 'start') {
    await runStartCommand(resolvedCwd, parsed);
    return;
  }

  console.error(`[reknew] Unknown command: "${parsed.command}".`);
  console.log(HELP_TEXT);
  process.exitCode = 1;
}

const mainArg = process.argv[1];
const isDirectExecution =
  typeof mainArg === 'string' &&
  mainArg.length > 0 &&
  resolveRealPath(fileURLToPath(import.meta.url)) === resolveRealPath(mainArg);

if (isDirectExecution) {
  void runCli(process.argv.slice(2)).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
