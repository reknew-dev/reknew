import { isBuiltin } from 'node:module';
import type { Plugin } from 'vite';
import { transformServerCode } from './ast-transform';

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

  return {
    name: 'reknew',
    enforce: 'pre',
    resolveId(source, importer, resolveOptions) {
      const isSsr = resolveOptions?.ssr ?? false;
      if (!isSsr && importer) {
        assertClientBoundary(source, importer, { ssr: isSsr, serverOnlyPackages });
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
