import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { isBuiltin } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfigFromFile, type Plugin } from 'vite';
import { configureImages } from '../runtime/react/image';
import {
  type ActionHandlerOptions,
  type AnyServerLoader,
  createDebugLogger,
  createRequestHandler,
  createServerMemoryCache,
  type DebugLoggerOptions,
  getAllServerActions,
  getAllServerLoaders,
  handleApiRoute,
  handleImageRequest,
  handleRpcRequest,
  handleSsr,
  type SsrHandlerOptions,
} from '../server';
import { mergeReknewConfigs } from '../server/config';
import { parseCookieHeader } from '../server/cookies';
import {
  copyWebResponseHeaders,
  nodeRequestToWebRequest,
  normalizeUrlPath,
  sendWebResponse,
} from '../server/http-bridge';
import { createLocalImageAssetLoader } from '../server/local-image-asset';
import type {
  AnyHeadDefinition,
  ApiRouteHandlers,
  CspDirectives,
  DocumentShellConfig,
  MiddlewareConfig,
  MiddlewareFunction,
  ReknewConfig,
  ReknewDebugOptions,
  RoutePreloadFunction,
  RouteManifest as RuntimeRouteManifest,
  ServerCacheStoreAdapter,
  SsrShellCacheMode,
} from '../types';
import {
  getAllowedServerModuleExports,
  parseModuleAst,
  transformServerCode,
} from './ast-transform';
import {
  extractHeadModule,
  generateRouteManifest,
  generateRoutesDeclaration,
  matchApiRoute,
  matchRoute,
  type RouteManifest,
} from './manifest-generator';

export interface ReknewPluginOptions {
  mode?: 'stateful' | 'serverless';
  debug?: boolean | ReknewDebugOptions | DebugLoggerOptions;
  cache?: {
    maxMemoryBytes?: number;
    storeAdapter?: ServerCacheStoreAdapter;
    enableLocalCache?: boolean;
  };
  security?: {
    secrets?: [string, ...string[]];
    serverOnlyPackages?: string[];
    preventPublicLoaderCrossSite?: boolean;
    requireReknewRequest?: boolean;
    maxActionBodyBytes?: number;
    maxPublicLoaderArgsLength?: number;
    csp?: CspDirectives;
  };
  ssr?: {
    shellTimeoutMs?: number;
    cacheQueryAllowlist?: string[];
    cacheQueryIgnore?: string[];
    /** Controls SSR shell caching behavior: 'all' (STATIC + SHELL), 'static-only' (STATIC only), or 'off' (disabled). Default: 'all'. */
    shellCache?: SsrShellCacheMode;
    staleWhileRevalidateMs?: number;
    document?: DocumentShellConfig;
  };
  dev?: {
    getSessionUser?: (req: Request) => Promise<unknown> | unknown;
    resolveUserScope?: (req: Request) => Promise<string> | string;
  };
  server?: ReknewConfig['server'];
  images?: ReknewConfig['images'];
  platform?: ReknewConfig['platform'];
}

export type ViteAliasConfig =
  | Record<string, string>
  | Array<{ find: string | RegExp; replacement: string }>;

export interface ClientBoundaryCheckOptions {
  ssr?: boolean;
  serverOnlyPackages?: string[];
  projectRoot?: string;
  aliases?: ViteAliasConfig;
}

const BUILTIN_SERVER_PACKAGES = ['reknew/server', 'reknew/vite'];
const SERVER_MODULE_REGEX = /\.server(?:\.(?:ts|tsx|js|jsx|mjs|cjs))?$/;
const SUPPORTED_SOURCE_EXTS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];
const REKNEW_CONFIG_FILES = [
  'reknew.config.ts',
  'reknew.config.mts',
  'reknew.config.mjs',
  'reknew.config.js',
];

function findReknewConfigFile(projectRoot: string): string | null {
  for (const filename of REKNEW_CONFIG_FILES) {
    const fullPath = resolve(projectRoot, filename);
    if (existsSync(fullPath)) {
      return fullPath;
    }
  }
  return null;
}

async function loadReknewConfigFile(
  projectRoot: string,
  command: 'serve' | 'build',
  mode: string,
): Promise<Partial<ReknewPluginOptions> | null> {
  for (const filename of REKNEW_CONFIG_FILES) {
    const fullPath = resolve(projectRoot, filename);
    if (!existsSync(fullPath)) {
      continue;
    }
    try {
      const loaded = await loadConfigFromFile({ command, mode }, fullPath, projectRoot);
      if (loaded?.config && typeof loaded.config === 'object') {
        return loaded.config as Partial<ReknewPluginOptions>;
      }
    } catch (err) {
      console.warn(`[reknew] Failed to load config file "${fullPath}":`, err);
    }
    if (filename.endsWith('.js') || filename.endsWith('.mjs')) {
      try {
        const mod = (await import(pathToFileURL(fullPath).href)) as {
          default?: Partial<ReknewPluginOptions>;
        };
        if (mod?.default && typeof mod.default === 'object') {
          return mod.default;
        }
      } catch (err) {
        console.warn(`[reknew] Failed to import config file "${fullPath}":`, err);
      }
    }
  }
  return null;
}

function isUnderDir(targetPath: string, dirPath: string): boolean {
  return targetPath === dirPath || targetPath.startsWith(`${dirPath}${sep}`);
}

function extractDebugFlag(opt: ReknewPluginOptions['debug']): boolean | ReknewDebugOptions {
  if (typeof opt === 'object' && opt !== null && ('print' in opt || 'debug' in opt)) {
    return opt.debug ?? true;
  }
  return (opt as boolean | ReknewDebugOptions) ?? true;
}

function extractCspNonce(cspHeader: string | null): string | null {
  if (!cspHeader) {
    return null;
  }
  const match = cspHeader.match(/'nonce-([^']+)'/);
  return match?.[1] ?? null;
}

function allowDevWsInCsp(headers: Headers): Headers {
  const csp = headers.get('content-security-policy');
  if (!csp) {
    return headers;
  }
  const nextHeaders = new Headers(headers);
  if (/connect-src\s+[^;]+/i.test(csp)) {
    const updated = csp.replace(/connect-src\s+([^;]+)/i, (_m, val: string) => {
      const tokens = val
        .trim()
        .split(/\s+/)
        .filter((t) => t.length > 0 && t.toLowerCase() !== "'none'");
      const cleaned = tokens.join(' ');
      if (!/(?:^|\s)ws:(?=\s|$)/i.test(cleaned)) tokens.push('ws:');
      if (!/(?:^|\s)wss:(?=\s|$)/i.test(cleaned)) tokens.push('wss:');
      return `connect-src ${tokens.join(' ')}`;
    });
    nextHeaders.set('content-security-policy', updated);
  } else {
    const defaultMatch = csp.match(/default-src\s+([^;]+)/i);
    const inheritedTokens = defaultMatch?.[1]
      ? defaultMatch[1]
          .trim()
          .split(/\s+/)
          .filter((t) => t.length > 0 && t.toLowerCase() !== "'none'")
      : [];
    const inherited = inheritedTokens.length > 0 ? inheritedTokens.join(' ') : "'self'";
    const trimmed = csp.trim().replace(/;$/, '');
    nextHeaders.set('content-security-policy', `${trimmed}; connect-src ${inherited} ws: wss:;`);
  }
  return nextHeaders;
}

function injectNonceIntoScripts(htmlSnippet: string, nonce: string | null): string {
  if (!nonce) {
    return htmlSnippet;
  }
  return htmlSnippet.replace(/<script\b(?![^>]*\bnonce=)/gi, `<script nonce="${nonce}"`);
}

async function extractDevHeadScripts(
  transformIndexHtml: ((url: string, html: string) => Promise<string>) | undefined,
  url: string,
  nonce: string | null,
): Promise<string> {
  if (!transformIndexHtml) {
    return '';
  }
  const probe = await transformIndexHtml(url, '<head></head>');
  const match = probe.match(/<head>([\s\S]*?)<\/head>/i);
  const inner = match?.[1] ?? '';
  return injectNonceIntoScripts(inner, nonce);
}

async function sendStreamingDevHtmlResponse(
  res: ServerResponse,
  webResponse: Response,
  devHeadScripts: string,
): Promise<void> {
  const headers = new Headers(allowDevWsInCsp(webResponse.headers));
  if (devHeadScripts) {
    headers.delete('content-length');
  }
  res.statusCode = webResponse.status;
  res.statusMessage = webResponse.statusText;
  copyWebResponseHeaders(res, headers);
  if (!webResponse.body) {
    res.end();
    return;
  }
  if (!devHeadScripts) {
    const reader = webResponse.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
    } finally {
      res.end();
    }
    return;
  }

  const reader = webResponse.body.getReader();
  const pendingChunks: Buffer[] = [];
  let totalLen = 0;
  const maxProbeBytes = 16_384;
  let injected = false;

  function writeInjectedBuffer(rawBuf: Buffer): void {
    const headPrefix = rawBuf.subarray(0, Math.min(rawBuf.length, 4096)).toString('ascii');
    const headMatch = headPrefix.match(/<head(?:\s[^>]*)?>/i);
    if (headMatch && headMatch.index !== undefined) {
      const headEndIdx = headMatch.index + headMatch[0].length;
      res.write(rawBuf.subarray(0, headEndIdx));
      res.write(Buffer.from(devHeadScripts, 'utf8'));
      res.write(rawBuf.subarray(headEndIdx));
      return;
    }
    const asciiPrefix = rawBuf.subarray(0, Math.min(rawBuf.length, 64)).toString('ascii');
    const doctypeMatch = asciiPrefix.match(/^<!DOCTYPE[^>]*>/i);
    if (doctypeMatch) {
      const endByteIdx = doctypeMatch[0].length;
      res.write(rawBuf.subarray(0, endByteIdx));
      res.write(Buffer.from(devHeadScripts, 'utf8'));
      res.write(rawBuf.subarray(endByteIdx));
      return;
    }
    res.write(Buffer.from(devHeadScripts, 'utf8'));
    res.write(rawBuf);
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        if (!injected && pendingChunks.length > 0) {
          writeInjectedBuffer(Buffer.concat(pendingChunks));
          injected = true;
        }
        break;
      }
      if (!injected) {
        const chunkBuf = Buffer.from(value);
        pendingChunks.push(chunkBuf);
        totalLen += chunkBuf.length;
        const combined = Buffer.concat(pendingChunks);
        const combinedPrefix = combined
          .subarray(0, Math.min(combined.length, 4096))
          .toString('ascii');
        if (/<head(?:\s[^>]*)?>/i.test(combinedPrefix) || totalLen >= maxProbeBytes) {
          injected = true;
          writeInjectedBuffer(combined);
          pendingChunks.length = 0;
        }
        continue;
      }
      res.write(value);
    }
  } finally {
    res.end();
  }
}

function stripQueryAndHash(id: string): string {
  const qIdx = id.indexOf('?');
  const hIdx = id.indexOf('#');
  let cutIdx = id.length;
  if (qIdx !== -1 && qIdx < cutIdx) cutIdx = qIdx;
  if (hIdx !== -1 && hIdx < cutIdx) cutIdx = hIdx;
  return id.slice(0, cutIdx);
}

function resolveAliasId(cleanId: string, projectRoot?: string, aliases?: ViteAliasConfig): string {
  if (aliases) {
    if (Array.isArray(aliases)) {
      for (const entry of aliases) {
        if (typeof entry.find === 'string') {
          if (cleanId === entry.find || cleanId.startsWith(`${entry.find}/`)) {
            return `${entry.replacement}${cleanId.slice(entry.find.length)}`;
          }
        } else if (entry.find instanceof RegExp && entry.find.test(cleanId)) {
          return cleanId.replace(entry.find, entry.replacement);
        }
      }
    } else {
      for (const [find, replacement] of Object.entries(aliases)) {
        if (cleanId === find || cleanId.startsWith(`${find}/`)) {
          return `${replacement}${cleanId.slice(find.length)}`;
        }
      }
    }
  }
  if (cleanId.startsWith('@/') && projectRoot) {
    return resolve(projectRoot, 'src', cleanId.slice(2));
  }
  return cleanId;
}

function hasRpcCallInAst(code: string, filePath: string): boolean {
  try {
    const ast = parseModuleAst(code, filePath);
    const body = ast?.program?.body;
    if (!Array.isArray(body)) {
      return false;
    }
    const localRpcNames = new Set<string>();
    const namespaceNames = new Set<string>();
    for (const stmt of body) {
      if (
        stmt.type === 'ImportDeclaration' &&
        (stmt.source?.value === 'reknew' || stmt.source?.value === 'reknew/server')
      ) {
        for (const sp of stmt.specifiers) {
          if (sp.type === 'ImportSpecifier' && sp.imported && sp.local) {
            const name = sp.imported.type === 'Identifier' ? sp.imported.name : sp.imported.value;
            if (name === 'serverLoader' || name === 'serverAction') {
              localRpcNames.add(sp.local.name);
            }
          } else if (sp.type === 'ImportNamespaceSpecifier' && sp.local) {
            namespaceNames.add(sp.local.name);
          }
        }
      }
    }
    if (localRpcNames.size === 0 && namespaceNames.size === 0) {
      return false;
    }
    let found = false;
    const visit = (node: unknown): void => {
      if (found || !node || typeof node !== 'object') {
        return;
      }
      const n = node as Record<string, unknown>;
      if (n.type === 'CallExpression' && n.callee && typeof n.callee === 'object') {
        const callee = n.callee as Record<string, unknown>;
        if (callee.type === 'Identifier' && localRpcNames.has(String(callee.name))) {
          found = true;
          return;
        }
        if (
          callee.type === 'MemberExpression' &&
          !callee.computed &&
          callee.object &&
          callee.property &&
          typeof callee.object === 'object' &&
          typeof callee.property === 'object'
        ) {
          const obj = callee.object as Record<string, unknown>;
          const prop = callee.property as Record<string, unknown>;
          if (
            obj.type === 'Identifier' &&
            namespaceNames.has(String(obj.name)) &&
            prop.type === 'Identifier' &&
            (prop.name === 'serverLoader' || prop.name === 'serverAction')
          ) {
            found = true;
            return;
          }
        }
      }
      for (const [key, val] of Object.entries(n)) {
        if (key === 'loc' || key === 'start' || key === 'end' || key === 'comments') {
          continue;
        }
        if (Array.isArray(val)) {
          for (const item of val) {
            visit(item);
          }
        } else if (val && typeof val === 'object') {
          visit(val);
        }
      }
    };
    visit(ast.program);
    return found;
  } catch {
    return false;
  }
}

function resolveServerModuleFilePath(
  id: string,
  importer: string | undefined,
  projectRoot?: string,
  aliases?: ViteAliasConfig,
): string | null {
  const cleanId = stripQueryAndHash(id);
  const aliasedId = resolveAliasId(cleanId, projectRoot, aliases);
  let basePath =
    aliasedId.startsWith('.') && importer ? resolve(dirname(importer), aliasedId) : aliasedId;

  if (
    aliasedId.startsWith('/') &&
    projectRoot &&
    !isUnderDir(aliasedId, projectRoot) &&
    !existsSync(aliasedId) &&
    !SUPPORTED_SOURCE_EXTS.some((ext) => existsSync(`${aliasedId}${ext}`))
  ) {
    basePath = resolve(projectRoot, aliasedId.slice(1));
  }

  if (existsSync(basePath)) {
    try {
      if (statSync(basePath).isFile()) {
        return basePath;
      }
    } catch {
      return null;
    }
  }

  for (const ext of SUPPORTED_SOURCE_EXTS) {
    const candidate = `${basePath}${ext}`;
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

function getAllowedServerExports(filePath: string): Set<string> {
  try {
    const content = readFileSync(filePath, 'utf8');
    return getAllowedServerModuleExports(content, filePath);
  } catch {
    return new Set();
  }
}

function isTransformableRpcModule(
  id: string,
  importer: string | undefined,
  projectRoot?: string,
  aliases?: ViteAliasConfig,
): boolean {
  const candidate = resolveServerModuleFilePath(id, importer, projectRoot, aliases);
  if (!candidate) {
    return false;
  }
  try {
    const content = readFileSync(candidate, 'utf8');
    return hasRpcCallInAst(content, candidate);
  } catch {
    return false;
  }
}

/**
 * Checks whether a module identifier is a Node.js built-in module.
 */
export function isNodeBuiltin(moduleName: string): boolean {
  const cleanName = stripQueryAndHash(moduleName);
  if (cleanName.startsWith('node:')) {
    return isBuiltin(cleanName);
  }
  return isBuiltin(cleanName);
}

/**
 * Checks whether a module identifier corresponds to a server-only module or package.
 */
export function isServerOnlyModule(id: string, serverOnlyPackages: string[] = []): boolean {
  const cleanId = stripQueryAndHash(id);
  if (isNodeBuiltin(cleanId)) {
    return true;
  }

  if (SERVER_MODULE_REGEX.test(cleanId)) {
    return true;
  }

  for (const pkg of [...BUILTIN_SERVER_PACKAGES, ...serverOnlyPackages]) {
    if (cleanId === pkg || cleanId.startsWith(`${pkg}/`)) {
      return true;
    }
  }

  return false;
}

/**
 * Asserts that a module imported in client code does not violate environment boundaries.
 */
export function assertClientBoundary(
  id: string,
  importer: string | undefined,
  options: ClientBoundaryCheckOptions = {},
): void {
  if (options.ssr) {
    return;
  }

  const cleanId = stripQueryAndHash(id);
  const serverOnlyPackages = [...BUILTIN_SERVER_PACKAGES, ...(options.serverOnlyPackages ?? [])];

  if (isNodeBuiltin(cleanId)) {
    throw new Error(
      `[reknew] Node.js built-in module "${id}" cannot be imported in client code (imported by ${importer ?? 'unknown'}).`,
    );
  }

  for (const pkg of serverOnlyPackages) {
    if (cleanId === pkg || cleanId.startsWith(`${pkg}/`)) {
      throw new Error(
        `[reknew] Server-only package "${id}" cannot be imported in client code (imported by ${importer ?? 'unknown'}).`,
      );
    }
  }

  if (SERVER_MODULE_REGEX.test(cleanId)) {
    const hasAssetOrRawQuery = /[?&](?:raw|url|inline|worker)(?:&|=|$)/i.test(id);
    if (
      !hasAssetOrRawQuery &&
      isTransformableRpcModule(cleanId, importer, options.projectRoot, options.aliases)
    ) {
      return;
    }
    throw new Error(
      `[reknew] Server-only module "${id}" cannot be imported in client code (imported by ${importer ?? 'unknown'}).`,
    );
  }
}

/**
 * Reknew Vite plugin for server code stripping and environment boundary enforcement.
 */
export function reknew(options: ReknewPluginOptions = {}): Plugin {
  let serverOnlyPackages = [...(options.security?.serverOnlyPackages ?? [])];
  let resolvedMode: 'stateful' | 'serverless' = options.mode ?? 'stateful';
  let resolvedCache: {
    maxMemoryBytes?: number;
    storeAdapter?: ServerCacheStoreAdapter;
    enableLocalCache?: boolean;
  } = {
    maxMemoryBytes: options.cache?.maxMemoryBytes,
    storeAdapter: options.cache?.storeAdapter,
    enableLocalCache: options.cache?.enableLocalCache,
  };
  let resolvedSecrets = options.security?.secrets;
  let resolvedPreventCrossSite = options.security?.preventPublicLoaderCrossSite;
  let resolvedRequireReknewRequest = options.security?.requireReknewRequest;
  let resolvedMaxActionBodyBytes = options.security?.maxActionBodyBytes;
  let resolvedMaxPublicLoaderArgsLength = options.security?.maxPublicLoaderArgsLength;
  let resolvedCspDirectives = options.security?.csp;
  let resolvedSsr = options.ssr;
  let resolvedDebug = options.debug;
  let resolvedDev = options.dev;
  let resolvedServer = options.server;
  let resolvedImages = options.images;
  let resolvedPlatform = options.platform;

  let projectRoot = process.cwd();
  let appDir = resolve(projectRoot, 'app');
  let dotReknewDir = resolve(projectRoot, '.reknew');
  let currentManifest: RouteManifest | null = null;
  let resolvedAliases: ViteAliasConfig | undefined;

  function syncManifestAndTypes(): void {
    if (!existsSync(appDir)) {
      return;
    }
    currentManifest = generateRouteManifest(appDir, projectRoot, resolvedAliases);
    const dts = generateRoutesDeclaration(currentManifest.routes);
    if (!existsSync(dotReknewDir)) {
      mkdirSync(dotReknewDir, { recursive: true });
    }
    writeFileSync(join(dotReknewDir, 'routes.d.ts'), dts, 'utf8');
    writeFileSync(
      join(dotReknewDir, 'route-manifest.json'),
      JSON.stringify(currentManifest, null, 2),
      'utf8',
    );
  }

  return {
    name: 'reknew',
    enforce: 'pre',
    config(userConfig, env) {
      if (env?.isSsrBuild || userConfig.build?.ssr) {
        return undefined;
      }
      const rootDir = userConfig.root ? resolve(userConfig.root) : process.cwd();
      const hasIndexHtml = existsSync(resolve(rootDir, 'index.html'));
      const hasCustomInput = Boolean(userConfig.build?.rollupOptions?.input);

      if (!hasIndexHtml && !hasCustomInput) {
        return {
          build: {
            manifest: userConfig.build?.manifest ?? true,
            rollupOptions: {
              input: 'virtual:reknew/client-entry',
            },
          },
        };
      }
      return undefined;
    },
    async configResolved(resolvedConfig) {
      projectRoot = resolvedConfig.root;
      appDir = resolve(projectRoot, 'app');
      dotReknewDir = resolve(projectRoot, '.reknew');
      resolvedAliases = resolvedConfig.resolve?.alias as ViteAliasConfig | undefined;

      const fileConfig = await loadReknewConfigFile(
        projectRoot,
        resolvedConfig.command ?? 'serve',
        resolvedConfig.mode ?? 'development',
      );
      if (fileConfig) {
        const merged = mergeReknewConfigs(fileConfig, options);
        serverOnlyPackages = [...(merged.security?.serverOnlyPackages ?? [])];
        resolvedMode = merged.mode ?? 'stateful';
        resolvedCache = {
          maxMemoryBytes: merged.cache?.maxMemoryBytes,
          storeAdapter: merged.cache?.storeAdapter,
          enableLocalCache: merged.cache?.enableLocalCache,
        };
        resolvedSecrets = merged.security?.secrets;
        resolvedPreventCrossSite = merged.security?.preventPublicLoaderCrossSite;
        resolvedRequireReknewRequest = merged.security?.requireReknewRequest;
        resolvedMaxActionBodyBytes = merged.security?.maxActionBodyBytes;
        resolvedMaxPublicLoaderArgsLength = merged.security?.maxPublicLoaderArgsLength;
        resolvedCspDirectives = merged.security?.csp;
        resolvedSsr = merged.ssr;
        resolvedDebug = merged.debug;
        resolvedDev =
          fileConfig.dev || options.dev ? { ...fileConfig.dev, ...options.dev } : undefined;
        resolvedServer = merged.server;
        resolvedImages = merged.images;
        resolvedPlatform = merged.platform;
      }
      if (typeof resolvedImages?.loader === 'function') {
        console.warn(
          '[reknew] Custom images.loader in reknew.config cannot be serialized to the client bundle; pass loader directly to <Image> or call configureImages() in shared code to keep SSR and client URLs consistent.',
        );
      }
      if (resolvedImages?.breakpoints) {
        configureImages({ breakpoints: resolvedImages.breakpoints });
      }
    },
    buildStart() {
      syncManifestAndTypes();
    },
    configureServer(server) {
      syncManifestAndTypes();
      const srcDir = resolve(projectRoot, 'src');
      const devStoreAdapter = resolvedCache.storeAdapter ?? resolvedPlatform?.cacheStore;
      const devMemoryCache =
        resolvedMode === 'serverless' && !devStoreAdapter
          ? undefined
          : createServerMemoryCache({
              maxMemoryBytes: resolvedCache.maxMemoryBytes,
              storeAdapter: devStoreAdapter,
              enableLocalCache: resolvedCache.enableLocalCache,
            });
      let rpcRoutesLoaded = false;

      function invalidateVirtualManifestModules(): void {
        for (const virtualId of [
          '\0virtual:reknew/routes',
          '\0virtual:reknew/manifest',
          '\0virtual:reknew/server-manifest',
          '\0virtual:reknew/server-entry',
        ]) {
          const mod = server.moduleGraph?.getModuleById?.(virtualId);
          if (mod) {
            server.moduleGraph.invalidateModule(mod);
          }
        }
      }

      function handleWatcherUpdate(targetPath: string, isChangeEvent: boolean): void {
        if (isUnderDir(targetPath, dotReknewDir)) {
          return;
        }
        rpcRoutesLoaded = false;
        void devMemoryCache?.clear();
        if (isUnderDir(targetPath, appDir) || isUnderDir(targetPath, srcDir)) {
          try {
            syncManifestAndTypes();
            invalidateVirtualManifestModules();
          } catch {}
        } else if (!isChangeEvent && isUnderDir(targetPath, projectRoot)) {
          invalidateVirtualManifestModules();
        }
      }

      server.watcher.on('add', (file) => handleWatcherUpdate(file, false));
      server.watcher.on('unlink', (file) => handleWatcherUpdate(file, false));
      server.watcher.on('addDir', (dir) => handleWatcherUpdate(dir, false));
      server.watcher.on('unlinkDir', (dir) => handleWatcherUpdate(dir, false));
      server.watcher.on('change', (file) => handleWatcherUpdate(file, true));

      server.middlewares.use(async (req, res, next) => {
        if (!req.url) {
          return next();
        }

        if (req.url.startsWith('/@') || req.url.startsWith('/node_modules/')) {
          return next();
        }

        const reqPath = req.url.split('?')[0] ?? req.url;
        const hasStaticExt = /\.[a-z0-9]+$/i.test(reqPath);
        const isReknewRoute = reqPath.startsWith('/_reknew/');
        const acceptsHtml =
          req.headers.accept?.includes('text/html') ||
          req.headers['sec-fetch-dest'] === 'document' ||
          req.headers.accept?.includes('*/*');
        let allowDotDynamicRoute = false;
        if (
          hasStaticExt &&
          req.headers.accept?.includes('text/html') &&
          currentManifest &&
          matchRoute(currentManifest, reqPath)
        ) {
          const relReqPath = reqPath.replace(/^\/+/, '');
          const rootCandidate = resolve(projectRoot, relReqPath);
          const publicCandidate = resolve(projectRoot, 'public', relReqPath);
          const isRootFile = isUnderDir(rootCandidate, projectRoot) && existsSync(rootCandidate);
          const isPublicFile =
            isUnderDir(publicCandidate, resolve(projectRoot, 'public')) &&
            existsSync(publicCandidate);
          if (!isRootFile && !isPublicFile) {
            allowDotDynamicRoute = true;
          }
        }
        const isHtml =
          (req.method === 'GET' || req.method === 'HEAD') &&
          (!hasStaticExt || allowDotDynamicRoute) &&
          acceptsHtml;
        const matchedApi =
          !isReknewRoute && currentManifest ? matchApiRoute(currentManifest, reqPath) : null;
        const hasMiddlewareForDynamicPath = Boolean(
          currentManifest?.middlewareFile && !hasStaticExt,
        );

        if (!isReknewRoute && !matchedApi && !isHtml && !hasMiddlewareForDynamicPath) {
          return next();
        }

        if (reqPath === '/_reknew/debug' && req.method === 'POST') {
          try {
            const chunks: Buffer[] = [];
            for await (const chunk of req) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
            const body = Buffer.concat(chunks).toString('utf8');
            const debugEvent = JSON.parse(body);
            const loggerOptions: DebugLoggerOptions =
              typeof resolvedDebug === 'object' &&
              resolvedDebug !== null &&
              'print' in resolvedDebug
                ? (resolvedDebug as DebugLoggerOptions)
                : {
                    debug: (resolvedDebug as boolean | ReknewDebugOptions) ?? true,
                  };
            const devLogger = createDebugLogger(loggerOptions);
            devLogger.log(debugEvent);
            res.statusCode = 204;
            res.end();
            return;
          } catch {
            res.statusCode = 400;
            res.end();
            return;
          }
        }

        const serverRuntime = server.ssrLoadModule
          ? await server.ssrLoadModule('reknew/server')
          : null;
        const effectiveCreateRequestHandler =
          serverRuntime?.createRequestHandler ?? createRequestHandler;
        const effectiveHandleRpc = serverRuntime?.handleRpcRequest ?? handleRpcRequest;
        const effectiveHandleApiRoute = serverRuntime?.handleApiRoute ?? handleApiRoute;
        const effectiveGetAllLoaders = serverRuntime?.getAllServerLoaders ?? getAllServerLoaders;
        const effectiveGetAllActions = serverRuntime?.getAllServerActions ?? getAllServerActions;
        const effectiveHandleSsr = serverRuntime?.handleSsr ?? handleSsr;
        const effectiveHandleImageRequest = serverRuntime?.handleImageRequest ?? handleImageRequest;
        const effectiveGetSessionUser =
          resolvedDev?.getSessionUser ?? resolvedServer?.getSessionUser;
        const effectiveResolveUserScope =
          resolvedDev?.resolveUserScope ?? resolvedServer?.resolveUserScope;
        const effectiveGetCookies =
          resolvedServer?.getCookies ??
          ((r: Request) => parseCookieHeader(r.headers.get('cookie')));
        const effectiveGetHeaders = resolvedServer?.getHeaders ?? ((r: Request) => r.headers);

        let fellThroughToViteNext = false;
        let fallbackSentinel: Response | null = null;

        const devHandler = effectiveCreateRequestHandler({
          manifest: { routes: [], match: () => null },
          mode: resolvedMode,
          memoryCache: devMemoryCache,
          secrets: resolvedSecrets ?? ['reknew-dev-secret'],
          preventCrossSite: resolvedPreventCrossSite,
          requireReknewRequest: resolvedRequireReknewRequest,
          maxBodyBytes: resolvedMaxActionBodyBytes,
          maxPublicLoaderArgsLength: resolvedMaxPublicLoaderArgsLength,
          bootstrapModules: ['/@id/virtual:reknew/client-entry'],
          buildId: resolvedServer?.buildId,
          lang: resolvedServer?.lang,
          rootId: resolvedServer?.rootId,
          cspTemplate: resolvedServer?.cspTemplate,
          cspDirectives: resolvedCspDirectives,
          document: resolvedSsr?.document,
          shellTimeoutMs: resolvedSsr?.shellTimeoutMs,
          cacheQueryAllowlist: resolvedSsr?.cacheQueryAllowlist,
          cacheQueryIgnore: resolvedSsr?.cacheQueryIgnore,
          shellCache: resolvedSsr?.shellCache,
          staleWhileRevalidateMs: resolvedSsr?.staleWhileRevalidateMs,
          getCookies: effectiveGetCookies,
          getHeaders: effectiveGetHeaders,
          getSessionUser: effectiveGetSessionUser,
          resolveUserScope: effectiveResolveUserScope,
          resolvePostActionContext: resolvedServer?.resolvePostActionContext as
            | ActionHandlerOptions['resolvePostActionContext']
            | undefined,
          debug: extractDebugFlag(resolvedDebug),
          onLog: resolvedServer?.onLog,
          platform: resolvedPlatform,
          images: {
            ...resolvedImages,
            loadLocalAsset: createLocalImageAssetLoader(resolve(projectRoot, 'public')),
          },
          resolveLoaders: async () => {
            if (server.ssrLoadModule && currentManifest && !rpcRoutesLoaded) {
              for (const r of currentManifest.routes) {
                if (r.pageFile) {
                  await server.ssrLoadModule(resolve(projectRoot, r.pageFile)).catch(() => {});
                }
                for (const lf of r.layoutFiles) {
                  await server.ssrLoadModule(resolve(projectRoot, lf)).catch(() => {});
                }
              }
              rpcRoutesLoaded = true;
            }
            return Object.fromEntries(effectiveGetAllLoaders());
          },
          resolveActions: async () => Object.fromEntries(effectiveGetAllActions()),
          resolveManifest: async (webReq: Request): Promise<RuntimeRouteManifest> => {
            if (!currentManifest) {
              syncManifestAndTypes();
            }
            const reqUrl = new URL(webReq.url);
            const targetPath = reqUrl.pathname;

            let loadedMiddleware: RuntimeRouteManifest['middleware'];
            if (currentManifest?.middlewareFile && server.ssrLoadModule) {
              const mwMod = (await server.ssrLoadModule(
                resolve(projectRoot, currentManifest.middlewareFile),
              )) as { default?: MiddlewareFunction; config?: MiddlewareConfig };
              if (typeof mwMod?.default === 'function') {
                loadedMiddleware = { handler: mwMod.default, config: mwMod.config };
              }
            }

            const matchedApiForPath =
              !targetPath.startsWith('/_reknew/') && currentManifest
                ? matchApiRoute(currentManifest, targetPath)
                : null;
            if (matchedApiForPath && server.ssrLoadModule) {
              const apiMod = (await server.ssrLoadModule(
                resolve(projectRoot, matchedApiForPath.route.routeFile),
              )) as ApiRouteHandlers;
              return {
                routes: [],
                match: () => null,
                middleware: loadedMiddleware,
                matchApi: () => ({
                  id: matchedApiForPath.route.id,
                  pattern: matchedApiForPath.route.pattern,
                  params: matchedApiForPath.params,
                  handlers: apiMod,
                }),
              };
            }

            if (targetPath.startsWith('/_reknew/')) {
              return {
                routes: [],
                match: () => null,
                middleware: loadedMiddleware,
              };
            }

            const matchResult = currentManifest ? matchRoute(currentManifest, targetPath) : null;
            if (!matchResult) {
              const rootNotFoundExts = ['tsx', 'ts', 'jsx', 'js'];
              const rootNotFoundRel = rootNotFoundExts
                .map((ext) => `app/not-found.${ext}`)
                .find((rel) => existsSync(resolve(projectRoot, rel)));
              if (!rootNotFoundRel) {
                return {
                  routes: [],
                  match: () => null,
                  middleware: loadedMiddleware,
                };
              }
              const rootNotFoundMod = server.ssrLoadModule
                ? await server.ssrLoadModule(resolve(projectRoot, rootNotFoundRel))
                : {};
              const rootLayoutRel = rootNotFoundExts
                .map((ext) => `app/layout.${ext}`)
                .find((rel) => existsSync(resolve(projectRoot, rel)));
              const rootLayoutComponents: Array<React.ComponentType<unknown>> = [];
              let rootLayoutHeadDef: AnyHeadDefinition | undefined;
              if (rootLayoutRel && server.ssrLoadModule) {
                const lMod = await server.ssrLoadModule(resolve(projectRoot, rootLayoutRel));
                if (lMod?.default) {
                  rootLayoutComponents.push(lMod.default as React.ComponentType<unknown>);
                }
                rootLayoutHeadDef = lMod?.head as AnyHeadDefinition | undefined;
              }
              return {
                routes: [],
                match: () => null,
                middleware: loadedMiddleware,
                rootLayout: rootLayoutComponents[0],
                rootLayoutHead: rootLayoutHeadDef,
                notFound: rootNotFoundMod.default as React.ComponentType<unknown>,
                notFoundHead: rootNotFoundMod.head as AnyHeadDefinition | undefined,
              } as unknown as RuntimeRouteManifest;
            }

            const matchedEntry = matchResult.route;
            const pageMod = server.ssrLoadModule
              ? await server.ssrLoadModule(resolve(projectRoot, matchedEntry.pageFile))
              : {};

            const layoutComponents: Array<React.ComponentType<unknown>> = [];
            const layoutModules: Array<Record<string, unknown>> = [];
            if (server.ssrLoadModule && matchedEntry.layoutFiles.length > 0) {
              for (const layoutFile of matchedEntry.layoutFiles) {
                if (layoutFile) {
                  const mod = await server.ssrLoadModule(resolve(projectRoot, layoutFile));
                  if (mod) {
                    layoutModules.push(mod);
                  }
                  if (mod?.default) {
                    layoutComponents.push(mod.default as React.ComponentType<unknown>);
                  }
                }
              }
            }

            let loadingMod: Record<string, unknown> | null = null;
            if (server.ssrLoadModule && matchedEntry.loadingFile) {
              loadingMod = await server.ssrLoadModule(
                resolve(projectRoot, matchedEntry.loadingFile),
              );
            }

            let notFoundMod: Record<string, unknown> | null = null;
            if (server.ssrLoadModule && matchedEntry.notFoundFile) {
              notFoundMod = await server.ssrLoadModule(
                resolve(projectRoot, matchedEntry.notFoundFile),
              );
            }

            let errorMod: Record<string, unknown> | null = null;
            if (server.ssrLoadModule && matchedEntry.errorFile) {
              errorMod = await server.ssrLoadModule(resolve(projectRoot, matchedEntry.errorFile));
            }

            const routeLoaders: AnyServerLoader[] = [];
            const allLoaders = effectiveGetAllLoaders();
            for (const hoisted of matchedEntry.hoistedLoaders) {
              let foundLoader: AnyServerLoader | undefined;
              if (hoisted.loaderId && allLoaders.has(hoisted.loaderId)) {
                foundLoader = allLoaders.get(hoisted.loaderId);
              } else if (pageMod[hoisted.loaderName]) {
                foundLoader = pageMod[hoisted.loaderName] as AnyServerLoader;
              }
              if (foundLoader) {
                const targetLoader = foundLoader;
                const wrappedLoader = Object.defineProperties(
                  (args?: unknown) => targetLoader(args),
                  Object.getOwnPropertyDescriptors(targetLoader),
                ) as AnyServerLoader;
                Object.assign(wrappedLoader, {
                  argsSource: hoisted.argsSource,
                  literalArgs: hoisted.literalArgs,
                  paramKeyMap: hoisted.paramKeyMap,
                  searchParamKeyMap: hoisted.searchParamKeyMap,
                });
                routeLoaders.push(wrappedLoader);
              }
            }

            let headDef = pageMod.head as AnyHeadDefinition | undefined;
            if (!headDef) {
              for (let i = layoutModules.length - 1; i >= 0; i--) {
                const lHead = layoutModules[i]?.head as AnyHeadDefinition | undefined;
                if (lHead) {
                  headDef = lHead;
                  break;
                }
              }
            }

            const devPreloadLoaders =
              typeof pageMod.preload === 'function'
                ? (pageMod.preload as RoutePreloadFunction)
                : undefined;

            const devHeads: AnyHeadDefinition[] = [
              ...layoutModules.map((m) => m?.head as AnyHeadDefinition | undefined),
              pageMod.head as AnyHeadDefinition | undefined,
            ].filter((h): h is AnyHeadDefinition => Boolean(h));

            const routeEntry = {
              id: matchedEntry.id,
              pattern: matchedEntry.pattern,
              component: pageMod.default as React.ComponentType<unknown>,
              layout: layoutComponents[0],
              layouts: layoutComponents,
              loading: loadingMod?.default as React.ComponentType<unknown> | undefined,
              notFound: notFoundMod?.default as React.ComponentType<unknown> | undefined,
              notFoundHead: notFoundMod?.head as AnyHeadDefinition | undefined,
              layoutHeads: layoutModules
                .map((m) => m?.head as AnyHeadDefinition | undefined)
                .filter((h): h is AnyHeadDefinition => Boolean(h)),
              error: errorMod?.default as React.ComponentType<unknown> | undefined,
              loaders: routeLoaders,
              preloadLoaders: devPreloadLoaders,
              chunks: matchedEntry.chunks,
              layoutChunks: matchedEntry.layoutChunks,
              head: headDef,
              heads: devHeads,
            };

            return {
              routes: [routeEntry],
              middleware: loadedMiddleware,
              match: (p: string) => {
                const m = currentManifest ? matchRoute(currentManifest, p) : null;
                if (m && m.route.id === matchedEntry.id) {
                  return {
                    ...routeEntry,
                    params: m.params,
                  };
                }
                return null;
              },
            } as unknown as RuntimeRouteManifest;
          },
          handlers: {
            handleRpcRequest: effectiveHandleRpc,
            handleApiRoute: effectiveHandleApiRoute,
            handleImageRequest: effectiveHandleImageRequest,
            handleSsr: async (reqForSsr: Request, ssrOpts: SsrHandlerOptions) => {
              const matchedPage = ssrOpts.manifest.match(new URL(reqForSsr.url).pathname);
              if (!matchedPage) {
                if (!ssrOpts.manifest.notFound) {
                  fellThroughToViteNext = true;
                  fallbackSentinel = new Response(null, { status: 404 });
                  return fallbackSentinel;
                }
                const nfResponse = await effectiveHandleSsr(reqForSsr, {
                  ...ssrOpts,
                  shellCache: 'off',
                });
                const nfHeaders = new Headers(nfResponse.headers);
                nfHeaders.set('Cache-Control', 'no-cache, no-store');
                nfHeaders.delete('ETag');
                nfHeaders.delete('Cache-Tag');
                return new Response(nfResponse.body, {
                  status: 404,
                  statusText: 'Not Found',
                  headers: nfHeaders,
                });
              }
              return await effectiveHandleSsr(reqForSsr, ssrOpts);
            },
          },
        });

        try {
          const webReq = nodeRequestToWebRequest(req, Boolean(resolvedServer?.trustProxy));
          const finalResponse = await devHandler(webReq);

          if (!finalResponse || (fellThroughToViteNext && finalResponse === fallbackSentinel)) {
            return next();
          }

          const finalContentType = finalResponse.headers.get('content-type') ?? '';
          if (
            req.method !== 'HEAD' &&
            finalResponse.status !== 304 &&
            finalContentType.includes('text/html')
          ) {
            const nonce = extractCspNonce(finalResponse.headers.get('content-security-policy'));
            const devHeadScripts = await extractDevHeadScripts(
              server.transformIndexHtml ? (u, h) => server.transformIndexHtml(u, h) : undefined,
              normalizeUrlPath(req.url),
              nonce,
            );
            await sendStreamingDevHtmlResponse(res, finalResponse, devHeadScripts);
            return;
          }

          await sendWebResponse(res, finalResponse, req.method ?? 'GET');
          return;
        } catch (err) {
          if (server.ssrFixStacktrace && err instanceof Error) {
            server.ssrFixStacktrace(err);
          }
          return next(err);
        }
      });
    },
    resolveId(source, importer, resolveOptions) {
      if (source === 'virtual:reknew/manifest') {
        return '\0virtual:reknew/manifest';
      }
      if (source === 'virtual:reknew/client-entry') {
        return '\0virtual:reknew/client-entry';
      }
      if (source === 'virtual:reknew/routes') {
        return '\0virtual:reknew/routes';
      }
      if (source === 'virtual:reknew/server-manifest') {
        if (!resolveOptions?.ssr) {
          throw new Error(
            `[reknew] "virtual:reknew/server-manifest" is a server-only virtual module and cannot be imported in client code (imported by ${importer ?? 'unknown'}).`,
          );
        }
        return '\0virtual:reknew/server-manifest';
      }
      if (
        source === 'virtual:reknew/server-entry' ||
        source.endsWith('/virtual:reknew/server-entry')
      ) {
        if (!resolveOptions?.ssr) {
          throw new Error(
            `[reknew] "virtual:reknew/server-entry" is a server-only virtual module and cannot be imported in client code (imported by ${importer ?? 'unknown'}).`,
          );
        }
        return '\0virtual:reknew/server-entry';
      }
      const isSsr = resolveOptions?.ssr ?? false;
      if (!isSsr && importer) {
        assertClientBoundary(source, importer, {
          ssr: isSsr,
          serverOnlyPackages,
          projectRoot,
          aliases: resolvedAliases,
        });
      }
      return null;
    },
    load(id, loadOptions) {
      const isSsrLoad = Boolean(typeof loadOptions === 'boolean' ? loadOptions : loadOptions?.ssr);
      if (!isSsrLoad && !id.startsWith('\0') && !id.includes('node_modules')) {
        assertClientBoundary(id, id, {
          ssr: false,
          serverOnlyPackages,
          projectRoot,
          aliases: resolvedAliases,
        });
      }
      if (id === '\0virtual:reknew/manifest') {
        if (!currentManifest) {
          syncManifestAndTypes();
        }
        return `export default ${JSON.stringify(currentManifest ?? { version: 1, routes: [] })};`;
      }
      if (id === '\0virtual:reknew/client-entry') {
        const hasBreakpoints = Boolean(resolvedImages?.breakpoints);
        const imageImport = hasBreakpoints ? ', configureImages' : '';
        const imageSetup = hasBreakpoints
          ? `configureImages({ breakpoints: ${JSON.stringify(resolvedImages?.breakpoints)} });\n\n`
          : '';
        return `import React from 'react';
import { RouterRoot, hydrateClient, isInitialNotFound${imageImport} } from 'reknew';
import manifest from 'virtual:reknew/routes';

${imageSetup}async function bootstrap() {
  const initialNotFound = isInitialNotFound();
  const matched = manifest.match(window.location.pathname);
  if (matched && !initialNotFound && typeof matched.preload === 'function') {
    try {
      await matched.preload();
    } catch {}
  } else if (matched && initialNotFound) {
    const nfLayouts =
      matched.layouts && matched.layouts.length > 0
        ? matched.layouts
        : matched.layout
          ? [matched.layout]
          : [];
    try {
      await Promise.all(
        [
          ...nfLayouts.map((l) => l?.preload?.()),
          (matched.notFound ?? manifest.notFound)?.preload?.(),
        ].filter(Boolean),
      );
    } catch {}
  } else if (!matched) {
    try {
      await Promise.all(
        [manifest.rootLayout?.preload?.(), manifest.notFound?.preload?.()].filter(Boolean),
      );
    } catch {}
  }

  hydrateClient({
    manifest,
    pathname: window.location.pathname,
    element: React.createElement(RouterRoot, {
      manifest,
      initialPath: window.location.pathname + window.location.search,
      initialNotFound,
      notFoundComponent: manifest.notFound,
      errorComponent: manifest.error,
    }),
  });
}

bootstrap();
`;
      }
      if (id === '\0virtual:reknew/server-manifest') {
        if (!currentManifest) {
          syncManifestAndTypes();
        }
        const routes = currentManifest?.routes ?? [];
        const apiRoutes = currentManifest?.apiRoutes ?? [];

        const uniqueFiles = new Set<string>();
        if (currentManifest?.middlewareFile) uniqueFiles.add(currentManifest.middlewareFile);
        if (currentManifest?.rootLayoutFile) uniqueFiles.add(currentManifest.rootLayoutFile);
        if (currentManifest?.rootNotFoundFile) uniqueFiles.add(currentManifest.rootNotFoundFile);
        if (currentManifest?.rootErrorFile) uniqueFiles.add(currentManifest.rootErrorFile);
        for (const route of routes) {
          if (route.pageFile) uniqueFiles.add(route.pageFile);
          for (const lf of route.layoutFiles) {
            if (lf) uniqueFiles.add(lf);
          }
          if (route.loadingFile) uniqueFiles.add(route.loadingFile);
          if (route.errorFile) uniqueFiles.add(route.errorFile);
          if (route.notFoundFile) uniqueFiles.add(route.notFoundFile);
        }
        for (const apiRoute of apiRoutes) {
          if (apiRoute.routeFile) uniqueFiles.add(apiRoute.routeFile);
        }

        const fileVarMap = new Map<string, string>();
        const staticImports: string[] = [];
        let modIdx = 0;
        for (const file of uniqueFiles) {
          const varName = `_smod_${modIdx++}`;
          fileVarMap.set(file, varName);
          const importPath = file.startsWith('/') ? file : `/${file}`;
          staticImports.push(`import * as ${varName} from ${JSON.stringify(importPath)};`);
        }

        const routeEntries: string[] = [];
        for (const route of routes) {
          const pageMod = route.pageFile
            ? (fileVarMap.get(route.pageFile) ?? 'undefined')
            : 'undefined';
          const layoutMods = route.layoutFiles
            .map((lf) => fileVarMap.get(lf))
            .filter((v): v is string => Boolean(v));
          const layoutMod = layoutMods[0] ?? 'undefined';
          const loadingMod = route.loadingFile
            ? (fileVarMap.get(route.loadingFile) ?? 'undefined')
            : 'undefined';
          const errorMod = route.errorFile
            ? (fileVarMap.get(route.errorFile) ?? 'undefined')
            : 'undefined';
          const notFoundMod = route.notFoundFile
            ? (fileVarMap.get(route.notFoundFile) ?? 'undefined')
            : 'undefined';

          const loaderRefs = (route.hoistedLoaders ?? []).map(
            (l) =>
              `resolveServerLoader(${JSON.stringify(l.loaderId ?? null)}, ${pageMod}, ${JSON.stringify(l.loaderName)}, ${JSON.stringify(
                {
                  argsSource: l.argsSource,
                  literalArgs: l.literalArgs,
                  paramKeyMap: l.paramKeyMap,
                  searchParamKeyMap: l.searchParamKeyMap,
                },
              )})`,
          );

          routeEntries.push(`  {
    id: ${JSON.stringify(route.id)},
    pattern: ${JSON.stringify(route.pattern)},
    regex: new RegExp(${JSON.stringify(route.pattern)}),
    paramNames: ${JSON.stringify(route.paramNames)},
    component: ${pageMod}?.default,
    layout: ${layoutMod}?.default,
    layouts: [${layoutMods.map((m) => `${m}?.default`).join(', ')}].filter(Boolean),
    loading: ${loadingMod}?.default,
    error: ${errorMod}?.default,
    notFound: ${notFoundMod}?.default,
    notFoundHead: ${notFoundMod}?.head,
    layoutHeads: [${layoutMods.map((m) => `${m}?.head`).join(', ')}].filter(Boolean),
    head: resolveHead(${pageMod}, [${layoutMods.join(', ')}]),
    heads: resolveHeads(${pageMod}, [${layoutMods.join(', ')}]),
    loaders: [${loaderRefs.join(', ')}].filter(Boolean),
    preloadLoaders: resolvePreload(${pageMod}),
    chunks: ${JSON.stringify(route.chunks ?? [])},
    layoutChunks: ${JSON.stringify(route.layoutChunks ?? [])},
  }`);
        }

        const apiRouteEntries: string[] = [];
        for (const apiRoute of apiRoutes) {
          const modVar = fileVarMap.get(apiRoute.routeFile) ?? 'undefined';
          apiRouteEntries.push(`  {
    id: ${JSON.stringify(apiRoute.id)},
    pattern: ${JSON.stringify(apiRoute.pattern)},
    regex: new RegExp(${JSON.stringify(apiRoute.pattern)}),
    paramNames: ${JSON.stringify(apiRoute.paramNames)},
    handlers: {
      GET: ${modVar}?.GET,
      HEAD: ${modVar}?.HEAD,
      POST: ${modVar}?.POST,
      PUT: ${modVar}?.PUT,
      PATCH: ${modVar}?.PATCH,
      DELETE: ${modVar}?.DELETE,
      OPTIONS: ${modVar}?.OPTIONS,
    },
  }`);
        }

        const hasBreakpoints = Boolean(resolvedImages?.breakpoints);
        const imageImportLine = hasBreakpoints ? "import { configureImages } from 'reknew';\n" : '';
        const imageSetupLine = hasBreakpoints
          ? `configureImages({ breakpoints: ${JSON.stringify(resolvedImages?.breakpoints)} });\n\n`
          : '';

        return `${imageImportLine}import { getAllServerLoaders, getAllServerActions } from 'reknew/server';
${staticImports.join('\n')}

${imageSetupLine}const allRegisteredLoaders = getAllServerLoaders();

function resolveServerLoader(loaderId, mod, loaderName, meta) {
  const target = (loaderId && allRegisteredLoaders.get(loaderId)) || (mod && mod[loaderName]);
  if (!target) return null;
  const wrapped = Object.defineProperties(
    (args) => target(args),
    Object.getOwnPropertyDescriptors(target),
  );
  Object.assign(wrapped, meta);
  return wrapped;
}

function resolveHead(pageMod, layoutMods) {
  if (pageMod?.head) return pageMod.head;
  for (let i = layoutMods.length - 1; i >= 0; i--) {
    if (layoutMods[i]?.head) return layoutMods[i].head;
  }
  return null;
}

function resolveHeads(pageMod, layoutMods) {
  return [...layoutMods.map((m) => m?.head), pageMod?.head].filter(Boolean);
}

function resolvePreload(pageMod) {
  return typeof pageMod?.preload === 'function' ? pageMod.preload : undefined;
}

const routes = [
${routeEntries.join(',\n')}
];

const apiRoutes = [
${apiRouteEntries.join(',\n')}
];

function tryDecodeParam(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function match(pathname) {
  const normalized = pathname.startsWith('/') ? pathname : '/' + pathname;
  for (const r of routes) {
    const m = r.regex.exec(normalized);
    if (m) {
      const params = {};
      for (let i = 0; i < r.paramNames.length; i++) {
        const key = r.paramNames[i];
        if (key && m[i + 1] !== undefined) {
          params[key] = tryDecodeParam(m[i + 1]);
        }
      }
      return {
        id: r.id,
        pattern: r.pattern,
        params,
        component: r.component,
        layout: r.layout,
        layouts: r.layouts,
        loading: r.loading,
        error: r.error,
        notFound: r.notFound,
        notFoundHead: r.notFoundHead,
        layoutHeads: r.layoutHeads,
        loaders: r.loaders,
        preloadLoaders: r.preloadLoaders,
        chunks: r.chunks,
        layoutChunks: r.layoutChunks,
        head: r.head,
        heads: r.heads,
      };
    }
  }
  return null;
}

function matchApi(pathname) {
  const normalized = pathname.startsWith('/') ? pathname : '/' + pathname;
  for (const r of apiRoutes) {
    const m = r.regex.exec(normalized);
    if (m) {
      const params = {};
      for (let i = 0; i < r.paramNames.length; i++) {
        const key = r.paramNames[i];
        if (key && m[i + 1] !== undefined) {
          params[key] = tryDecodeParam(m[i + 1]);
        }
      }
      return {
        id: r.id,
        pattern: r.pattern,
        params,
        handlers: r.handlers,
      };
    }
  }
  return null;
}

export const manifest = {
  routes,
  match,
  apiRoutes,
  matchApi,
  middleware: ${
    currentManifest?.middlewareFile
      ? `${fileVarMap.get(currentManifest.middlewareFile) ?? 'undefined'}?.default ? { handler: ${fileVarMap.get(currentManifest.middlewareFile) ?? 'undefined'}.default, config: ${fileVarMap.get(currentManifest.middlewareFile) ?? 'undefined'}.config } : undefined`
      : 'undefined'
  },
  rootLayout: ${currentManifest?.rootLayoutFile ? `${fileVarMap.get(currentManifest.rootLayoutFile) ?? 'undefined'}?.default` : 'undefined'},
  rootLayoutHead: ${currentManifest?.rootLayoutFile ? `${fileVarMap.get(currentManifest.rootLayoutFile) ?? 'undefined'}?.head` : 'undefined'},
  notFound: ${currentManifest?.rootNotFoundFile ? `${fileVarMap.get(currentManifest.rootNotFoundFile) ?? 'undefined'}?.default` : 'undefined'},
  notFoundHead: ${currentManifest?.rootNotFoundFile ? `${fileVarMap.get(currentManifest.rootNotFoundFile) ?? 'undefined'}?.head` : 'undefined'},
  error: ${currentManifest?.rootErrorFile ? `${fileVarMap.get(currentManifest.rootErrorFile) ?? 'undefined'}?.default` : 'undefined'},
};

export function getLoaders() {
  return Object.fromEntries(getAllServerLoaders());
}

export function getActions() {
  return Object.fromEntries(getAllServerActions());
}

export default {
  manifest,
  getLoaders,
  getActions,
};
`;
      }
      if (id === '\0virtual:reknew/server-entry') {
        const configFilePath = findReknewConfigFile(projectRoot);
        if (configFilePath) {
          const normalizedPath = configFilePath.replace(/\\/g, '/');
          return `import { manifest, getLoaders, getActions } from 'virtual:reknew/server-manifest';
import * as rawConfigMod from ${JSON.stringify(normalizedPath)};
const candidateConfig = rawConfigMod && 'default' in rawConfigMod && rawConfigMod.default !== undefined ? rawConfigMod.default : rawConfigMod;
export const config = typeof candidateConfig === 'function' ? await candidateConfig({ command: 'serve', mode: 'production' }) : (candidateConfig ?? {});
export { manifest, getLoaders, getActions };
export default { manifest, getLoaders, getActions, config };
`;
        }
        return `import { manifest, getLoaders, getActions } from 'virtual:reknew/server-manifest';
export const config = {};
export { manifest, getLoaders, getActions };
export default { manifest, getLoaders, getActions, config };
`;
      }
      if (id === '\0virtual:reknew/routes') {
        if (!currentManifest) {
          syncManifestAndTypes();
        }
        const routes = currentManifest?.routes ?? [];

        const uniqueFiles = new Set<string>();
        if (currentManifest?.rootLayoutFile) uniqueFiles.add(currentManifest.rootLayoutFile);
        if (currentManifest?.rootNotFoundFile) uniqueFiles.add(currentManifest.rootNotFoundFile);
        if (currentManifest?.rootErrorFile) uniqueFiles.add(currentManifest.rootErrorFile);
        for (const route of routes) {
          if (route.pageFile) uniqueFiles.add(route.pageFile);
          for (const lf of route.layoutFiles) {
            if (lf) uniqueFiles.add(lf);
          }
          if (route.loadingFile) uniqueFiles.add(route.loadingFile);
          if (route.errorFile) uniqueFiles.add(route.errorFile);
          if (route.notFoundFile) uniqueFiles.add(route.notFoundFile);
        }

        const fileVarMap = new Map<string, string>();
        const componentDeclarations: string[] = [];
        let compIdx = 0;
        for (const file of uniqueFiles) {
          const varName = `_comp_${compIdx++}`;
          fileVarMap.set(file, varName);
          const importPath = file.startsWith('/') ? file : `/${file}`;
          componentDeclarations.push(
            `const ${varName} = createPreloadableLazy(() => import(${JSON.stringify(importPath)}));`,
          );
        }

        const routeEntries: string[] = [];

        for (const route of routes) {
          const pageRef = route.pageFile
            ? (fileVarMap.get(route.pageFile) ?? 'undefined')
            : 'undefined';
          const layoutRefs = route.layoutFiles
            .map((lf) => fileVarMap.get(lf))
            .filter((v): v is string => Boolean(v));
          const layoutRef = layoutRefs[0] ?? 'undefined';
          const loadingRef = route.loadingFile
            ? (fileVarMap.get(route.loadingFile) ?? 'undefined')
            : 'undefined';
          const errorRef = route.errorFile
            ? (fileVarMap.get(route.errorFile) ?? 'undefined')
            : 'undefined';
          const notFoundRef = route.notFoundFile
            ? (fileVarMap.get(route.notFoundFile) ?? 'undefined')
            : 'undefined';

          const chunkComponents = [
            pageRef !== 'undefined' ? pageRef : null,
            ...layoutRefs,
            loadingRef !== 'undefined' ? loadingRef : null,
          ].filter(Boolean);

          const clientLoaders = (route.hoistedLoaders ?? []).map((l) => ({
            id: l.loaderId ?? l.loaderName,
            options: {
              scope: l.scope ?? 'private',
              staleTime: l.staleTime ?? 0,
              gcTime: l.gcTime ?? 300000,
              revalidateOnFocus: l.revalidateOnFocus ?? true,
            },
            argsSource: l.argsSource,
            literalArgs: l.literalArgs,
            paramKeyMap: l.paramKeyMap,
            searchParamKeyMap: l.searchParamKeyMap,
          }));

          routeEntries.push(`  {
    id: ${JSON.stringify(route.id)},
    pattern: ${JSON.stringify(route.pattern)},
    regex: new RegExp(${JSON.stringify(route.pattern)}),
    paramNames: ${JSON.stringify(route.paramNames)},
    component: ${pageRef},
    layout: ${layoutRef},
    layouts: [${layoutRefs.join(', ')}],
    loading: ${loadingRef},
    error: ${errorRef},
    notFound: ${notFoundRef},
    loaders: ${JSON.stringify(clientLoaders)},
    chunks: ${JSON.stringify(route.chunks ?? [])},
    layoutChunks: ${JSON.stringify(route.layoutChunks ?? [])},
    get head() {
      const pageHead = ${pageRef}?.getModule?.()?.head;
      if (pageHead) return pageHead;
      const layoutList = [${layoutRefs.join(', ')}];
      for (let i = layoutList.length - 1; i >= 0; i--) {
        const lh = layoutList[i]?.getModule?.()?.head;
        if (lh) return lh;
      }
      return null;
    },
    get heads() {
      const list = [];
      const layoutList = [${layoutRefs.join(', ')}];
      for (let i = 0; i < layoutList.length; i++) {
        const lh = layoutList[i]?.getModule?.()?.head;
        if (lh) list.push(lh);
      }
      const pageHead = ${pageRef}?.getModule?.()?.head;
      if (pageHead) list.push(pageHead);
      return list;
    },
    get preloadLoaders() {
      const fn = ${pageRef}?.getModule?.()?.preload;
      return typeof fn === 'function' ? fn : undefined;
    },
    preloadChunk: () => Promise.all([${chunkComponents.map((c) => `${c}?.preload?.()`).join(', ')}].filter(Boolean)),
    preload: function() { return this.preloadChunk(); },
  }`);
        }

        return `import { lazy } from 'react';

function createPreloadableLazy(importer) {
  let resolvedMod = null;
  let inFlightPromise = null;

  function load() {
    if (resolvedMod) return Promise.resolve(resolvedMod);
    if (!inFlightPromise) {
      inFlightPromise = importer()
        .then((mod) => {
          resolvedMod = mod;
          return mod;
        })
        .catch((err) => {
          inFlightPromise = null;
          throw err;
        });
    }
    return inFlightPromise;
  }

  const LazyComp = lazy(() => {
    if (resolvedMod) {
      return {
        status: 'fulfilled',
        value: resolvedMod,
        then(fn) {
          fn(resolvedMod);
          return this;
        },
      };
    }
    return load();
  });

  LazyComp.preload = load;
  LazyComp.load = load;
  LazyComp.getModule = () => resolvedMod;
  return LazyComp;
}

${componentDeclarations.join('\n')}

const routes = [
${routeEntries.join(',\n')}
];

function tryDecodeParam(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function match(pathname) {
  const normalized = pathname.startsWith('/') ? pathname : '/' + pathname;
  for (const r of routes) {
    const m = r.regex.exec(normalized);
    if (m) {
      const params = {};
      for (let i = 0; i < r.paramNames.length; i++) {
        const key = r.paramNames[i];
        if (key && m[i + 1] !== undefined) {
          params[key] = tryDecodeParam(m[i + 1]);
        }
      }
      return {
        id: r.id,
        pattern: r.pattern,
        params,
        component: r.component,
        layout: r.layout,
        layouts: r.layouts,
        loading: r.loading,
        error: r.error,
        notFound: r.notFound,
        notFoundHead: r.notFoundHead,
        layoutHeads: r.layoutHeads,
        loaders: r.loaders,
        preloadLoaders: r.preloadLoaders,
        chunks: r.chunks,
        layoutChunks: r.layoutChunks,
        get head() {
          return r.head;
        },
        get heads() {
          return r.heads;
        },
        preloadChunk: r.preloadChunk,
        preload: r.preloadChunk,
      };
    }
  }
  return null;
}

export default {
  routes,
  match,
  rootLayout: ${currentManifest?.rootLayoutFile ? (fileVarMap.get(currentManifest.rootLayoutFile) ?? 'undefined') : 'undefined'},
  notFound: ${currentManifest?.rootNotFoundFile ? (fileVarMap.get(currentManifest.rootNotFoundFile) ?? 'undefined') : 'undefined'},
  error: ${currentManifest?.rootErrorFile ? (fileVarMap.get(currentManifest.rootErrorFile) ?? 'undefined') : 'undefined'},
};
`;
      }
      if (id.endsWith('?reknew-head')) {
        const cleanPath = id.slice(0, -'?reknew-head'.length);
        const fullPath = resolve(projectRoot, cleanPath);
        if (existsSync(fullPath)) {
          const rawCode = readFileSync(fullPath, 'utf8');
          return extractHeadModule(rawCode);
        }
      }
      return null;
    },
    transform(code, id, transformOptions) {
      const isSsr = Boolean(
        typeof transformOptions === 'boolean' ? transformOptions : transformOptions?.ssr,
      );

      if (id.includes('node_modules')) {
        return null;
      }

      const cleanId = stripQueryAndHash(id);
      if (!/\.[cm]?[jt]sx?$/i.test(cleanId)) {
        return null;
      }

      if (isSsr) {
        if (code.includes('serverLoader') || code.includes('serverAction')) {
          const result = transformServerCode(code, { id, ssr: true, projectRoot });
          if (result.code === code) {
            return null;
          }
          return {
            code: result.code,
            map: result.map,
          };
        }
        return null;
      }

      if (!SERVER_MODULE_REGEX.test(cleanId) && code.includes('.server')) {
        const ast = parseModuleAst(code, cleanId);
        if (Array.isArray(ast?.program?.body)) {
          for (const stmt of ast.program.body) {
            if (stmt.type === 'ExportAllDeclaration' && stmt.exportKind !== 'type') {
              const sourceValue = typeof stmt.source?.value === 'string' ? stmt.source.value : '';
              const cleanSource = stripQueryAndHash(sourceValue);
              if (
                SERVER_MODULE_REGEX.test(cleanSource) &&
                resolveServerModuleFilePath(cleanSource, cleanId, projectRoot, resolvedAliases)
              ) {
                throw new Error(
                  `[reknew] Client code in "${cleanId}" cannot re-export "*" from server module "${sourceValue}".`,
                );
              }
              continue;
            }
            if (
              stmt.type === 'ExportNamedDeclaration' &&
              stmt.exportKind !== 'type' &&
              stmt.source
            ) {
              const sourceValue = typeof stmt.source?.value === 'string' ? stmt.source.value : '';
              const cleanSource = stripQueryAndHash(sourceValue);
              if (!SERVER_MODULE_REGEX.test(cleanSource)) {
                continue;
              }
              const targetFile = resolveServerModuleFilePath(
                cleanSource,
                cleanId,
                projectRoot,
                resolvedAliases,
              );
              if (!targetFile) {
                continue;
              }
              const allowedExports = getAllowedServerExports(targetFile);
              for (const spec of stmt.specifiers ?? []) {
                if (spec.type === 'ExportNamespaceSpecifier') {
                  throw new Error(
                    `[reknew] Client code in "${cleanId}" cannot re-export "*" from server module "${sourceValue}".`,
                  );
                }
                if (spec.type === 'ExportSpecifier') {
                  if (spec.exportKind === 'type') {
                    continue;
                  }
                  const localNode = spec.local as { type?: string; name?: string; value?: unknown };
                  const localName =
                    localNode?.type === 'Identifier'
                      ? (localNode.name ?? '')
                      : typeof localNode?.value === 'string'
                        ? localNode.value
                        : '';
                  if (localName && !allowedExports.has(localName)) {
                    throw new Error(
                      `[reknew] Client code in "${cleanId}" cannot re-export non-RPC export "${localName}" from server module "${sourceValue}".`,
                    );
                  }
                }
              }
              continue;
            }
            if (stmt.type !== 'ImportDeclaration' || stmt.importKind === 'type') {
              continue;
            }
            const sourceValue = typeof stmt.source?.value === 'string' ? stmt.source.value : '';
            const cleanSource = stripQueryAndHash(sourceValue);
            if (!SERVER_MODULE_REGEX.test(cleanSource)) {
              continue;
            }
            const targetFile = resolveServerModuleFilePath(
              cleanSource,
              cleanId,
              projectRoot,
              resolvedAliases,
            );
            if (!targetFile) {
              continue;
            }
            const allowedExports = getAllowedServerExports(targetFile);
            for (const spec of stmt.specifiers ?? []) {
              if (spec.type === 'ImportSpecifier') {
                if (spec.importKind === 'type') {
                  continue;
                }
                const importedName =
                  spec.imported?.type === 'Identifier'
                    ? spec.imported.name
                    : typeof spec.imported?.value === 'string'
                      ? spec.imported.value
                      : '';
                if (importedName && !allowedExports.has(importedName)) {
                  throw new Error(
                    `[reknew] Client code in "${cleanId}" cannot import non-RPC export "${importedName}" from server module "${sourceValue}".`,
                  );
                }
              } else if (spec.type === 'ImportDefaultSpecifier') {
                if (!allowedExports.has('default')) {
                  throw new Error(
                    `[reknew] Client code in "${cleanId}" cannot import non-RPC export "default" from server module "${sourceValue}".`,
                  );
                }
              } else if (spec.type === 'ImportNamespaceSpecifier') {
                throw new Error(
                  `[reknew] Client code in "${cleanId}" cannot import non-RPC export "*" from server module "${sourceValue}".`,
                );
              }
            }
          }
        }
      }

      if (
        SERVER_MODULE_REGEX.test(cleanId) ||
        code.includes('serverLoader') ||
        code.includes('serverAction')
      ) {
        const result = transformServerCode(code, { id, ssr: false, projectRoot });
        if (result.code === code) {
          return null;
        }
        return {
          code: result.code,
          map: result.map,
        };
      }

      return null;
    },
  };
}
