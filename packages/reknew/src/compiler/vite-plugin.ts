import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import type { Plugin } from 'vite';
import { transformServerCode } from './ast-transform';
import {
  extractHeadModule,
  generateRouteManifest,
  generateRoutesDeclaration,
  type RouteManifest,
} from './manifest-generator';

export interface ReknewPluginOptions {
  security?: {
    serverOnlyPackages?: string[];
  };
}

export interface ClientBoundaryCheckOptions {
  ssr?: boolean;
  serverOnlyPackages?: string[];
}

const SERVER_MODULE_REGEX = /\.server(?:\.(?:ts|tsx|js|jsx|mjs|cjs))?(?:\?.*)?$/;
const SUPPORTED_SOURCE_EXTS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];

function isTransformableRpcModule(id: string, importer: string | undefined): boolean {
  const cleanId = id.split('?')[0] ?? id;
  const basePath =
    cleanId.startsWith('.') && importer ? resolve(dirname(importer), cleanId) : cleanId;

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
    if (isTransformableRpcModule(id, importer)) {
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
  const serverOnlyPackages = options.security?.serverOnlyPackages ?? [];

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
    configResolved(resolvedConfig) {
      projectRoot = resolvedConfig.root;
      appDir = resolve(projectRoot, 'app');
      dotReknewDir = resolve(projectRoot, '.reknew');
    },
    buildStart() {
      syncManifestAndTypes();
    },
    configureServer(server) {
      syncManifestAndTypes();
      server.watcher.on('add', (file) => {
        if (file.startsWith(appDir)) syncManifestAndTypes();
      });
      server.watcher.on('unlink', (file) => {
        if (file.startsWith(appDir)) syncManifestAndTypes();
      });
      server.watcher.on('addDir', (dir) => {
        if (dir.startsWith(appDir)) syncManifestAndTypes();
      });
      server.watcher.on('unlinkDir', (dir) => {
        if (dir.startsWith(appDir)) syncManifestAndTypes();
      });
    },
    resolveId(source, importer, resolveOptions) {
      if (source === 'virtual:reknew/manifest') {
        return '\0virtual:reknew/manifest';
      }
      const isSsr = resolveOptions?.ssr ?? false;
      if (!isSsr && importer) {
        assertClientBoundary(source, importer, { ssr: isSsr, serverOnlyPackages });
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
      if (isSsr) {
        return null;
      }

      if (id.includes('node_modules')) {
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
