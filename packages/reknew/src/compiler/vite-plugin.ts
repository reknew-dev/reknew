import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isBuiltin } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfigFromFile, type Plugin } from 'vite';
import {
  type AnyServerLoader,
  createDebugLogger,
  createServerMemoryCache,
  type DebugLoggerOptions,
  getAllServerActions,
  getAllServerLoaders,
  handleRpcRequest,
  handleSsr,
} from '../server';
import type {
  AnyHeadDefinition,
  ReknewDebugOptions,
  RouteManifest as RuntimeRouteManifest,
  ServerCacheStoreAdapter,
} from '../types';
import { transformServerCode } from './ast-transform';
import {
  extractHeadModule,
  generateRouteManifest,
  generateRoutesDeclaration,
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
  };
}

export interface ClientBoundaryCheckOptions {
  ssr?: boolean;
  serverOnlyPackages?: string[];
  projectRoot?: string;
}

const SERVER_MODULE_REGEX = /\.server(?:\.(?:ts|tsx|js|jsx|mjs|cjs))?(?:\?.*)?$/;
const SUPPORTED_SOURCE_EXTS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];
const REKNEW_CONFIG_FILES = [
  'reknew.config.ts',
  'reknew.config.mts',
  'reknew.config.mjs',
  'reknew.config.js',
];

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

function parseCookieHeader(cookieHeader: string | null): Record<string, string> {
  const cookies: Record<string, string> = Object.create(null);
  if (!cookieHeader) {
    return cookies;
  }
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = part.slice(0, eqIndex).trim();
    const rawValue = part.slice(eqIndex + 1).trim();
    if (!name || Object.hasOwn(cookies, name)) {
      continue;
    }
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }
  return cookies;
}

async function nodeRequestToWebRequest(req: IncomingMessage): Promise<Request> {
  const protocol = (req.socket as { encrypted?: boolean })?.encrypted ? 'https' : 'http';
  const host = req.headers.host || 'localhost';
  const url = new URL(req.url || '/', `${protocol}://${host}`);

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) {
        headers.append(key, v);
      }
    } else {
      headers.set(key, value);
    }
  }

  const method = req.method || 'GET';
  let body: Uint8Array | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks: Uint8Array[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    body = Buffer.concat(chunks);
  }

  return new Request(url.href, {
    method,
    headers,
    body: body ? (body as BodyInit) : undefined,
  });
}

function copyWebResponseHeaders(res: ServerResponse, headers: Headers): void {
  const setCookies = headers.getSetCookie?.() ?? [];
  if (setCookies.length > 0) {
    res.setHeader('set-cookie', setCookies);
  }
  headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie' && setCookies.length > 0) {
      return;
    }
    res.setHeader(key, value);
  });
}

async function sendWebResponse(res: ServerResponse, webResponse: Response): Promise<void> {
  res.statusCode = webResponse.status;
  res.statusMessage = webResponse.statusText;
  copyWebResponseHeaders(res, webResponse.headers);
  if (!webResponse.body) {
    res.end();
    return;
  }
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
}

function isTransformableRpcModule(
  id: string,
  importer: string | undefined,
  projectRoot?: string,
): boolean {
  const cleanId = id.split('?')[0] ?? id;
  let basePath =
    cleanId.startsWith('.') && importer ? resolve(dirname(importer), cleanId) : cleanId;

  if (cleanId.startsWith('/') && projectRoot && !existsSync(cleanId)) {
    basePath = resolve(projectRoot, cleanId.slice(1));
  }

  for (const ext of SUPPORTED_SOURCE_EXTS) {
    const candidate = `${basePath}${ext}`;
    if (existsSync(candidate)) {
      try {
        const content = readFileSync(candidate, 'utf8');
        return content.includes('serverLoader') || content.includes('serverAction');
      } catch {
        return false;
      }
    }
  }

  return false;
}

/**
 * Checks whether a module identifier is a Node.js built-in module.
 */
export function isNodeBuiltin(moduleName: string): boolean {
  if (moduleName.startsWith('node:')) {
    return isBuiltin(moduleName);
  }
  return isBuiltin(moduleName);
}

/**
 * Checks whether a module identifier corresponds to a server-only module or package.
 */
export function isServerOnlyModule(id: string, serverOnlyPackages: string[] = []): boolean {
  if (isNodeBuiltin(id)) {
    return true;
  }

  if (SERVER_MODULE_REGEX.test(id)) {
    return true;
  }

  for (const pkg of serverOnlyPackages) {
    if (id === pkg || id.startsWith(`${pkg}/`)) {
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

  const serverOnlyPackages = options.serverOnlyPackages ?? [];

  if (isNodeBuiltin(id)) {
    throw new Error(
      `[reknew] Node.js built-in module "${id}" cannot be imported in client code (imported by ${importer ?? 'unknown'}).`,
    );
  }

  for (const pkg of serverOnlyPackages) {
    if (id === pkg || id.startsWith(`${pkg}/`)) {
      throw new Error(
        `[reknew] Server-only package "${id}" cannot be imported in client code (imported by ${importer ?? 'unknown'}).`,
      );
    }
  }

  if (SERVER_MODULE_REGEX.test(id)) {
    if (isTransformableRpcModule(id, importer, options.projectRoot)) {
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
  let resolvedDebug = options.debug;

  let projectRoot = process.cwd();
  let appDir = resolve(projectRoot, 'app');
  let dotReknewDir = resolve(projectRoot, '.reknew');
  let currentManifest: RouteManifest | null = null;

  function syncManifestAndTypes(): void {
    if (!existsSync(appDir)) {
      return;
    }
    currentManifest = generateRouteManifest(appDir, projectRoot);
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
    config(userConfig) {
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

      const fileConfig = await loadReknewConfigFile(
        projectRoot,
        resolvedConfig.command ?? 'serve',
        resolvedConfig.mode ?? 'development',
      );
      if (fileConfig) {
        const mergedPackages = new Set([
          ...(fileConfig.security?.serverOnlyPackages ?? []),
          ...(options.security?.serverOnlyPackages ?? []),
        ]);
        serverOnlyPackages = Array.from(mergedPackages);
        resolvedMode = options.mode ?? fileConfig.mode ?? 'stateful';
        resolvedCache = {
          maxMemoryBytes: options.cache?.maxMemoryBytes ?? fileConfig.cache?.maxMemoryBytes,
          storeAdapter: options.cache?.storeAdapter ?? fileConfig.cache?.storeAdapter,
          enableLocalCache: options.cache?.enableLocalCache ?? fileConfig.cache?.enableLocalCache,
        };
        resolvedSecrets = options.security?.secrets ?? fileConfig.security?.secrets;
        resolvedPreventCrossSite =
          options.security?.preventPublicLoaderCrossSite ??
          fileConfig.security?.preventPublicLoaderCrossSite;
        resolvedRequireReknewRequest =
          options.security?.requireReknewRequest ?? fileConfig.security?.requireReknewRequest;
        resolvedDebug = options.debug ?? fileConfig.debug;
      }
    },
    buildStart() {
      syncManifestAndTypes();
    },
    configureServer(server) {
      syncManifestAndTypes();
      const srcDir = resolve(projectRoot, 'src');
      const devMemoryCache =
        resolvedMode === 'serverless' && !resolvedCache.storeAdapter
          ? undefined
          : createServerMemoryCache({
              maxMemoryBytes: resolvedCache.maxMemoryBytes,
              storeAdapter: resolvedCache.storeAdapter,
              enableLocalCache: resolvedCache.enableLocalCache,
            });
      let rpcRoutesLoaded = false;

      function invalidateVirtualManifestModules(): void {
        for (const virtualId of ['\0virtual:reknew/routes', '\0virtual:reknew/manifest']) {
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
          syncManifestAndTypes();
          invalidateVirtualManifestModules();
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

        const isReknewRoute = req.url.startsWith('/_reknew/');
        const isHtml =
          (req.method === 'GET' || req.method === 'HEAD') &&
          (req.headers.accept?.includes('text/html') ||
            (!req.url.includes('.') && req.headers['sec-fetch-dest'] === 'document') ||
            (req.headers.accept?.includes('*/*') && !req.url.includes('.')));

        if (!isReknewRoute && !isHtml) {
          return next();
        }

        const serverRuntime = server.ssrLoadModule
          ? await server.ssrLoadModule('reknew/server')
          : null;
        const effectiveHandleRpc = serverRuntime?.handleRpcRequest ?? handleRpcRequest;
        const effectiveGetAllLoaders = serverRuntime?.getAllServerLoaders ?? getAllServerLoaders;
        const effectiveGetAllActions = serverRuntime?.getAllServerActions ?? getAllServerActions;
        const effectiveHandleSsr = serverRuntime?.handleSsr ?? handleSsr;

        if (req.url === '/_reknew/debug' && req.method === 'POST') {
          try {
            let body = '';
            for await (const chunk of req) {
              body += chunk;
            }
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

        if (isReknewRoute) {
          try {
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
            const webReq = await nodeRequestToWebRequest(req);
            const rpcRes = await effectiveHandleRpc(webReq, {
              loaders: Object.fromEntries(effectiveGetAllLoaders()),
              actions: Object.fromEntries(effectiveGetAllActions()),
              memoryCache: devMemoryCache,
              contextInit: {
                cookies: parseCookieHeader(webReq.headers.get('cookie')),
                headers: webReq.headers,
              },
              secrets: resolvedSecrets ?? ['reknew-dev-secret'],
              preventCrossSite: resolvedPreventCrossSite,
              requireReknewRequest: resolvedRequireReknewRequest,
              debug: resolvedDebug ?? true,
            });
            if (rpcRes) {
              await sendWebResponse(res, rpcRes);
              return;
            }
          } catch (err) {
            return next(err);
          }
        }

        if (!isHtml) {
          return next();
        }

        try {
          const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
          const pathname = url.pathname;

          if (!currentManifest) {
            syncManifestAndTypes();
          }

          const matchResult = currentManifest ? matchRoute(currentManifest, pathname) : null;
          if (!matchResult) {
            return next();
          }

          const matchedEntry = matchResult.route;
          const pageMod = server.ssrLoadModule
            ? await server.ssrLoadModule(resolve(projectRoot, matchedEntry.pageFile))
            : {};

          const layoutComponents: Array<React.ComponentType<unknown>> = [];
          if (server.ssrLoadModule && matchedEntry.layoutFiles.length > 0) {
            for (const layoutFile of matchedEntry.layoutFiles) {
              if (layoutFile) {
                const mod = await server.ssrLoadModule(resolve(projectRoot, layoutFile));
                if (mod?.default) {
                  layoutComponents.push(mod.default as React.ComponentType<unknown>);
                }
              }
            }
          }

          let loadingMod: Record<string, unknown> | null = null;
          if (server.ssrLoadModule && matchedEntry.loadingFile) {
            loadingMod = await server.ssrLoadModule(resolve(projectRoot, matchedEntry.loadingFile));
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
            } else {
              for (const [id, loader] of allLoaders) {
                if (id.includes(hoisted.loaderName)) {
                  foundLoader = loader;
                  break;
                }
              }
            }
            if (foundLoader) {
              const targetLoader = foundLoader;
              const wrappedLoader = Object.assign(
                (args?: unknown) => targetLoader(args),
                targetLoader,
                {
                  argsSource: hoisted.argsSource,
                  literalArgs: hoisted.literalArgs,
                  paramKeyMap: hoisted.paramKeyMap,
                  searchParamKeyMap: hoisted.searchParamKeyMap,
                },
              ) as AnyServerLoader;
              routeLoaders.push(wrappedLoader);
            }
          }

          const headDef = pageMod.head as AnyHeadDefinition | undefined;
          if (headDef?.loader) {
            const headLoaderId = headDef.loader.id;
            const alreadyIn = routeLoaders.some((l) => l.id === headLoaderId);
            if (!alreadyIn) {
              const found = allLoaders.get(headLoaderId);
              if (found) {
                routeLoaders.push(found);
              }
            }
          }

          const runtimeManifest = {
            routes: [
              {
                id: matchedEntry.id,
                pattern: matchedEntry.pattern,
                component: pageMod.default as React.ComponentType<unknown>,
                layout: layoutComponents[0],
                layouts: layoutComponents,
                loading: loadingMod?.default as React.ComponentType<unknown> | undefined,
                notFound: notFoundMod?.default as React.ComponentType<unknown> | undefined,
                error: errorMod?.default as React.ComponentType<unknown> | undefined,
                loaders: routeLoaders,
                chunks: matchedEntry.chunks,
                layoutChunks: matchedEntry.layoutChunks,
                head: headDef,
              },
            ],
            match: (p: string) => {
              const m = currentManifest ? matchRoute(currentManifest, p) : null;
              if (m && m.route.id === matchedEntry.id) {
                return {
                  id: matchedEntry.id,
                  pattern: matchedEntry.pattern,
                  params: m.params,
                  component: pageMod.default as React.ComponentType<unknown>,
                  layout: layoutComponents[0],
                  layouts: layoutComponents,
                  loading: loadingMod?.default as React.ComponentType<unknown> | undefined,
                  notFound: notFoundMod?.default as React.ComponentType<unknown> | undefined,
                  error: errorMod?.default as React.ComponentType<unknown> | undefined,
                  loaders: routeLoaders,
                  chunks: matchedEntry.chunks,
                  layoutChunks: matchedEntry.layoutChunks,
                  head: headDef,
                };
              }
              return null;
            },
          };

          const webReq = await nodeRequestToWebRequest(req);
          const ssrResponse = await effectiveHandleSsr(webReq, {
            manifest: runtimeManifest as unknown as RuntimeRouteManifest,
            bootstrapModules: ['/@id/virtual:reknew/client-entry'],
            serverMemoryCache: devMemoryCache,
            userScopeSecret: resolvedSecrets?.[0] ?? 'reknew-dev-secret',
            getCookies: (r: Request) => parseCookieHeader(r.headers.get('cookie')),
            debug: resolvedDebug ?? true,
          });

          res.statusCode = ssrResponse.status;
          copyWebResponseHeaders(res, ssrResponse.headers);

          if (ssrResponse.status === 304) {
            res.end();
            return;
          }

          const htmlText = await ssrResponse.text();
          const transformedHtml = server.transformIndexHtml
            ? await server.transformIndexHtml(req.url, htmlText)
            : htmlText;

          res.end(transformedHtml);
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
      const isSsr = resolveOptions?.ssr ?? false;
      if (!isSsr && importer) {
        assertClientBoundary(source, importer, {
          ssr: isSsr,
          serverOnlyPackages,
          projectRoot,
        });
      }
      return null;
    },
    load(id) {
      if (id === '\0virtual:reknew/manifest') {
        if (!currentManifest) {
          syncManifestAndTypes();
        }
        return `export default ${JSON.stringify(currentManifest ?? { version: 1, routes: [] })};`;
      }
      if (id === '\0virtual:reknew/client-entry') {
        return `import React from 'react';
import { RouterRoot, hydrateClient } from 'reknew';
import manifest from 'virtual:reknew/routes';

async function bootstrap() {
  const matched = manifest.match(window.location.pathname);
  if (matched && typeof matched.preload === 'function') {
    try {
      await matched.preload();
    } catch {}
  }

  hydrateClient({
    manifest,
    pathname: window.location.pathname,
    element: React.createElement(RouterRoot, {
      manifest,
      initialPath: window.location.pathname,
    }),
  });
}

bootstrap();
`;
      }
      if (id === '\0virtual:reknew/routes') {
        if (!currentManifest) {
          syncManifestAndTypes();
        }
        const routes = currentManifest?.routes ?? [];

        const uniqueFiles = new Set<string>();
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
              scope: l.scope ?? 'public',
              staleTime: l.staleTime ?? 0,
              gcTime: l.gcTime ?? 300000,
            },
            argsSource: l.argsSource,
            literalArgs: l.literalArgs,
            paramKeyMap: l.paramKeyMap,
            searchParamKeyMap: l.searchParamKeyMap,
          }));

          routeEntries.push(`  {
    id: ${JSON.stringify(route.id)},
    pattern: ${JSON.stringify(route.pattern)},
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
      return ${pageRef}?.getModule?.()?.head ?? null;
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
      inFlightPromise = importer().then((mod) => {
        resolvedMod = mod;
        return mod;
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

function match(pathname) {
  const normalized = pathname.startsWith('/') ? pathname : '/' + pathname;
  for (const r of routes) {
    const reg = new RegExp(r.pattern);
    const m = reg.exec(normalized);
    if (m) {
      const params = {};
      for (let i = 0; i < r.paramNames.length; i++) {
        const key = r.paramNames[i];
        if (key && m[i + 1] !== undefined) {
          params[key] = m[i + 1];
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
        loaders: r.loaders,
        chunks: r.chunks,
        layoutChunks: r.layoutChunks,
        get head() {
          return r.head;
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

      if (isSsr) {
        if (code.includes('serverLoader') || code.includes('serverAction')) {
          const result = transformServerCode(code, { id, ssr: true });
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

      if (code.includes('serverLoader') || code.includes('serverAction')) {
        const result = transformServerCode(code, { id, ssr: false });
        return {
          code: result.code,
          map: result.map,
        };
      }

      return null;
    },
  };
}
