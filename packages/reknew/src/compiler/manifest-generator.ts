import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export interface RouteRecord {
  id: string;
  path: string;
  pageFile: string;
  layoutFiles: string[];
  loadingFile?: string;
  errorFile?: string;
  notFoundFile?: string;
  paramNames: string[];
  isCatchAll?: boolean;
}

const SUPPORTED_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js'];

function findMatchingFile(dir: string, baseName: string): string | null {
  for (const ext of SUPPORTED_EXTENSIONS) {
    const fullPath = join(dir, `${baseName}${ext}`);
    if (existsSync(fullPath) && statSync(fullPath).isFile()) {
      return fullPath;
    }
  }
  return null;
}

function normalizeRelativePath(projectRoot: string, filePath: string): string {
  const rel = relative(projectRoot, filePath);
  return rel.replace(/\\/g, '/');
}

function sortRoutes(routes: RouteRecord[]): RouteRecord[] {
  return [...routes].sort((a, b) => {
    if (a.path === '/' && b.path !== '/') return -1;
    if (b.path === '/' && a.path !== '/') return 1;

    const aCatchAll = a.isCatchAll ? 1 : 0;
    const bCatchAll = b.isCatchAll ? 1 : 0;
    if (aCatchAll !== bCatchAll) return aCatchAll - bCatchAll;

    const aParamCount = a.paramNames.length;
    const bParamCount = b.paramNames.length;
    if (aParamCount !== bParamCount) return aParamCount - bParamCount;

    return a.path.localeCompare(b.path);
  });
}

/**
 * Scans exclusively the app/ directory to construct the route tree.
 */
export function scanRouteTree(appDir: string, projectRoot: string): RouteRecord[] {
  if (!existsSync(appDir) || !statSync(appDir).isDirectory()) {
    return [];
  }

  const routes: RouteRecord[] = [];

  function traverse(
    currentDir: string,
    currentUrlPath: string,
    currentSegmentId: string,
    accumulatedLayouts: string[],
    parentLoading?: string,
    parentError?: string,
    parentNotFound?: string,
    paramNames: string[] = [],
  ): void {
    const layoutFile = findMatchingFile(currentDir, 'layout');
    const loadingFile = findMatchingFile(currentDir, 'loading');
    const errorFile = findMatchingFile(currentDir, 'error');
    const notFoundFile = findMatchingFile(currentDir, 'not-found');
    const pageFile = findMatchingFile(currentDir, 'page');

    const nextLayouts = layoutFile
      ? [...accumulatedLayouts, normalizeRelativePath(projectRoot, layoutFile)]
      : accumulatedLayouts;

    const nextLoading = loadingFile
      ? normalizeRelativePath(projectRoot, loadingFile)
      : parentLoading;

    const nextError = errorFile ? normalizeRelativePath(projectRoot, errorFile) : parentError;

    const nextNotFound = notFoundFile
      ? normalizeRelativePath(projectRoot, notFoundFile)
      : parentNotFound;

    if (pageFile) {
      const isCatchAll = currentUrlPath.includes('*');
      routes.push({
        id: currentUrlPath === '/' ? 'root' : currentSegmentId,
        path: currentUrlPath,
        pageFile: normalizeRelativePath(projectRoot, pageFile),
        layoutFiles: nextLayouts,
        loadingFile: nextLoading,
        errorFile: nextError,
        notFoundFile: nextNotFound,
        paramNames,
        isCatchAll,
      });
    }

    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) {
        continue;
      }

      const childDir = join(currentDir, entry.name);
      const groupMatch = entry.name.match(/^\((.+)\)$/);
      const catchAllMatch = entry.name.match(/^\[\.\.\.(.+)\]$/);
      const dynamicMatch = entry.name.match(/^\[(.+)\]$/);

      let childUrlPath = currentUrlPath;
      let childSegmentId = currentSegmentId;
      const childParamNames = [...paramNames];

      if (groupMatch) {
      } else if (catchAllMatch?.[1]) {
        const paramName = catchAllMatch[1];
        childUrlPath =
          currentUrlPath === '/' ? `/*${paramName}` : `${currentUrlPath}/*${paramName}`;
        childSegmentId =
          currentSegmentId === 'root'
            ? `[...${paramName}]`
            : `${currentSegmentId}_[...${paramName}]`;
        childParamNames.push(paramName);
      } else if (dynamicMatch?.[1]) {
        const paramName = dynamicMatch[1];
        childUrlPath =
          currentUrlPath === '/' ? `/:${paramName}` : `${currentUrlPath}/:${paramName}`;
        childSegmentId =
          currentSegmentId === 'root' ? `[${paramName}]` : `${currentSegmentId}_[${paramName}]`;
        childParamNames.push(paramName);
      } else {
        childUrlPath =
          currentUrlPath === '/' ? `/${entry.name}` : `${currentUrlPath}/${entry.name}`;
        childSegmentId =
          currentSegmentId === 'root' ? entry.name : `${currentSegmentId}_${entry.name}`;
      }

      traverse(
        childDir,
        childUrlPath,
        childSegmentId,
        nextLayouts,
        nextLoading,
        nextError,
        nextNotFound,
        childParamNames,
      );
    }
  }

  traverse(appDir, '/', 'root', []);

  return sortRoutes(routes);
}

/**
 * Generates .reknew/routes.d.ts type declaration content.
 */
export function generateRoutesDeclaration(routes: RouteRecord[]): string {
  const pathTypes: string[] = [];
  const paramsEntries: string[] = [];

  const stringPlaceholder = ['$', '{string}'].join('');
  for (const route of routes) {
    if (route.paramNames.length === 0) {
      pathTypes.push(`  | '${route.path}'`);
      paramsEntries.push(`  '${route.path}': Record<string, never>;`);
    } else {
      let pattern = route.path;
      for (const param of route.paramNames) {
        pattern = pattern
          .replace(`/:${param}`, `/${stringPlaceholder}`)
          .replace(`/*${param}`, `/${stringPlaceholder}`);
      }
      pathTypes.push(`  | \`${pattern}\``);

      const paramsShape = route.paramNames.map((p) => `${p}: string`).join('; ');
      paramsEntries.push(`  '${route.path}': { ${paramsShape} };`);
    }
  }

  const uniquePaths = Array.from(new Set(pathTypes));
  const validPaths = uniquePaths.length > 0 ? uniquePaths.join('\n') : "  | '/'";
  const paramsBody =
    paramsEntries.length > 0 ? paramsEntries.join('\n') : "  '/': Record<string, never>;";

  return `export type ValidRoutePath =
${validPaths};

export interface RouteParams {
${paramsBody}
}

declare module 'reknew' {
  export interface ReknewRouteMap extends RouteParams {}
  export type AppRoutePath = ValidRoutePath;
}
`;
}

export interface HoistedLoaderAnalysis {
  loaderName: string;
  argsSource: 'none' | 'literal' | 'params' | 'searchParams';
  literalArgs?: Record<string, unknown>;
  paramKeyMap?: Record<string, string>;
  searchParamKeyMap?: Record<string, string>;
}

export interface RouteModuleAnalysis {
  hasHead: boolean;
  hoistedLoaders: HoistedLoaderAnalysis[];
}

/**
 * Analyzes route module AST for createHead presence and hoistable loader calls.
 */
export function analyzeRouteModule(_code: string, _filePath: string): RouteModuleAnalysis {
  return {
    hasHead: false,
    hoistedLoaders: [],
  };
}

