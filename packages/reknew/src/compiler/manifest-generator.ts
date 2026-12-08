import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { canonicalJson } from '../runtime/cache/canonical-json';
import { xxHash64 } from '../server/etag';
import { normalizeHashFileId, parseModuleAst } from './ast-transform';
import { collectTopLevelConsts, extractLoaderMeta } from './loader-meta-ast';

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

/** Scanned API route module record produced from app/.../route.{ts,js} files. */
export interface ApiRouteRecord {
  id: string;
  path: string;
  routeFile: string;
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

function getSegmentRank(segment: string): number {
  if (segment.startsWith('*')) {
    return segment.endsWith('?') ? 3 : 2;
  }
  if (segment.startsWith(':')) {
    return 1;
  }
  return 0;
}

function sortRoutes<T extends { path: string; isCatchAll?: boolean }>(routes: T[]): T[] {
  return [...routes].sort((a, b) => {
    if (a.path === '/' && b.path !== '/') return -1;
    if (b.path === '/' && a.path !== '/') return 1;

    const aSegs = a.path.split('/').filter(Boolean);
    const bSegs = b.path.split('/').filter(Boolean);
    const minLen = Math.min(aSegs.length, bSegs.length);

    for (let i = 0; i < minLen; i++) {
      const segA = aSegs[i] ?? '';
      const segB = bSegs[i] ?? '';
      const rankA = getSegmentRank(segA);
      const rankB = getSegmentRank(segB);
      if (rankA !== rankB) {
        return rankA - rankB;
      }
      if (rankA === 0 && segA !== segB) {
        return segA.localeCompare(segB);
      }
    }

    const aCatchAll = a.isCatchAll ? 1 : 0;
    const bCatchAll = b.isCatchAll ? 1 : 0;
    if (aCatchAll !== bCatchAll) return aCatchAll - bCatchAll;

    if (aCatchAll === 1 && bCatchAll === 1 && aSegs.length !== bSegs.length) {
      return bSegs.length - aSegs.length;
    }

    if (aSegs.length !== bSegs.length) {
      return aSegs.length - bSegs.length;
    }

    return a.path.localeCompare(b.path);
  });
}

function resolveChildRouteSegment(
  dirName: string,
  currentUrlPath: string,
  currentSegmentId: string,
  paramNames: string[],
): {
  childUrlPath: string;
  childSegmentId: string;
  childParamNames: string[];
} {
  const groupMatch = dirName.match(/^\((.+)\)$/);
  if (groupMatch) {
    return {
      childUrlPath: currentUrlPath,
      childSegmentId: currentSegmentId,
      childParamNames: [...paramNames],
    };
  }

  const optionalCatchAllMatch = dirName.match(/^\[\[\.\.\.(.+)\]\]$/);
  if (optionalCatchAllMatch?.[1]) {
    const paramName = optionalCatchAllMatch[1];
    return {
      childUrlPath: currentUrlPath === '/' ? `/*${paramName}?` : `${currentUrlPath}/*${paramName}?`,
      childSegmentId:
        currentSegmentId === 'root'
          ? `[[...${paramName}]]`
          : `${currentSegmentId}_[[...${paramName}]]`,
      childParamNames: [...paramNames, paramName],
    };
  }

  const catchAllMatch = dirName.match(/^\[\.\.\.(.+)\]$/);
  if (catchAllMatch?.[1]) {
    const paramName = catchAllMatch[1];
    return {
      childUrlPath: currentUrlPath === '/' ? `/*${paramName}` : `${currentUrlPath}/*${paramName}`,
      childSegmentId:
        currentSegmentId === 'root' ? `[...${paramName}]` : `${currentSegmentId}_[...${paramName}]`,
      childParamNames: [...paramNames, paramName],
    };
  }

  const dynamicMatch = dirName.match(/^\[(.+)\]$/);
  if (dynamicMatch?.[1]) {
    const paramName = dynamicMatch[1];
    return {
      childUrlPath: currentUrlPath === '/' ? `/:${paramName}` : `${currentUrlPath}/:${paramName}`,
      childSegmentId:
        currentSegmentId === 'root' ? `[${paramName}]` : `${currentSegmentId}_[${paramName}]`,
      childParamNames: [...paramNames, paramName],
    };
  }

  return {
    childUrlPath: currentUrlPath === '/' ? `/${dirName}` : `${currentUrlPath}/${dirName}`,
    childSegmentId: currentSegmentId === 'root' ? dirName : `${currentSegmentId}_${dirName}`,
    childParamNames: [...paramNames],
  };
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
      const { childUrlPath, childSegmentId, childParamNames } = resolveChildRouteSegment(
        entry.name,
        currentUrlPath,
        currentSegmentId,
        paramNames,
      );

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

/** Scans exclusively the app/ directory to collect API route handler modules. */
export function scanApiRouteTree(appDir: string, projectRoot: string): ApiRouteRecord[] {
  if (!existsSync(appDir) || !statSync(appDir).isDirectory()) {
    return [];
  }

  const routes: ApiRouteRecord[] = [];

  function traverse(
    currentDir: string,
    currentUrlPath: string,
    currentSegmentId: string,
    paramNames: string[] = [],
  ): void {
    const routeFile = findMatchingFile(currentDir, 'route');
    if (routeFile) {
      const isCatchAll = currentUrlPath.includes('*');
      routes.push({
        id: currentUrlPath === '/' ? 'api-root' : `api-${currentSegmentId}`,
        path: currentUrlPath,
        routeFile: normalizeRelativePath(projectRoot, routeFile),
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
      const { childUrlPath, childSegmentId, childParamNames } = resolveChildRouteSegment(
        entry.name,
        currentUrlPath,
        currentSegmentId,
        paramNames,
      );

      traverse(childDir, childUrlPath, childSegmentId, childParamNames);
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
  const paramsByKey = new Map<string, string>();

  const stringPlaceholder = ['$', '{string}'].join('');
  for (const route of routes) {
    if (route.paramNames.length === 0) {
      pathTypes.push(`  | '${route.path}'`);
      if (!paramsByKey.has(route.path)) {
        paramsByKey.set(route.path, 'Record<string, never>');
      }
    } else {
      const segments = route.path.split('/');
      const hasOptionalCatchAll = segments.some((seg) => seg.startsWith('*') && seg.endsWith('?'));
      if (hasOptionalCatchAll) {
        const baseSegments = segments.filter((seg) => !(seg.startsWith('*') && seg.endsWith('?')));
        const basePath = baseSegments.join('/') || '/';
        pathTypes.push(`  | '${basePath}'`);
      }
      const mappedSegments = segments.map((seg) => {
        if (seg.startsWith(':')) {
          const name = seg.slice(1);
          if (route.paramNames.includes(name)) {
            return stringPlaceholder;
          }
        }
        if (seg.startsWith('*')) {
          const isOpt = seg.endsWith('?');
          const name = isOpt ? seg.slice(1, -1) : seg.slice(1);
          if (route.paramNames.includes(name)) {
            return stringPlaceholder;
          }
        }
        return seg;
      });
      const pattern = mappedSegments.join('/');
      pathTypes.push(`  | \`${pattern}\``);

      const paramsShape = route.paramNames
        .map((p) => (route.path.includes(`*${p}?`) ? `${p}?: string` : `${p}: string`))
        .join('; ');
      if (!paramsByKey.has(route.path)) {
        paramsByKey.set(route.path, `{ ${paramsShape} }`);
      }
    }
  }

  const uniquePaths = Array.from(new Set(pathTypes));
  const validPaths = uniquePaths.length > 0 ? uniquePaths.join('\n') : "  | '/'";
  const paramsEntries = Array.from(paramsByKey.entries()).map(([k, v]) => `  '${k}': ${v};`);
  const paramsBody =
    paramsEntries.length > 0 ? paramsEntries.join('\n') : "  '/': Record<string, never>;";

  return `export type ValidRoutePath =
${validPaths};

export interface RouteParams {
${paramsBody}
}

declare module 'reknew/types' {
  export interface ReknewRouteMap extends RouteParams {}
  export interface ReknewRouteConfig {
    validPath: ValidRoutePath;
  }
}

declare module 'virtual:reknew/server-manifest' {
  import type { RouteManifest, ServerAction, ServerLoader } from 'reknew/types';
  export const manifest: RouteManifest;
  export function getLoaders(): Record<string, ServerLoader<unknown, unknown, unknown>>;
  export function getActions(): Record<string, ServerAction<unknown, unknown, unknown>>;
  const serverManifest: {
    manifest: RouteManifest;
    getLoaders: () => Record<string, ServerLoader<unknown, unknown, unknown>>;
    getActions: () => Record<string, ServerAction<unknown, unknown, unknown>>;
  };
  export default serverManifest;
}
`;
}

export interface HoistedLoaderAnalysis {
  loaderName: string;
  loaderId?: string;
  scope?: 'public' | 'private';
  staleTime?: number;
  gcTime?: number;
  revalidateOnFocus?: boolean;
  argsSource: 'none' | 'literal' | 'params' | 'searchParams';
  literalArgs?: Record<string, unknown>;
  paramKeyMap?: Record<string, string>;
  searchParamKeyMap?: Record<string, string>;
}

type SymbolicBinding =
  | { kind: 'param'; paramName: string }
  | { kind: 'searchParam'; paramName: string }
  | { kind: 'literal'; value: string | number | boolean | null };

interface PropagatedCallSite {
  kind: 'jsx' | 'hook';
  localName: string;
  importSource: string;
  importedName: string;
  props?: Record<string, SymbolicBinding>;
  args?: Array<SymbolicBinding | null>;
}

export interface InheritedModuleContext {
  jsxProps?: {
    targetName: string;
    props: Record<string, SymbolicBinding>;
  };
  hookCall?: {
    targetName: string;
    args: Array<SymbolicBinding | null>;
  };
}

export interface RouteModuleAnalysis {
  hasHead: boolean;
  hoistedLoaders: HoistedLoaderAnalysis[];
  relativeImports?: string[];
  componentName?: string;
  propagatedCalls?: PropagatedCallSite[];
}

export interface ResolvedLoaderMetadata {
  loaderId: string;
  scope: 'public' | 'private';
  staleTime: number;
  gcTime: number;
  revalidateOnFocus: boolean;
}

const ALL_RESOLVE_EXTENSIONS = [
  '',
  '.tsx',
  '.ts',
  '.jsx',
  '.js',
  '/index.tsx',
  '/index.ts',
  '/index.jsx',
  '/index.js',
];

export type PathAliasConfig =
  | Record<string, string>
  | Array<{ find: string | RegExp; replacement: string }>;

function applyPathAlias(
  importSource: string,
  projectRoot: string,
  aliases?: PathAliasConfig,
): string | null {
  if (aliases) {
    if (Array.isArray(aliases)) {
      for (const entry of aliases) {
        if (typeof entry.find === 'string') {
          if (importSource === entry.find) {
            return resolve(projectRoot, entry.replacement);
          }
          if (entry.find.endsWith('/') && importSource.startsWith(entry.find)) {
            return resolve(projectRoot, entry.replacement, importSource.slice(entry.find.length));
          }
          if (!entry.find.endsWith('/') && importSource.startsWith(`${entry.find}/`)) {
            return resolve(
              projectRoot,
              entry.replacement,
              importSource.slice(entry.find.length + 1),
            );
          }
        } else if (entry.find instanceof RegExp && entry.find.test(importSource)) {
          return resolve(projectRoot, importSource.replace(entry.find, entry.replacement));
        }
      }
    } else {
      for (const [findKey, replacement] of Object.entries(aliases)) {
        if (importSource === findKey) {
          return resolve(projectRoot, replacement);
        }
        if (findKey.endsWith('/') && importSource.startsWith(findKey)) {
          return resolve(projectRoot, replacement, importSource.slice(findKey.length));
        }
        if (!findKey.endsWith('/') && importSource.startsWith(`${findKey}/`)) {
          return resolve(projectRoot, replacement, importSource.slice(findKey.length + 1));
        }
      }
    }
  }
  if (importSource.startsWith('@/')) {
    return join(projectRoot, 'src', importSource.slice(2));
  }
  return null;
}

function isLocalOrAliasedImport(
  importSource: string,
  projectRoot: string,
  aliases?: PathAliasConfig,
): boolean {
  if (importSource.startsWith('.') || importSource.startsWith('/')) {
    return true;
  }
  return applyPathAlias(importSource, projectRoot, aliases) !== null;
}

function resolveModuleFilePath(
  projectRoot: string,
  fromRelPath: string,
  importSource: string,
  aliases?: PathAliasConfig,
): string | null {
  const fromDir = dirname(join(projectRoot, fromRelPath));
  const aliasedTarget = applyPathAlias(importSource, projectRoot, aliases);
  const baseTarget = aliasedTarget ?? resolve(fromDir, importSource);

  for (const ext of ALL_RESOLVE_EXTENSIONS) {
    const candidate = `${baseTarget}${ext}`;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function findLocalServerLoaderMeta(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST program
  ast: any,
  localVarName: string,
  targetFile: string,
  projectRoot?: string,
): ResolvedLoaderMetadata | null {
  const topLevelConsts = collectTopLevelConsts(ast);
  const serverLoaderNames = new Set<string>(['serverLoader']);
  const serverLoaderNamespaces = new Set<string>();
  for (const stmt of ast.program.body) {
    if (
      stmt.type === 'ImportDeclaration' &&
      (stmt.source?.value === 'reknew' || stmt.source?.value === 'reknew/server') &&
      Array.isArray(stmt.specifiers)
    ) {
      for (const spec of stmt.specifiers) {
        if (spec.type === 'ImportSpecifier' && spec.local?.name) {
          const importedName =
            spec.imported?.type === 'Identifier' ? spec.imported.name : spec.imported?.value;
          if (importedName === 'serverLoader') {
            serverLoaderNames.add(spec.local.name);
          }
        } else if (spec.type === 'ImportNamespaceSpecifier' && spec.local?.name) {
          serverLoaderNamespaces.add(spec.local.name);
        }
      }
    }
  }

  for (const stmt of ast.program.body) {
    const varDecl =
      stmt.type === 'VariableDeclaration'
        ? stmt
        : stmt.type === 'ExportNamedDeclaration' && stmt.declaration?.type === 'VariableDeclaration'
          ? stmt.declaration
          : null;
    if (!varDecl) {
      continue;
    }
    for (const decl of varDecl.declarations) {
      if (decl.id?.type === 'Identifier' && decl.id.name === localVarName) {
        const init = decl.init;
        if (init?.type === 'CallExpression') {
          const callee = init.callee;
          const isServerLoaderCall =
            callee.type === 'Identifier'
              ? serverLoaderNames.has(callee.name)
              : callee.type === 'MemberExpression' &&
                callee.object?.type === 'Identifier' &&
                serverLoaderNamespaces.has(callee.object.name) &&
                callee.property?.name === 'serverLoader';
          if (isServerLoaderCall) {
            const secondArg = init.arguments[1];
            const extracted = extractLoaderMeta(secondArg, topLevelConsts);
            const hashFileId = normalizeHashFileId(targetFile, projectRoot);
            const deterministicHash = xxHash64(`${hashFileId}:${localVarName}`).slice(0, 8);
            const loaderId = extracted.id ?? `loader_${localVarName}_${deterministicHash}`;

            return {
              loaderId,
              scope: extracted.meta.scope,
              staleTime: extracted.meta.staleTime ?? 0,
              gcTime: extracted.meta.gcTime ?? 300000,
              revalidateOnFocus: extracted.meta.revalidateOnFocus ?? true,
            };
          }
        }
      }
    }
  }
  return null;
}

export function resolveExportedLoaderMetadata(
  projectRoot: string,
  fromRelPath: string,
  importSource: string,
  exportName: string,
  visitedFiles = new Set<string>(),
  aliases?: PathAliasConfig,
): ResolvedLoaderMetadata | null {
  const targetFile = resolveModuleFilePath(projectRoot, fromRelPath, importSource, aliases);
  if (!targetFile || visitedFiles.has(targetFile)) {
    return null;
  }
  visitedFiles.add(targetFile);

  let code = '';
  try {
    code = readFileSync(targetFile, 'utf8');
  } catch {
    return null;
  }

  // biome-ignore lint/suspicious/noExplicitAny: Babel AST program
  let ast: any;
  try {
    ast = parseModuleAst(code, targetFile);
  } catch {
    return null;
  }

  const targetRel = relative(projectRoot, targetFile).replace(/\\/g, '/');

  for (const stmt of ast.program.body) {
    if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration?.type === 'VariableDeclaration') {
        const directMeta = findLocalServerLoaderMeta(ast, exportName, targetFile, projectRoot);
        if (directMeta) {
          return directMeta;
        }
      }

      if (stmt.specifiers && !stmt.source) {
        for (const spec of stmt.specifiers) {
          const expName =
            spec.exported.type === 'Identifier' ? spec.exported.name : spec.exported.value;
          if (expName === exportName && spec.local?.type === 'Identifier') {
            const localMeta = findLocalServerLoaderMeta(
              ast,
              spec.local.name,
              targetFile,
              projectRoot,
            );
            if (localMeta) {
              return localMeta;
            }
          }
        }
      }

      if (stmt.specifiers && stmt.source) {
        for (const spec of stmt.specifiers) {
          const expName =
            spec.exported.type === 'Identifier' ? spec.exported.name : spec.exported.value;
          if (expName === exportName) {
            const origName = spec.local.type === 'Identifier' ? spec.local.name : spec.local.value;
            const res = resolveExportedLoaderMetadata(
              projectRoot,
              targetRel,
              stmt.source.value,
              origName,
              visitedFiles,
              aliases,
            );
            if (res) return res;
          }
        }
      }
    }

    if (stmt.type === 'ExportAllDeclaration' && stmt.source) {
      const res = resolveExportedLoaderMetadata(
        projectRoot,
        targetRel,
        stmt.source.value,
        exportName,
        visitedFiles,
        aliases,
      );
      if (res) return res;
    }

    if (stmt.type === 'ImportDeclaration' && stmt.source) {
      for (const spec of stmt.specifiers) {
        if (spec.local?.name === exportName) {
          const origName = spec.imported
            ? spec.imported.type === 'Identifier'
              ? spec.imported.name
              : spec.imported.value
            : spec.local.name;
          const res = resolveExportedLoaderMetadata(
            projectRoot,
            targetRel,
            stmt.source.value,
            origName,
            visitedFiles,
            aliases,
          );
          if (res) return res;
        }
      }
    }
  }

  return null;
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

interface InheritedScopeSeed {
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST function node
  targetNode: any;
  bindings: Map<string, SymbolicBinding>;
}

interface SymbolScopeState {
  destructuredParams: Map<string, string>;
  symbolicBindings: Map<string, SymbolicBinding>;
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node
function isFunctionScopeNode(node: any): boolean {
  return (
    node?.type === 'FunctionDeclaration' ||
    node?.type === 'FunctionExpression' ||
    node?.type === 'ArrowFunctionExpression'
  );
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST pattern node
function collectParamBindingNames(pattern: any, out: string[]): void {
  if (!pattern || typeof pattern !== 'object') {
    return;
  }
  if (pattern.type === 'Identifier' && typeof pattern.name === 'string') {
    out.push(pattern.name);
  } else if (pattern.type === 'AssignmentPattern') {
    collectParamBindingNames(pattern.left, out);
  } else if (pattern.type === 'RestElement') {
    collectParamBindingNames(pattern.argument, out);
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties ?? []) {
      if (prop.type === 'ObjectProperty') {
        collectParamBindingNames(prop.value, out);
      } else if (prop.type === 'RestElement') {
        collectParamBindingNames(prop.argument, out);
      }
    }
  } else if (pattern.type === 'ArrayPattern') {
    for (const elem of pattern.elements ?? []) {
      collectParamBindingNames(elem, out);
    }
  }
}

function walkScopedAst(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node
  node: any,
  scope: SymbolScopeState,
  inheritedSeed: InheritedScopeSeed | null,
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node
  visitor: (node: any, scope: SymbolScopeState) => void,
): void {
  if (!node || typeof node !== 'object') {
    return;
  }

  let activeScope = scope;
  if (isFunctionScopeNode(node)) {
    const nextDestructured = new Map(scope.destructuredParams);
    const nextSymbolic = new Map(scope.symbolicBindings);
    const shadowedNames: string[] = [];
    for (const param of node.params ?? []) {
      collectParamBindingNames(param, shadowedNames);
    }
    for (const name of shadowedNames) {
      nextDestructured.delete(name);
      nextSymbolic.delete(name);
    }
    if (inheritedSeed && inheritedSeed.targetNode === node) {
      for (const [k, v] of inheritedSeed.bindings) {
        nextSymbolic.set(k, v);
      }
    }
    activeScope = {
      destructuredParams: nextDestructured,
      symbolicBindings: nextSymbolic,
    };
  }

  visitor(node, activeScope);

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
          walkScopedAst(item, activeScope, inheritedSeed, visitor);
        }
      }
    } else if (val && typeof val === 'object' && typeof val.type === 'string') {
      walkScopedAst(val, activeScope, inheritedSeed, visitor);
    }
  }
}

function resolveExprToSymbolicBinding(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST expression
  expr: any,
  destructuredParams?: Map<string, string>,
  symbolicBindings?: Map<string, SymbolicBinding>,
): SymbolicBinding | null {
  if (!expr || typeof expr !== 'object') {
    return null;
  }
  if (
    expr.type === 'StringLiteral' ||
    expr.type === 'NumericLiteral' ||
    expr.type === 'BooleanLiteral'
  ) {
    return { kind: 'literal', value: expr.value };
  }
  if (expr.type === 'NullLiteral') {
    return { kind: 'literal', value: null };
  }
  if (
    expr.type === 'UnaryExpression' &&
    expr.operator === '-' &&
    expr.argument?.type === 'NumericLiteral'
  ) {
    return { kind: 'literal', value: -expr.argument.value };
  }
  if (
    expr.type === 'MemberExpression' &&
    !expr.computed &&
    expr.object?.type === 'Identifier' &&
    expr.property?.type === 'Identifier'
  ) {
    if (expr.object.name === 'params') {
      return { kind: 'param', paramName: expr.property.name };
    }
    if (expr.object.name === 'searchParams') {
      return { kind: 'searchParam', paramName: expr.property.name };
    }
    const memberBinding = symbolicBindings?.get(`${expr.object.name}.${expr.property.name}`);
    if (memberBinding) {
      return memberBinding;
    }
  }
  if (
    expr.type === 'CallExpression' &&
    expr.callee?.type === 'MemberExpression' &&
    expr.callee.object?.type === 'Identifier' &&
    expr.callee.object.name === 'searchParams' &&
    expr.callee.property?.type === 'Identifier' &&
    expr.callee.property.name === 'get' &&
    expr.arguments?.[0]?.type === 'StringLiteral'
  ) {
    return { kind: 'searchParam', paramName: expr.arguments[0].value };
  }
  if (expr.type === 'Identifier') {
    const dp = destructuredParams?.get(expr.name);
    if (dp !== undefined) {
      return { kind: 'param', paramName: dp };
    }
    const sb = symbolicBindings?.get(expr.name);
    if (sb) {
      return sb;
    }
  }
  return null;
}

function parseHoistableArgsNode(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST expression
  argsNode: any,
  loaderName: string,
  destructuredParams?: Map<string, string>,
  symbolicBindings?: Map<string, SymbolicBinding>,
): HoistedLoaderAnalysis | null {
  if (!argsNode) {
    return {
      loaderName,
      argsSource: 'none',
    };
  }
  if (argsNode.type === 'Identifier') {
    if (argsNode.name === 'params') {
      return { loaderName, argsSource: 'params' };
    }
    if (argsNode.name === 'searchParams') {
      return { loaderName, argsSource: 'searchParams' };
    }
    return null;
  }
  if (argsNode.type === 'ObjectExpression') {
    if (argsNode.properties.length === 0) {
      return {
        loaderName,
        argsSource: 'none',
      };
    }

    let hasUnsupported = false;
    const literals: Record<string, unknown> = {};
    const paramMap: Record<string, string> = {};
    const searchParamMap: Record<string, string> = {};

    for (const prop of argsNode.properties) {
      if (prop.type !== 'ObjectProperty' || !prop.key) {
        hasUnsupported = true;
        break;
      }

      const keyName = prop.key.type === 'Identifier' ? prop.key.name : prop.key.value;
      if (typeof keyName !== 'string') {
        hasUnsupported = true;
        break;
      }

      const resolved = resolveExprToSymbolicBinding(
        prop.value,
        destructuredParams,
        symbolicBindings,
      );
      if (!resolved) {
        hasUnsupported = true;
        break;
      }

      if (resolved.kind === 'literal') {
        literals[keyName] = resolved.value;
      } else if (resolved.kind === 'param') {
        paramMap[keyName] = resolved.paramName;
      } else {
        searchParamMap[keyName] = resolved.paramName;
      }
    }

    if (hasUnsupported) {
      return null;
    }

    const hasLiterals = Object.keys(literals).length > 0;
    const hasParams = Object.keys(paramMap).length > 0;
    const hasSearchParams = Object.keys(searchParamMap).length > 0;

    if (hasParams && !hasSearchParams) {
      return {
        loaderName,
        argsSource: 'params',
        paramKeyMap: paramMap,
        ...(hasLiterals ? { literalArgs: literals } : {}),
      };
    }
    if (hasSearchParams && !hasParams) {
      return {
        loaderName,
        argsSource: 'searchParams',
        searchParamKeyMap: searchParamMap,
        ...(hasLiterals ? { literalArgs: literals } : {}),
      };
    }
    if (hasLiterals && !hasParams && !hasSearchParams) {
      return {
        loaderName,
        argsSource: 'literal',
        literalArgs: literals,
      };
    }
  }
  return null;
}

function pascalCase(str: string): string {
  return str
    .replace(/[[\]*:]/g, '')
    .split(/[-_/]+/)
    .filter(Boolean)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join('');
}

function fallbackComponentNameFromPath(relPath: string): string {
  const clean = relPath.replace(/\.[^/.]+$/, '');
  const segments = clean.split('/').filter(Boolean);
  const last = segments[segments.length - 1];

  if (last === 'layout') {
    if (segments.length === 2 && segments[0] === 'app') {
      return 'RootLayout';
    }
    const parent = segments[segments.length - 2] ?? '';
    return `${pascalCase(parent)}Layout`;
  }
  if (last === 'page') {
    if (segments.length === 2 && segments[0] === 'app') {
      return 'HomePage';
    }
    const parentSegments = segments.slice(1, -1);
    return `${pascalCase(parentSegments.join('-'))}Page`;
  }
  return pascalCase(last ?? 'Component');
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST program
function extractExportedComponentName(ast: any): string | null {
  let defaultName: string | null = null;
  let namedComponent: string | null = null;

  for (const stmt of ast.program.body) {
    if (stmt.type === 'ExportDefaultDeclaration') {
      const decl = stmt.declaration;
      if (decl.type === 'FunctionDeclaration' && decl.id?.name) {
        defaultName = decl.id.name;
      } else if (decl.type === 'Identifier') {
        defaultName = decl.name;
      }
    } else if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration?.type === 'FunctionDeclaration' && stmt.declaration.id?.name) {
        const name = stmt.declaration.id.name;
        if (/^[A-Z][a-zA-Z0-9]*$/.test(name) && !namedComponent) {
          namedComponent = name;
        }
      } else if (stmt.declaration?.type === 'VariableDeclaration') {
        for (const d of stmt.declaration.declarations) {
          if (
            d.id?.type === 'Identifier' &&
            /^[A-Z][a-zA-Z0-9]*$/.test(d.id.name) &&
            !namedComponent
          ) {
            namedComponent = d.id.name;
          }
        }
      }
    }
  }

  return defaultName ?? namedComponent;
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST program
function resolveComponentName(ast: any, relPath: string): string {
  const extracted = extractExportedComponentName(ast);
  if (extracted && extracted !== 'Page' && extracted !== 'Layout') {
    return extracted;
  }
  return fallbackComponentNameFromPath(relPath);
}

function hoistedLoaderSignature(l: HoistedLoaderAnalysis): string {
  const argsMeta =
    l.argsSource === 'literal'
      ? canonicalJson(l.literalArgs ?? {})
      : l.argsSource === 'params'
        ? canonicalJson(
            l.literalArgs
              ? { paramKeyMap: l.paramKeyMap ?? {}, literalArgs: l.literalArgs }
              : (l.paramKeyMap ?? {}),
          )
        : l.argsSource === 'searchParams'
          ? canonicalJson(
              l.literalArgs
                ? { searchParamKeyMap: l.searchParamKeyMap ?? {}, literalArgs: l.literalArgs }
                : (l.searchParamKeyMap ?? {}),
            )
          : '';
  return `${l.loaderId ?? l.loaderName}:${l.argsSource}:${argsMeta}`;
}

function registerInheritedParameters(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST program
  ast: any,
  inheritedContext: InheritedModuleContext | undefined,
): InheritedScopeSeed | null {
  if (!inheritedContext) {
    return null;
  }

  const targetName = inheritedContext.jsxProps?.targetName ?? inheritedContext.hookCall?.targetName;

  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node
  const candidates: Array<{ name: string | null; isDefault: boolean; params: any[]; fnNode: any }> =
    [];
  for (const stmt of ast.program?.body ?? []) {
    if (stmt.type === 'FunctionDeclaration') {
      candidates.push({
        name: stmt.id?.name ?? null,
        isDefault: false,
        params: stmt.params ?? [],
        fnNode: stmt,
      });
    } else if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations ?? []) {
        if (
          decl.id?.type === 'Identifier' &&
          (decl.init?.type === 'ArrowFunctionExpression' ||
            decl.init?.type === 'FunctionExpression')
        ) {
          candidates.push({
            name: decl.id.name,
            isDefault: false,
            params: decl.init.params ?? [],
            fnNode: decl.init,
          });
        }
      }
    } else if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration) {
      const decl = stmt.declaration;
      if (decl.type === 'FunctionDeclaration') {
        candidates.push({
          name: decl.id?.name ?? null,
          isDefault: false,
          params: decl.params ?? [],
          fnNode: decl,
        });
      } else if (decl.type === 'VariableDeclaration') {
        for (const d of decl.declarations ?? []) {
          if (
            d.id?.type === 'Identifier' &&
            (d.init?.type === 'ArrowFunctionExpression' || d.init?.type === 'FunctionExpression')
          ) {
            candidates.push({
              name: d.id.name,
              isDefault: false,
              params: d.init.params ?? [],
              fnNode: d.init,
            });
          }
        }
      }
    } else if (stmt.type === 'ExportDefaultDeclaration' && stmt.declaration) {
      const decl = stmt.declaration;
      if (
        decl.type === 'FunctionDeclaration' ||
        decl.type === 'ArrowFunctionExpression' ||
        decl.type === 'FunctionExpression'
      ) {
        candidates.push({
          name: decl.id?.name ?? null,
          isDefault: true,
          params: decl.params ?? [],
          fnNode: decl,
        });
      }
    }
  }

  const matched =
    candidates.find((c) => (c.isDefault && targetName === 'default') || c.name === targetName) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  if (!matched) {
    return null;
  }

  const bindings = new Map<string, SymbolicBinding>();

  if (inheritedContext.jsxProps) {
    const rawParam = matched.params[0];
    const param0 = rawParam?.type === 'AssignmentPattern' ? rawParam.left : rawParam;
    const jsxProps = inheritedContext.jsxProps.props;
    if (param0?.type === 'ObjectPattern') {
      for (const prop of param0.properties ?? []) {
        if (prop.type === 'ObjectProperty') {
          const propKey = prop.key?.type === 'Identifier' ? prop.key.name : prop.key?.value;
          const binding = typeof propKey === 'string' ? jsxProps[propKey] : undefined;
          if (binding) {
            const valTarget =
              prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
            if (valTarget?.type === 'Identifier') {
              bindings.set(valTarget.name, binding);
            }
          }
        }
      }
    } else if (param0?.type === 'Identifier') {
      for (const [propKey, binding] of Object.entries(jsxProps)) {
        bindings.set(`${param0.name}.${propKey}`, binding);
      }
    }
  }

  if (inheritedContext.hookCall) {
    const args = inheritedContext.hookCall.args;
    for (let i = 0; i < args.length; i++) {
      const binding = args[i];
      const rawParam = matched.params[i];
      const param = rawParam?.type === 'AssignmentPattern' ? rawParam.left : rawParam;
      if (binding && param?.type === 'Identifier') {
        bindings.set(param.name, binding);
      }
    }
  }

  return {
    targetNode: matched.fnNode,
    bindings,
  };
}

/**
 * Analyzes route module AST for createHead presence and hoistable loader calls.
 */
export function analyzeRouteModule(
  code: string,
  filePath: string,
  projectRoot?: string,
  aliases?: PathAliasConfig,
  inheritedContext?: InheritedModuleContext,
): RouteModuleAnalysis {
  let hasHead = false;
  let hoistedLoaders: HoistedLoaderAnalysis[] = [];
  const relativeImports: string[] = [];
  const propagatedCalls: PropagatedCallSite[] = [];
  const seenLoaders = new Set<string>();
  const importBindings = new Map<string, { source: string; importedName: string }>();
  const rootScope: SymbolScopeState = {
    destructuredParams: new Map<string, string>(),
    symbolicBindings: new Map<string, SymbolicBinding>(),
  };

  const ast = parseModuleAst(code, filePath);
  const inheritedSeed = registerInheritedParameters(ast, inheritedContext);

  const isTrackableNonServer = (src: string): boolean =>
    (projectRoot
      ? isLocalOrAliasedImport(src, projectRoot, aliases)
      : src.startsWith('.') || src.startsWith('@/')) && !/\.server(?:\.|$)/.test(src);

  if (inheritedContext) {
    const targetName =
      inheritedContext.jsxProps?.targetName ?? inheritedContext.hookCall?.targetName;
    for (const stmt of ast.program?.body ?? []) {
      if (
        stmt.type === 'ExportNamedDeclaration' &&
        typeof stmt.source?.value === 'string' &&
        isTrackableNonServer(stmt.source.value)
      ) {
        for (const spec of stmt.specifiers ?? []) {
          const exportedName =
            spec.exported?.type === 'Identifier' ? spec.exported.name : spec.exported?.value;
          const localImported =
            spec.local?.type === 'Identifier' ? spec.local.name : spec.local?.value;
          if (exportedName && localImported && exportedName === targetName) {
            if (inheritedContext.jsxProps) {
              propagatedCalls.push({
                kind: 'jsx',
                localName: localImported,
                importSource: stmt.source.value,
                importedName: localImported,
                props: inheritedContext.jsxProps.props,
              });
            } else if (inheritedContext.hookCall) {
              propagatedCalls.push({
                kind: 'hook',
                localName: localImported,
                importSource: stmt.source.value,
                importedName: localImported,
                args: inheritedContext.hookCall.args,
              });
            }
          }
        }
      } else if (
        stmt.type === 'ExportAllDeclaration' &&
        typeof stmt.source?.value === 'string' &&
        isTrackableNonServer(stmt.source.value) &&
        targetName
      ) {
        if (inheritedContext.jsxProps) {
          propagatedCalls.push({
            kind: 'jsx',
            localName: targetName,
            importSource: stmt.source.value,
            importedName: targetName,
            props: inheritedContext.jsxProps.props,
          });
        } else if (inheritedContext.hookCall) {
          propagatedCalls.push({
            kind: 'hook',
            localName: targetName,
            importSource: stmt.source.value,
            importedName: targetName,
            args: inheritedContext.hookCall.args,
          });
        }
      }
    }
  }

  walkScopedAst(ast, rootScope, inheritedSeed, (node, { destructuredParams, symbolicBindings }) => {
    if (
      node.type === 'ImportDeclaration' &&
      node.importKind !== 'type' &&
      typeof node.source?.value === 'string'
    ) {
      const src: string = node.source.value;
      let hasValueSpecifier = false;
      for (const spec of node.specifiers) {
        if (spec.importKind === 'type') {
          continue;
        }
        hasValueSpecifier = true;
        if (spec.local?.name) {
          const importedName =
            spec.type === 'ImportDefaultSpecifier'
              ? 'default'
              : spec.type === 'ImportSpecifier' && spec.imported
                ? spec.imported.type === 'Identifier'
                  ? spec.imported.name
                  : spec.imported.value
                : spec.local.name;
          importBindings.set(spec.local.name, { source: src, importedName });
        }
      }
      if ((hasValueSpecifier || node.specifiers.length === 0) && isTrackableNonServer(src)) {
        relativeImports.push(src);
      }
    } else if (
      (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') &&
      node.exportKind !== 'type' &&
      typeof node.source?.value === 'string'
    ) {
      const src: string = node.source.value;
      if (isTrackableNonServer(src)) {
        relativeImports.push(src);
      }
    } else if (
      node.type === 'VariableDeclarator' &&
      node.id?.type === 'ObjectPattern' &&
      node.init?.type === 'CallExpression' &&
      node.init.callee?.type === 'Identifier' &&
      node.init.callee.name === 'useParams'
    ) {
      for (const prop of node.id.properties) {
        if (
          prop.type === 'ObjectProperty' &&
          prop.key?.type === 'Identifier' &&
          prop.value?.type === 'Identifier'
        ) {
          destructuredParams.set(prop.value.name, prop.key.name);
          symbolicBindings.set(prop.value.name, { kind: 'param', paramName: prop.key.name });
        }
      }
    } else if (
      node.type === 'VariableDeclarator' &&
      node.id?.type === 'ObjectPattern' &&
      node.init?.type === 'Identifier'
    ) {
      const initName: string = node.init.name;
      for (const prop of node.id.properties ?? []) {
        if (prop.type === 'ObjectProperty' && prop.key) {
          const keyName = prop.key.type === 'Identifier' ? prop.key.name : prop.key.value;
          const valTarget = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
          if (typeof keyName === 'string' && valTarget?.type === 'Identifier') {
            if (initName === 'params') {
              symbolicBindings.set(valTarget.name, { kind: 'param', paramName: keyName });
            } else if (initName === 'searchParams') {
              symbolicBindings.set(valTarget.name, { kind: 'searchParam', paramName: keyName });
            } else {
              const memberBinding = symbolicBindings.get(`${initName}.${keyName}`);
              if (memberBinding) {
                symbolicBindings.set(valTarget.name, memberBinding);
              }
            }
          }
        }
      }
    } else if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) {
      const resolved = resolveExprToSymbolicBinding(
        node.init,
        destructuredParams,
        symbolicBindings,
      );
      if (resolved) {
        symbolicBindings.set(node.id.name, resolved);
      }
    } else if (
      node.type === 'JSXOpeningElement' &&
      node.name?.type === 'JSXIdentifier' &&
      /^[A-Z]/.test(node.name.name)
    ) {
      const binding = importBindings.get(node.name.name);
      if (binding && isTrackableNonServer(binding.source)) {
        const propsMap: Record<string, SymbolicBinding> = {};
        for (const attr of node.attributes ?? []) {
          if (attr.type === 'JSXAttribute' && attr.name?.type === 'JSXIdentifier') {
            if (attr.value === null) {
              propsMap[attr.name.name] = { kind: 'literal', value: true };
            } else if (attr.value?.type === 'StringLiteral') {
              propsMap[attr.name.name] = { kind: 'literal', value: attr.value.value };
            } else if (attr.value?.type === 'JSXExpressionContainer') {
              const resolved = resolveExprToSymbolicBinding(
                attr.value.expression,
                destructuredParams,
                symbolicBindings,
              );
              if (resolved) {
                propsMap[attr.name.name] = resolved;
              }
            }
          }
        }
        if (Object.keys(propsMap).length > 0) {
          propagatedCalls.push({
            kind: 'jsx',
            localName: node.name.name,
            importSource: binding.source,
            importedName: binding.importedName,
            props: propsMap,
          });
        }
      }
    }

    if (node.type === 'CallExpression') {
      const callee = node.callee;
      if (callee.type === 'Identifier' && /^use[A-Z]/.test(callee.name)) {
        const hookBinding = importBindings.get(callee.name);
        if (hookBinding && isTrackableNonServer(hookBinding.source)) {
          const argsList: Array<SymbolicBinding | null> = (node.arguments ?? []).map(
            // biome-ignore lint/suspicious/noExplicitAny: AST argument node
            (arg: any) => resolveExprToSymbolicBinding(arg, destructuredParams, symbolicBindings),
          );
          if (argsList.some((a) => a !== null)) {
            propagatedCalls.push({
              kind: 'hook',
              localName: callee.name,
              importSource: hookBinding.source,
              importedName: hookBinding.importedName,
              args: argsList,
            });
          }
        }
      }
      if (callee.type === 'Identifier' && callee.name === 'createHead') {
        hasHead = true;
        if (node.arguments.length === 2 && node.arguments[0]?.type === 'Identifier') {
          const headLoaderName: string = node.arguments[0].name;
          const parsed: HoistedLoaderAnalysis = {
            loaderName: headLoaderName,
            argsSource: 'params',
          };
          const sig = hoistedLoaderSignature(parsed);
          if (!seenLoaders.has(sig)) {
            seenLoaders.add(sig);
            hoistedLoaders.push(parsed);
          }
        } else if (node.arguments.length === 3 && node.arguments[0]?.type === 'Identifier') {
          const headLoaderName: string = node.arguments[0].name;
          const getArgsFn = node.arguments[1];
          // biome-ignore lint/suspicious/noExplicitAny: AST expression node
          let extractedArgsNode: any = null;
          if (
            getArgsFn?.type === 'ArrowFunctionExpression' ||
            getArgsFn?.type === 'FunctionExpression'
          ) {
            if (
              getArgsFn.body?.type === 'ObjectExpression' ||
              getArgsFn.body?.type === 'Identifier'
            ) {
              extractedArgsNode = getArgsFn.body;
            } else if (
              getArgsFn.body?.type === 'BlockStatement' &&
              Array.isArray(getArgsFn.body.body)
            ) {
              const ret = getArgsFn.body.body.find(
                // biome-ignore lint/suspicious/noExplicitAny: AST statement node
                (stmt: any) => stmt.type === 'ReturnStatement',
              );
              if (ret?.argument) {
                extractedArgsNode = ret.argument;
              }
            }
          }
          const parsed = parseHoistableArgsNode(
            extractedArgsNode,
            headLoaderName,
            destructuredParams,
            symbolicBindings,
          );
          if (parsed) {
            const sig = hoistedLoaderSignature(parsed);
            if (!seenLoaders.has(sig)) {
              seenLoaders.add(sig);
              hoistedLoaders.push(parsed);
            }
          }
        }
      }

      let loaderName: string | null = null;
      let loaderArgsNode = node.arguments[0];
      if (
        callee.type === 'Identifier' &&
        (callee.name === 'useLoaderData' || callee.name === 'useCache') &&
        node.arguments[0]?.type === 'Identifier'
      ) {
        loaderName = node.arguments[0].name;
        loaderArgsNode = node.arguments[1];
      } else if (
        callee.type === 'MemberExpression' &&
        callee.property.type === 'Identifier' &&
        callee.property.name === 'read' &&
        callee.object.type === 'Identifier'
      ) {
        loaderName = callee.object.name;
      }

      if (loaderName) {
        const parsed = parseHoistableArgsNode(
          loaderArgsNode,
          loaderName,
          destructuredParams,
          symbolicBindings,
        );
        if (parsed) {
          const sig = hoistedLoaderSignature(parsed);
          if (!seenLoaders.has(sig)) {
            seenLoaders.add(sig);
            hoistedLoaders.push(parsed);
          }
        }
      }
    }
  });

  if (projectRoot) {
    const absFilePath = resolve(projectRoot, filePath);
    const verifiedLoaders: HoistedLoaderAnalysis[] = [];
    for (const l of hoistedLoaders) {
      const binding = importBindings.get(l.loaderName);
      if (binding) {
        if (!isLocalOrAliasedImport(binding.source, projectRoot, aliases)) {
          continue;
        }
        const targetFile = resolveModuleFilePath(projectRoot, filePath, binding.source, aliases);
        if (!targetFile) {
          continue;
        }
        const meta = resolveExportedLoaderMetadata(
          projectRoot,
          filePath,
          binding.source,
          binding.importedName,
          new Set<string>(),
          aliases,
        );
        if (!meta) {
          continue;
        }
        l.loaderId = meta.loaderId;
        l.scope = meta.scope;
        l.staleTime = meta.staleTime;
        l.gcTime = meta.gcTime;
        l.revalidateOnFocus = meta.revalidateOnFocus;
        verifiedLoaders.push(l);
      } else {
        const meta = findLocalServerLoaderMeta(ast, l.loaderName, absFilePath, projectRoot);
        if (meta) {
          l.loaderId = meta.loaderId;
          l.scope = meta.scope;
          l.staleTime = meta.staleTime;
          l.gcTime = meta.gcTime;
          l.revalidateOnFocus = meta.revalidateOnFocus;
          verifiedLoaders.push(l);
        }
      }
    }
    hoistedLoaders = verifiedLoaders;
  }

  const componentName = resolveComponentName(ast, filePath);

  return {
    hasHead,
    hoistedLoaders,
    relativeImports,
    componentName,
    propagatedCalls,
  };
}

/**
 * Extracts a lightweight meta chunk containing only the exported head definition and its dependencies.
 */
export function extractHeadModule(code: string, filePath = 'head.tsx'): string {
  const ast = parseModuleAst(code, filePath);

  // biome-ignore lint/suspicious/noExplicitAny: AST node
  let headExportNode: any = null;
  // biome-ignore lint/suspicious/noExplicitAny: AST node
  const importNodes: any[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: AST node
  const topDecls: Array<{ node: any; names: Set<string>; included: boolean }> = [];

  for (const stmt of ast.program.body) {
    if (stmt.type === 'ImportDeclaration') {
      importNodes.push(stmt);
      continue;
    }

    if (
      stmt.type === 'ExportNamedDeclaration' &&
      stmt.declaration?.type === 'VariableDeclaration'
    ) {
      let containsHead = false;
      const names = new Set<string>();
      for (const decl of stmt.declaration.declarations) {
        if (decl.id?.type === 'Identifier') {
          if (decl.id.name === 'head') {
            headExportNode = stmt;
            containsHead = true;
          } else {
            names.add(decl.id.name);
          }
        }
      }
      if (!containsHead && names.size > 0) {
        topDecls.push({ node: stmt, names, included: false });
      }
    } else if (
      stmt.type === 'ExportNamedDeclaration' &&
      (stmt.declaration?.type === 'FunctionDeclaration' ||
        stmt.declaration?.type === 'ClassDeclaration') &&
      stmt.declaration.id?.type === 'Identifier' &&
      stmt.declaration.id.name !== 'head'
    ) {
      topDecls.push({
        node: stmt,
        names: new Set([stmt.declaration.id.name]),
        included: false,
      });
    } else if (
      stmt.type === 'ExportNamedDeclaration' &&
      !stmt.declaration &&
      Array.isArray(stmt.specifiers)
    ) {
      const hasHeadSpec = stmt.specifiers.some(
        // biome-ignore lint/suspicious/noExplicitAny: AST specifier
        (sp: any) =>
          sp.type === 'ExportSpecifier' &&
          ((sp.exported?.type === 'Identifier' && sp.exported.name === 'head') ||
            sp.exported?.value === 'head'),
      );
      if (hasHeadSpec) {
        headExportNode = stmt;
      }
    }

    if (stmt.type === 'VariableDeclaration') {
      const names = new Set<string>();
      for (const decl of stmt.declarations) {
        if (decl.id?.type === 'Identifier') {
          names.add(decl.id.name);
        }
      }
      if (names.size > 0) {
        topDecls.push({ node: stmt, names, included: false });
      }
    } else if (
      (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') &&
      stmt.id?.type === 'Identifier'
    ) {
      topDecls.push({ node: stmt, names: new Set([stmt.id.name]), included: false });
    }
  }

  if (!headExportNode) {
    return 'export const head = undefined;\n';
  }

  const usedIdentifiers = new Set<string>();
  const collectIds = (rootNode: unknown): void => {
    walkAst(rootNode, (node) => {
      if (node.type === 'Identifier') {
        usedIdentifiers.add(node.name);
      }
    });
  };
  collectIds(headExportNode);

  let changed = true;
  while (changed) {
    changed = false;
    for (const decl of topDecls) {
      if (decl.included) continue;
      for (const name of decl.names) {
        if (usedIdentifiers.has(name)) {
          decl.included = true;
          collectIds(decl.node);
          changed = true;
          break;
        }
      }
    }
  }

  const retainedImports: string[] = [];
  for (const imp of importNodes) {
    const hasUsedSpecifier = imp.specifiers.some(
      // biome-ignore lint/suspicious/noExplicitAny: AST specifier
      (spec: any) => spec.local?.name && usedIdentifiers.has(spec.local.name),
    );
    if (hasUsedSpecifier && typeof imp.start === 'number' && typeof imp.end === 'number') {
      retainedImports.push(code.slice(imp.start, imp.end));
    }
  }

  const retainedDecls: string[] = [];
  for (const decl of topDecls) {
    if (decl.included && typeof decl.node.start === 'number' && typeof decl.node.end === 'number') {
      retainedDecls.push(code.slice(decl.node.start, decl.node.end));
    }
  }

  const headDeclCode =
    typeof headExportNode.start === 'number' && typeof headExportNode.end === 'number'
      ? code.slice(headExportNode.start, headExportNode.end)
      : 'export const head = undefined;';

  const parts = [retainedImports.join('\n'), retainedDecls.join('\n'), headDeclCode].filter(
    Boolean,
  );

  return `${parts.join('\n\n')}\n`;
}

export interface ManifestRouteEntry extends RouteRecord {
  pattern: string;
  hasHead: boolean;
  headChunk?: string;
  componentChunks: string[];
  hoistedLoaders: HoistedLoaderAnalysis[];
  chunks?: string[];
  layoutChunks?: string[];
}

/** Compiled API route entry stored in the compiler RouteManifest. */
export interface ManifestApiRouteEntry extends ApiRouteRecord {
  pattern: string;
}

/** Matched compiler API route entry with decoded URL parameters. */
export interface ApiRouteMatchResult {
  route: ManifestApiRouteEntry;
  params: Record<string, string>;
}

export interface RouteManifest {
  version: 1;
  routes: ManifestRouteEntry[];
  apiRoutes?: ManifestApiRouteEntry[];
  middlewareFile?: string;
  rootLayoutFile?: string;
  rootNotFoundFile?: string;
  rootErrorFile?: string;
}

export interface RouteMatchResult {
  route: ManifestRouteEntry;
  params: Record<string, string>;
}

function escapeRegexSegment(segment: string): string {
  return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function pathToRegex(path: string, paramNames: string[]): string {
  if (path === '/') {
    return '^/?$';
  }

  const segments = path.split('/').filter(Boolean);
  let regexBody = '';
  for (const segment of segments) {
    if (
      segment.startsWith('*') &&
      segment.endsWith('?') &&
      paramNames.includes(segment.slice(1, -1))
    ) {
      regexBody += '(?:/(.+?))?';
    } else if (segment.startsWith('*') && paramNames.includes(segment.slice(1))) {
      regexBody += '/(.+?)';
    } else if (segment.startsWith(':') && paramNames.includes(segment.slice(1))) {
      regexBody += '/([^/]+)';
    } else {
      regexBody += `/${escapeRegexSegment(segment)}`;
    }
  }

  if (!regexBody.startsWith('/')) {
    return `^/?${regexBody}/?$`;
  }
  return `^${regexBody}/?$`;
}

const RESOLVE_CANDIDATE_EXTS = [
  '',
  '.tsx',
  '.ts',
  '.jsx',
  '.js',
  '/index.tsx',
  '/index.ts',
  '/index.jsx',
  '/index.js',
];

function resolveStaticImportPath(
  projectRoot: string,
  fromRelPath: string,
  importSource: string,
  aliases?: PathAliasConfig,
): string | null {
  const fromDir = dirname(join(projectRoot, fromRelPath));
  const aliasedTarget = applyPathAlias(importSource, projectRoot, aliases);
  const baseTarget = aliasedTarget ?? resolve(fromDir, importSource);

  for (const ext of RESOLVE_CANDIDATE_EXTS) {
    const candidate = `${baseTarget}${ext}`;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      const rel = normalizeRelativePath(projectRoot, candidate);
      if (!/\.server\.(?:ts|tsx|js|jsx)$/.test(rel)) {
        return rel;
      }
      return null;
    }
  }
  return null;
}

/**
 * Generates full RouteManifest object by scanning app/ and analyzing AST.
 */
export function generateRouteManifest(
  appDir: string,
  projectRoot: string,
  aliases?: PathAliasConfig,
): RouteManifest {
  const routes = scanRouteTree(appDir, projectRoot);
  const moduleCache = new Map<string, RouteModuleAnalysis>();

  function getModuleAnalysis(
    relPath: string,
    inheritedContext?: InheritedModuleContext,
  ): RouteModuleAnalysis {
    const cacheKey = inheritedContext ? `${relPath}::${canonicalJson(inheritedContext)}` : relPath;
    const cached = moduleCache.get(cacheKey);
    if (cached) {
      return cached;
    }
    const fullPath = join(projectRoot, relPath);
    if (existsSync(fullPath)) {
      const code = readFileSync(fullPath, 'utf8');
      const analysis = analyzeRouteModule(code, relPath, projectRoot, aliases, inheritedContext);
      moduleCache.set(cacheKey, analysis);
      return analysis;
    }
    const empty: RouteModuleAnalysis = { hasHead: false, hoistedLoaders: [], relativeImports: [] };
    moduleCache.set(cacheKey, empty);
    return empty;
  }

  const MAX_SYMBOLIC_DEPTH = 3;

  function analyzeImportTree(entryRelPath: string): {
    hasHead: boolean;
    hoistedLoaders: HoistedLoaderAnalysis[];
    chunks: string[];
  } {
    const visited = new Set<string>();
    const combinedLoaders: HoistedLoaderAnalysis[] = [];
    const collectedChunks: string[] = [];
    let rootHasHead = false;

    function visit(
      relPath: string,
      isEntry: boolean,
      depth: number,
      inheritedContext?: InheritedModuleContext,
    ): void {
      const visitKey = inheritedContext
        ? `${relPath}::${canonicalJson(inheritedContext)}`
        : relPath;
      if (visited.has(visitKey)) {
        return;
      }
      visited.add(visitKey);
      const analysis = getModuleAnalysis(relPath, inheritedContext);
      if (isEntry && analysis.hasHead) {
        rootHasHead = true;
      }
      if (analysis.componentName && !collectedChunks.includes(analysis.componentName)) {
        collectedChunks.push(analysis.componentName);
      }
      combinedLoaders.push(...analysis.hoistedLoaders);

      if (depth < MAX_SYMBOLIC_DEPTH) {
        for (const call of analysis.propagatedCalls ?? []) {
          const resolvedTarget = resolveStaticImportPath(
            projectRoot,
            relPath,
            call.importSource,
            aliases,
          );
          if (resolvedTarget) {
            const nextContext: InheritedModuleContext =
              call.kind === 'jsx' && call.props
                ? { jsxProps: { targetName: call.importedName, props: call.props } }
                : { hookCall: { targetName: call.importedName, args: call.args ?? [] } };
            visit(resolvedTarget, false, depth + 1, nextContext);
          }
        }
      }

      for (const imp of analysis.relativeImports ?? []) {
        const resolvedRel = resolveStaticImportPath(projectRoot, relPath, imp, aliases);
        if (resolvedRel) {
          visit(resolvedRel, false, depth + 1);
        }
      }
    }

    visit(entryRelPath, true, 0);
    return {
      hasHead: rootHasHead,
      hoistedLoaders: combinedLoaders,
      chunks: collectedChunks,
    };
  }

  const manifestRoutes: ManifestRouteEntry[] = [];
  const seenRoutePaths = new Map<string, string>();

  for (const route of routes) {
    const existingPage = seenRoutePaths.get(route.path);
    if (existingPage) {
      throw new Error(
        `[reknew] Duplicate route path "${route.path}" defined by "${existingPage}" and "${route.pageFile}".`,
      );
    }
    seenRoutePaths.set(route.path, route.pageFile);
    const pattern = pathToRegex(route.path, route.paramNames);
    const pageAnalysis = analyzeImportTree(route.pageFile);

    let hasHead = pageAnalysis.hasHead;
    let headChunk = pageAnalysis.hasHead ? `${route.pageFile}?reknew-head` : undefined;
    const combinedLoaders = [...pageAnalysis.hoistedLoaders];
    const combinedChunks: string[] = [];
    const layoutChunks: string[] = [];

    for (const layoutRel of route.layoutFiles) {
      const lAnalysis = analyzeImportTree(layoutRel);
      if (lAnalysis.hasHead) {
        hasHead = true;
        if (!headChunk) {
          headChunk = `${layoutRel}?reknew-head`;
        }
      }
      combinedLoaders.push(...lAnalysis.hoistedLoaders);
      for (const chunk of lAnalysis.chunks) {
        if (!layoutChunks.includes(chunk)) {
          layoutChunks.push(chunk);
        }
        if (!combinedChunks.includes(chunk)) {
          combinedChunks.push(chunk);
        }
      }
    }

    for (const chunk of pageAnalysis.chunks) {
      if (!combinedChunks.includes(chunk)) {
        combinedChunks.push(chunk);
      }
    }

    const uniqueLoaders: HoistedLoaderAnalysis[] = [];
    const seenLoaders = new Set<string>();
    for (const l of combinedLoaders) {
      const sig = hoistedLoaderSignature(l);
      if (!seenLoaders.has(sig)) {
        seenLoaders.add(sig);
        uniqueLoaders.push(l);
      }
    }

    manifestRoutes.push({
      ...route,
      pattern,
      hasHead,
      headChunk,
      componentChunks: [...route.layoutFiles, route.pageFile],
      hoistedLoaders: uniqueLoaders,
      chunks: combinedChunks,
      layoutChunks,
    });
  }

  const apiRoutes = scanApiRouteTree(appDir, projectRoot);
  const manifestApiRoutes: ManifestApiRouteEntry[] = [];
  const seenApiPaths = new Map<string, string>();
  for (const apiRoute of apiRoutes) {
    const existingApi = seenApiPaths.get(apiRoute.path);
    if (existingApi) {
      throw new Error(
        `[reknew] Duplicate API route path "${apiRoute.path}" defined by "${existingApi}" and "${apiRoute.routeFile}".`,
      );
    }
    const existingPage = seenRoutePaths.get(apiRoute.path);
    if (existingPage) {
      throw new Error(
        `[reknew] Route path conflict at "${apiRoute.path}": cannot define both page ("${existingPage}") and API route ("${apiRoute.routeFile}").`,
      );
    }
    seenApiPaths.set(apiRoute.path, apiRoute.routeFile);
    manifestApiRoutes.push({
      ...apiRoute,
      pattern: pathToRegex(apiRoute.path, apiRoute.paramNames),
    });
  }

  const middlewareRaw = existsSync(appDir) ? findMatchingFile(appDir, 'middleware') : null;
  const rootLayoutRaw = existsSync(appDir) ? findMatchingFile(appDir, 'layout') : null;
  const rootNotFoundRaw = existsSync(appDir) ? findMatchingFile(appDir, 'not-found') : null;
  const rootErrorRaw = existsSync(appDir) ? findMatchingFile(appDir, 'error') : null;

  return {
    version: 1,
    routes: manifestRoutes,
    apiRoutes: manifestApiRoutes,
    middlewareFile: middlewareRaw ? normalizeRelativePath(projectRoot, middlewareRaw) : undefined,
    rootLayoutFile: rootLayoutRaw ? normalizeRelativePath(projectRoot, rootLayoutRaw) : undefined,
    rootNotFoundFile: rootNotFoundRaw
      ? normalizeRelativePath(projectRoot, rootNotFoundRaw)
      : undefined,
    rootErrorFile: rootErrorRaw ? normalizeRelativePath(projectRoot, rootErrorRaw) : undefined,
  };
}

function tryDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const compiledPatternCache = new Map<string, RegExp>();

function matchPatternEntries<T extends { pattern: string; paramNames: string[] }>(
  entries: readonly T[] | undefined,
  pathname: string,
): { route: T; params: Record<string, string> } | null {
  if (!entries || entries.length === 0) {
    return null;
  }

  const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;

  for (const route of entries) {
    let regex = compiledPatternCache.get(route.pattern);
    if (!regex) {
      regex = new RegExp(route.pattern);
      compiledPatternCache.set(route.pattern, regex);
    }
    const match = regex.exec(normalizedPath);
    if (match) {
      const params: Record<string, string> = {};
      for (let i = 0; i < route.paramNames.length; i++) {
        const paramName = route.paramNames[i];
        const captured = match[i + 1];
        if (paramName && captured !== undefined) {
          params[paramName] = tryDecodeURIComponent(captured);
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

/**
 * Matches a URL pathname against a compiled RouteManifest.
 */
export function matchRoute(manifest: RouteManifest, pathname: string): RouteMatchResult | null {
  return matchPatternEntries(manifest.routes, pathname);
}

/**
 * Matches a URL pathname against compiled API routes in a RouteManifest.
 */
export function matchApiRoute(
  manifest: RouteManifest,
  pathname: string,
): ApiRouteMatchResult | null {
  return matchPatternEntries(manifest.apiRoutes, pathname);
}
