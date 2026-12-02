import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  type AnyServerAction,
  createNodeHandler,
  createServerMemoryCache,
  detectRuntimeMode,
  type NodeAdapterOptions,
  type ViteManifestChunk,
} from 'reknew/server';
import type { AnyServerLoader, ReknewConfig, RouteManifest } from './types';

interface ParsedCliArgs {
  command?: string;
  help: boolean;
  version: boolean;
  port?: number;
  host?: string;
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
  -p, --port <number>  Port to listen on (default: 3000 for start)
  -h, --host <string>  Host address to bind
      --help           Show help information
  -v, --version        Show CLI version`;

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

async function runBuildCommand(cwd: string): Promise<void> {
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
}

/**
 * Builds Node HTTP adapter options from a compiled Reknew server entry and Vite client manifest.
 */
export function buildNodeOptionsFromEntry(
  entry: BuiltServerEntry,
  viteManifest: Record<string, ViteManifestChunk>,
  clientDistDir: string,
): NodeAdapterOptions {
  const cfg = entry.config ?? {};
  const mode = cfg.mode ?? detectRuntimeMode();
  const memoryCache =
    cfg.memoryCache ??
    (mode === 'serverless' && !cfg.cache?.storeAdapter
      ? undefined
      : createServerMemoryCache({
          maxMemoryBytes: cfg.cache?.maxMemoryBytes,
          storeAdapter: cfg.cache?.storeAdapter,
          enableLocalCache: cfg.cache?.enableLocalCache,
        }));

  return {
    manifest: entry.manifest,
    loaders: entry.getLoaders(),
    actions: entry.getActions(),
    viteManifest,
    clientDistDir,
    mode,
    memoryCache,
    secrets: cfg.secrets ?? cfg.security?.secrets,
    preventCrossSite: cfg.preventCrossSite ?? cfg.security?.preventPublicLoaderCrossSite,
    requireReknewRequest: cfg.requireReknewRequest ?? cfg.security?.requireReknewRequest,
    maxBodyBytes: cfg.maxBodyBytes ?? cfg.security?.maxActionBodyBytes,
    shellCache: cfg.shellCache ?? cfg.ssr?.shellCache,
    shellTimeoutMs: cfg.shellTimeoutMs ?? cfg.ssr?.shellTimeoutMs,
    cacheQueryAllowlist: cfg.cacheQueryAllowlist ?? cfg.ssr?.cacheQueryAllowlist,
    cacheQueryIgnore: cfg.cacheQueryIgnore ?? cfg.ssr?.cacheQueryIgnore,
    images: cfg.images,
    debug: cfg.debug,
    trustProxy: cfg.trustProxy ?? cfg.server?.trustProxy,
    buildId: cfg.buildId ?? cfg.server?.buildId,
    lang: cfg.lang ?? cfg.server?.lang,
    rootId: cfg.rootId ?? cfg.server?.rootId,
    cspTemplate: cfg.cspTemplate ?? cfg.server?.cspTemplate,
    getCookies: cfg.getCookies ?? cfg.server?.getCookies,
    getHeaders: cfg.getHeaders ?? cfg.server?.getHeaders,
    getSessionUser: cfg.getSessionUser ?? cfg.server?.getSessionUser,
    resolveUserScope: cfg.resolveUserScope ?? cfg.server?.resolveUserScope,
    resolvePostActionContext:
      cfg.resolvePostActionContext ??
      (cfg.server?.resolvePostActionContext as NodeAdapterOptions['resolvePostActionContext']),
    onLog: cfg.onLog ?? cfg.server?.onLog,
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
    await runBuildCommand(resolvedCwd);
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
