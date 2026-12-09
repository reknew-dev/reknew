import type {
  CspDirectives,
  DebugLogEvent,
  DocumentShellConfig,
  PlatformAdapter,
  ReknewConfig,
  ReknewDebugOptions,
  SsrShellCacheMode,
} from '../types';
import type { ReknewServerOptions } from './adapters/edge';
import type { ActionHandlerOptions } from './handlers/action-handler';
import { createServerMemoryCache, type ServerMemoryCache } from './memory-cache';

/** Normalized server runtime configuration shared across CLI, Edge adapter, and Vite dev server. */
export interface ResolvedServerRuntimeConfig {
  mode: 'stateful' | 'serverless';
  memoryCache: ServerMemoryCache | undefined;
  secrets: [string, ...string[]] | undefined;
  preventCrossSite: boolean | undefined;
  requireReknewRequest: boolean | undefined;
  maxBodyBytes: number | undefined;
  maxPublicLoaderArgsLength: number | undefined;
  shellCache: SsrShellCacheMode | undefined;
  shellTimeoutMs: number | undefined;
  cacheQueryAllowlist: string[] | undefined;
  cacheQueryIgnore: string[] | undefined;
  staleWhileRevalidateMs: number | undefined;
  document: DocumentShellConfig | undefined;
  images: ReknewServerOptions['images'] | undefined;
  debug: boolean | ReknewDebugOptions | undefined;
  trustProxy: boolean | undefined;
  buildId: string | undefined;
  lang: string | undefined;
  rootId: string | undefined;
  cspTemplate: string | undefined;
  cspDirectives: CspDirectives | undefined;
  platform: PlatformAdapter | undefined;
  getCookies: ((req: Request) => Record<string, string>) | undefined;
  getHeaders: ((req: Request) => Headers) | undefined;
  getSessionUser: ((req: Request) => Promise<unknown> | unknown) | undefined;
  resolveUserScope: ((req: Request) => Promise<string> | string) | undefined;
  resolvePostActionContext: ActionHandlerOptions['resolvePostActionContext'] | undefined;
  onLog: ((event: DebugLogEvent) => void) | undefined;
}

/**
 * Detects whether the active server environment should run in `'stateful'` or `'serverless'` mode.
 */
export function detectRuntimeMode(): 'stateful' | 'serverless' {
  const proc = typeof process !== 'undefined' ? process : undefined;
  const env = proc?.env;
  if (env?.REKNEW_MODE === 'stateful' || env?.REKNEW_MODE === 'serverless') {
    return env.REKNEW_MODE;
  }
  if (
    env?.VERCEL ||
    env?.AWS_LAMBDA_FUNCTION_NAME ||
    env?.NETLIFY ||
    env?.CF_PAGES ||
    env?.DENO_DEPLOYMENT_ID
  ) {
    return 'serverless';
  }
  if (typeof process === 'undefined' && typeof caches !== 'undefined') {
    return 'serverless';
  }
  return 'stateful';
}

/**
 * Resolves nested `ReknewConfig` and flat `ReknewServerOptions` into a single normalized runtime configuration.
 */
export function resolveServerRuntimeConfig(
  input: Partial<ReknewConfig> & Partial<ReknewServerOptions> & { trustProxy?: boolean },
): ResolvedServerRuntimeConfig {
  const mode = input.mode ?? detectRuntimeMode();
  const envSecret = typeof process !== 'undefined' ? process.env?.REKNEW_SECRET : undefined;
  const secrets = input.secrets ?? input.security?.secrets ?? (envSecret ? [envSecret] : undefined);
  const storeAdapter = input.cache?.storeAdapter ?? input.platform?.cacheStore;
  const memoryCache =
    input.memoryCache ??
    (mode === 'serverless' && !storeAdapter
      ? undefined
      : createServerMemoryCache({
          maxMemoryBytes: input.cache?.maxMemoryBytes,
          storeAdapter,
          enableLocalCache: input.cache?.enableLocalCache,
        }));

  return {
    mode,
    memoryCache,
    secrets,
    preventCrossSite: input.preventCrossSite ?? input.security?.preventPublicLoaderCrossSite,
    requireReknewRequest: input.requireReknewRequest ?? input.security?.requireReknewRequest,
    maxBodyBytes: input.maxBodyBytes ?? input.security?.maxActionBodyBytes,
    maxPublicLoaderArgsLength:
      input.maxPublicLoaderArgsLength ?? input.security?.maxPublicLoaderArgsLength,
    shellCache: input.shellCache ?? input.ssr?.shellCache,
    shellTimeoutMs: input.shellTimeoutMs ?? input.ssr?.shellTimeoutMs,
    cacheQueryAllowlist: input.cacheQueryAllowlist ?? input.ssr?.cacheQueryAllowlist,
    cacheQueryIgnore: input.cacheQueryIgnore ?? input.ssr?.cacheQueryIgnore,
    staleWhileRevalidateMs: input.staleWhileRevalidateMs ?? input.ssr?.staleWhileRevalidateMs,
    document: input.document ?? input.ssr?.document,
    images: input.images,
    debug: input.debug,
    trustProxy: input.trustProxy ?? input.server?.trustProxy,
    buildId: input.buildId ?? input.server?.buildId,
    lang: input.lang ?? input.server?.lang,
    rootId: input.rootId ?? input.server?.rootId,
    cspTemplate: input.cspTemplate ?? input.server?.cspTemplate,
    cspDirectives: input.cspDirectives ?? input.security?.csp,
    platform: input.platform,
    getCookies: input.getCookies ?? input.server?.getCookies,
    getHeaders: input.getHeaders ?? input.server?.getHeaders,
    getSessionUser: input.getSessionUser ?? input.server?.getSessionUser,
    resolveUserScope: input.resolveUserScope ?? input.server?.resolveUserScope,
    resolvePostActionContext:
      input.resolvePostActionContext ??
      (input.server?.resolvePostActionContext as ActionHandlerOptions['resolvePostActionContext']),
    onLog: input.onLog ?? input.server?.onLog,
  };
}

export interface MergeableConfigSections {
  mode?: 'stateful' | 'serverless';
  cache?: ReknewConfig['cache'];
  security?: Partial<ReknewConfig['security']>;
  ssr?: ReknewConfig['ssr'];
  images?: ReknewConfig['images'];
  server?: ReknewConfig['server'];
  platform?: ReknewConfig['platform'];
  vercel?: ReknewConfig['vercel'];
}

/**
 * Merges a file-based config (`base`) with inline plugin/runtime overrides (`override`).
 */
export function mergeReknewConfigs<T extends MergeableConfigSections>(
  base: T | null | undefined,
  override: T | undefined,
): Partial<T> {
  if (!base) {
    return override ? { ...override } : {};
  }
  if (!override) {
    return { ...base };
  }

  const mergedPackages = new Set([
    ...(base.security?.serverOnlyPackages ?? []),
    ...(override.security?.serverOnlyPackages ?? []),
  ]);
  const mergedSecurity =
    base.security || override.security
      ? ({
          ...base.security,
          ...override.security,
          ...(mergedPackages.size > 0 ? { serverOnlyPackages: Array.from(mergedPackages) } : {}),
        } as T['security'])
      : undefined;

  return {
    ...base,
    ...override,
    cache: base.cache || override.cache ? { ...base.cache, ...override.cache } : undefined,
    security: mergedSecurity,
    ssr: base.ssr || override.ssr ? { ...base.ssr, ...override.ssr } : undefined,
    images: base.images || override.images ? { ...base.images, ...override.images } : undefined,
    server: base.server || override.server ? { ...base.server, ...override.server } : undefined,
    platform: override.platform ?? base.platform,
    vercel: base.vercel || override.vercel ? { ...base.vercel, ...override.vercel } : undefined,
  };
}
