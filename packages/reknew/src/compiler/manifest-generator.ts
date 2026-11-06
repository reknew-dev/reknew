import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parse } from '@babel/parser';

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

// biome-ignore lint/suspicious/noExplicitAny: generic AST traversal helper
function walkAst(node: any, visitor: (node: any) => void): void {
  if (!node || typeof node !== 'object') {
    return;
  }
  visitor(node);
  for (const key of Object.keys(node)) {
    if (
      key === 'loc' ||
      key === 'start' ||
      key === 'end' ||
      key === 'comments' ||
      key === 'leadingComments' ||
      key === 'trailingComments'
    ) {
      continue;
    }
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === 'object' && typeof item.type === 'string') {
          walkAst(item, visitor);
        }
      }
    } else if (val && typeof val === 'object' && typeof val.type === 'string') {
      walkAst(val, visitor);
    }
  }
}

/**
 * Analyzes route module AST for createHead presence and hoistable loader calls.
 */
export function analyzeRouteModule(code: string, _filePath: string): RouteModuleAnalysis {
  let hasHead = false;
  const hoistedLoaders: HoistedLoaderAnalysis[] = [];
  const seenLoaders = new Set<string>();

  const ast = parse(code, {
    sourceType: 'module',
    plugins: ['typescript', 'jsx'],
  });

  walkAst(ast, (node) => {
    if (node.type === 'CallExpression') {
      const callee = node.callee;
      if (callee.type === 'Identifier' && callee.name === 'createHead') {
        hasHead = true;
      }

      let loaderName: string | null = null;
      if (
        callee.type === 'MemberExpression' &&
        callee.property.type === 'Identifier' &&
        callee.property.name === 'read' &&
        callee.object.type === 'Identifier'
      ) {
        loaderName = callee.object.name;
      } else if (callee.type === 'Identifier' && callee.name.endsWith('Loader')) {
        loaderName = callee.name;
      }

      if (loaderName && !seenLoaders.has(loaderName)) {
        seenLoaders.add(loaderName);
        const argsNode = node.arguments[0];

        if (!argsNode) {
          hoistedLoaders.push({
            loaderName,
            argsSource: 'none',
          });
        } else if (argsNode.type === 'Identifier') {
          if (argsNode.name === 'params') {
            hoistedLoaders.push({ loaderName, argsSource: 'params' });
          } else if (argsNode.name === 'searchParams') {
            hoistedLoaders.push({ loaderName, argsSource: 'searchParams' });
          }
        } else if (argsNode.type === 'ObjectExpression') {
          if (argsNode.properties.length === 0) {
            hoistedLoaders.push({
              loaderName,
              argsSource: 'none',
            });
          } else {
            let allLiteral = true;
            let allParams = true;
            let allSearchParams = true;
            const literals: Record<string, unknown> = {};
            const paramMap: Record<string, string> = {};
            const searchParamMap: Record<string, string> = {};

            for (const prop of argsNode.properties) {
              if (prop.type !== 'ObjectProperty' || !prop.key) {
                allLiteral = false;
                allParams = false;
                allSearchParams = false;
                break;
              }

              const keyName = prop.key.type === 'Identifier' ? prop.key.name : prop.key.value;
              if (typeof keyName !== 'string') {
                allLiteral = false;
                allParams = false;
                allSearchParams = false;
                break;
              }

              const val = prop.value;
              if (
                val.type === 'StringLiteral' ||
                val.type === 'NumericLiteral' ||
                val.type === 'BooleanLiteral' ||
                val.type === 'NullLiteral'
              ) {
                literals[keyName] = val.type === 'NullLiteral' ? null : val.value;
                allParams = false;
                allSearchParams = false;
              } else if (
                val.type === 'MemberExpression' &&
                val.object.type === 'Identifier' &&
                val.property.type === 'Identifier'
              ) {
                allLiteral = false;
                if (val.object.name === 'params') {
                  paramMap[keyName] = val.property.name;
                  allSearchParams = false;
                } else if (val.object.name === 'searchParams') {
                  searchParamMap[keyName] = val.property.name;
                  allParams = false;
                } else {
                  allParams = false;
                  allSearchParams = false;
                }
              } else {
                allLiteral = false;
                allParams = false;
                allSearchParams = false;
              }
            }

            if (allLiteral) {
              hoistedLoaders.push({
                loaderName,
                argsSource: 'literal',
                literalArgs: literals,
              });
            } else if (allParams && Object.keys(paramMap).length > 0) {
              hoistedLoaders.push({
                loaderName,
                argsSource: 'params',
                paramKeyMap: paramMap,
              });
            } else if (allSearchParams && Object.keys(searchParamMap).length > 0) {
              hoistedLoaders.push({
                loaderName,
                argsSource: 'searchParams',
                searchParamKeyMap: searchParamMap,
              });
            }
          }
        }
      }
    }
  });

  return {
    hasHead,
    hoistedLoaders,
  };
}

export interface ManifestRouteEntry extends RouteRecord {
  pattern: string;
  hasHead: boolean;
  hoistedLoaders: HoistedLoaderAnalysis[];
}

export interface RouteManifest {
  version: 1;
  routes: ManifestRouteEntry[];
}

export interface RouteMatchResult {
  route: ManifestRouteEntry;
  params: Record<string, string>;
}

function pathToRegex(path: string, paramNames: string[]): string {
  if (path === '/') {
    return '^/?$';
  }

  let pattern = path;
  for (const param of paramNames) {
    if (pattern.includes(`/*${param}`)) {
      pattern = pattern.replace(`/*${param}`, '/(.+)');
    } else if (pattern.includes(`/:${param}`)) {
      pattern = pattern.replace(`/:${param}`, '/([^/]+)');
    }
  }

  return `^${pattern}/?$`;
}

/**
 * Generates full RouteManifest object by scanning app/ and analyzing AST.
 */
export function generateRouteManifest(appDir: string, projectRoot: string): RouteManifest {
  const routes = scanRouteTree(appDir, projectRoot);
  const layoutCache = new Map<string, RouteModuleAnalysis>();

  function getLayoutAnalysis(relPath: string): RouteModuleAnalysis {
    const cached = layoutCache.get(relPath);
    if (cached) {
      return cached;
    }
    const fullPath = join(projectRoot, relPath);
    if (existsSync(fullPath)) {
      const code = readFileSync(fullPath, 'utf8');
      const analysis = analyzeRouteModule(code, relPath);
      layoutCache.set(relPath, analysis);
      return analysis;
    }
    const empty: RouteModuleAnalysis = { hasHead: false, hoistedLoaders: [] };
    layoutCache.set(relPath, empty);
    return empty;
  }

  const manifestRoutes: ManifestRouteEntry[] = [];

  for (const route of routes) {
    const pattern = pathToRegex(route.path, route.paramNames);
    const fullPagePath = join(projectRoot, route.pageFile);

    let pageAnalysis: RouteModuleAnalysis = {
      hasHead: false,
      hoistedLoaders: [],
    };
    if (existsSync(fullPagePath)) {
      const code = readFileSync(fullPagePath, 'utf8');
      pageAnalysis = analyzeRouteModule(code, route.pageFile);
    }

    let hasHead = pageAnalysis.hasHead;
    const combinedLoaders = [...pageAnalysis.hoistedLoaders];

    for (const layoutRel of route.layoutFiles) {
      const lAnalysis = getLayoutAnalysis(layoutRel);
      if (lAnalysis.hasHead) {
        hasHead = true;
      }
      combinedLoaders.push(...lAnalysis.hoistedLoaders);
    }

    const uniqueLoaders: HoistedLoaderAnalysis[] = [];
    const seenLoaders = new Set<string>();
    for (const l of combinedLoaders) {
      if (!seenLoaders.has(l.loaderName)) {
        seenLoaders.add(l.loaderName);
        uniqueLoaders.push(l);
      }
    }

    manifestRoutes.push({
      ...route,
      pattern,
      hasHead,
      hoistedLoaders: uniqueLoaders,
    });
  }

  return {
    version: 1,
    routes: manifestRoutes,
  };
}

/**
 * Matches a URL pathname against a compiled RouteManifest.
 */
export function matchRoute(manifest: RouteManifest, pathname: string): RouteMatchResult | null {
  const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;

  for (const route of manifest.routes) {
    const regex = new RegExp(route.pattern);
    const match = regex.exec(normalizedPath);
    if (match) {
      const params: Record<string, string> = {};
      for (let i = 0; i < route.paramNames.length; i++) {
        const paramName = route.paramNames[i];
        const captured = match[i + 1];
        if (paramName && captured !== undefined) {
          params[paramName] = captured;
        }
      }
      return {
        route,
        params,
      };
    }
  }

  return null;
}
