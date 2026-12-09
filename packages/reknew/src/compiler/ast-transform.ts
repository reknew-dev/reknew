import { parse } from '@babel/parser';
import MagicString from 'magic-string';
import { xxHash64 } from '../server/etag';
import {
  collectTopLevelConsts,
  extractLoaderMeta,
  extractObjectProperties,
  hasIdProperty,
  unwrapTsExpression,
  validateStaticOptionsObject,
} from './loader-meta-ast';

export interface TransformServerCodeOptions {
  id: string;
  ssr?: boolean;
  projectRoot?: string;
}

export interface SourceMapLike {
  version: number;
  sources: string[];
  names: string[];
  mappings: string;
  file?: string;
  sourceRoot?: string;
  sourcesContent?: (string | null)[];
  toString(): string;
  toUrl(): string;
}

export interface TransformResult {
  code: string;
  map?: SourceMapLike | null;
}

interface ImportSpecifierInfo {
  start: number;
  end: number;
  localName: string;
}

interface ImportDeclarationInfo {
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node
  node: any;
  source: string;
  start: number;
  end: number;
  specifiers: ImportSpecifierInfo[];
}

// biome-ignore lint/suspicious/noExplicitAny: generic AST traversal helper
function walkAst(node: any, visitor: (node: any, parent: any) => void, parent?: any): void {
  if (!node || typeof node !== 'object') {
    return;
  }
  visitor(node, parent);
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
          walkAst(item, visitor, node);
        }
      }
    } else if (val && typeof val === 'object' && typeof val.type === 'string') {
      walkAst(val, visitor, node);
    }
  }
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
function collectPatternBindingNodes(patternNode: any, bindingNodes: Set<object>): void {
  if (!patternNode || typeof patternNode !== 'object') {
    return;
  }
  switch (patternNode.type) {
    case 'Identifier':
      bindingNodes.add(patternNode);
      break;
    case 'ObjectPattern':
      if (Array.isArray(patternNode.properties)) {
        for (const prop of patternNode.properties) {
          if (prop.type === 'ObjectProperty') {
            if (prop.key === prop.value) {
              bindingNodes.add(prop.key);
            }
            collectPatternBindingNodes(prop.value, bindingNodes);
          } else if (prop.type === 'RestElement') {
            collectPatternBindingNodes(prop.argument, bindingNodes);
          }
        }
      }
      break;
    case 'ArrayPattern':
      if (Array.isArray(patternNode.elements)) {
        for (const el of patternNode.elements) {
          collectPatternBindingNodes(el, bindingNodes);
        }
      }
      break;
    case 'AssignmentPattern':
      collectPatternBindingNodes(patternNode.left, bindingNodes);
      break;
    case 'RestElement':
      collectPatternBindingNodes(patternNode.argument, bindingNodes);
      break;
  }
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
function isVariableReference(node: any, parent: any, bindingNodes: Set<object>): boolean {
  if (bindingNodes.has(node)) {
    return false;
  }
  if (!parent) {
    return true;
  }
  const pt = parent.type;
  if (
    pt === 'ImportSpecifier' ||
    pt === 'ImportDefaultSpecifier' ||
    pt === 'ImportNamespaceSpecifier' ||
    pt === 'ImportDeclaration'
  ) {
    return false;
  }
  if (pt === 'VariableDeclarator' && parent.id === node) {
    return false;
  }
  if (
    (pt === 'FunctionDeclaration' ||
      pt === 'FunctionExpression' ||
      pt === 'ArrowFunctionExpression') &&
    (parent.id === node || (Array.isArray(parent.params) && parent.params.includes(node)))
  ) {
    return false;
  }
  if (pt === 'ClassDeclaration' && parent.id === node) {
    return false;
  }
  if (pt === 'CatchClause' && parent.param === node) {
    return false;
  }
  if (pt === 'RestElement' && parent.argument === node) {
    return false;
  }
  if (pt === 'AssignmentPattern' && parent.left === node) {
    return false;
  }
  if (pt === 'MemberExpression' && parent.property === node && !parent.computed) {
    return false;
  }
  if (pt === 'OptionalMemberExpression' && parent.property === node && !parent.computed) {
    return false;
  }
  if (pt === 'ObjectProperty' && parent.key === node && !parent.computed && !parent.shorthand) {
    return false;
  }
  if (
    (pt === 'ObjectMethod' ||
      pt === 'ClassMethod' ||
      pt === 'ClassProperty' ||
      pt === 'ClassAccessorProperty') &&
    parent.key === node &&
    !parent.computed
  ) {
    return false;
  }
  if (
    (pt === 'LabeledStatement' || pt === 'BreakStatement' || pt === 'ContinueStatement') &&
    parent.label === node
  ) {
    return false;
  }
  if (pt === 'ExportSpecifier' && parent.exported === node && parent.local !== node) {
    return false;
  }
  if (
    (pt === 'TSAsExpression' ||
      pt === 'TSSatisfiesExpression' ||
      pt === 'TSNonNullExpression' ||
      pt === 'TSTypeAssertion' ||
      pt === 'TSInstantiationExpression') &&
    parent.expression === node
  ) {
    return true;
  }
  if (pt === 'TSEnumMember' && parent.initializer === node) {
    return true;
  }
  if (typeof pt === 'string' && pt.startsWith('TS')) {
    return false;
  }
  return true;
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
function extractDeclaredNames(patternNode: any, names: Set<string>): void {
  if (!patternNode || typeof patternNode !== 'object') {
    return;
  }
  switch (patternNode.type) {
    case 'Identifier':
      if (typeof patternNode.name === 'string') {
        names.add(patternNode.name);
      }
      break;
    case 'ObjectPattern':
      if (Array.isArray(patternNode.properties)) {
        for (const prop of patternNode.properties) {
          if (prop.type === 'ObjectProperty') {
            extractDeclaredNames(prop.value, names);
          } else if (prop.type === 'RestElement') {
            extractDeclaredNames(prop.argument, names);
          }
        }
      }
      break;
    case 'ArrayPattern':
      if (Array.isArray(patternNode.elements)) {
        for (const elem of patternNode.elements) {
          extractDeclaredNames(elem, names);
        }
      }
      break;
    case 'AssignmentPattern':
      extractDeclaredNames(patternNode.left, names);
      break;
    case 'RestElement':
      extractDeclaredNames(patternNode.argument, names);
      break;
  }
}

function isInsideRanges(
  start: number,
  end: number,
  ranges: ReadonlyArray<{ start: number; end: number }>,
): boolean {
  for (const range of ranges) {
    if (start >= range.start && end <= range.end) {
      return true;
    }
  }
  return false;
}

function removeStatementRange(s: MagicString, code: string, start: number, end: number): void {
  let removeEnd = end;
  if (code[removeEnd] === '\r' && code[removeEnd + 1] === '\n') {
    removeEnd += 2;
  } else if (code[removeEnd] === '\n') {
    removeEnd += 1;
  }
  s.remove(start, removeEnd);
}

const IS_SERVER_FILE_RE = /\.server(?:\.[cm]?[jt]sx?)?$/i;

interface DirectReknewBinding {
  kind: 'loader' | 'action' | 'tag';
  localName: string;
  source: 'reknew' | 'reknew/server';
  start: number;
  end: number;
}

interface NamespaceReknewBinding {
  localName: string;
  source: 'reknew' | 'reknew/server';
  start: number;
  end: number;
}

function collectReknewBindings(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  ast: any,
): {
  directBindings: Map<string, DirectReknewBinding>;
  namespaceBindings: Map<string, NamespaceReknewBinding>;
} {
  const directBindings = new Map<string, DirectReknewBinding>();
  const namespaceBindings = new Map<string, NamespaceReknewBinding>();
  if (!Array.isArray(ast?.program?.body)) {
    return { directBindings, namespaceBindings };
  }
  for (const stmt of ast.program.body) {
    if (
      stmt.type === 'ImportDeclaration' &&
      (stmt.source?.value === 'reknew' || stmt.source?.value === 'reknew/server')
    ) {
      const source = stmt.source.value as 'reknew' | 'reknew/server';
      for (const specifier of stmt.specifiers) {
        if (specifier.type === 'ImportSpecifier' && specifier.imported && specifier.local) {
          const importedName =
            specifier.imported.type === 'Identifier'
              ? specifier.imported.name
              : specifier.imported.value;
          if (
            importedName === 'serverLoader' ||
            importedName === 'serverAction' ||
            importedName === 'createTag'
          ) {
            directBindings.set(specifier.local.name, {
              kind:
                importedName === 'serverLoader'
                  ? 'loader'
                  : importedName === 'serverAction'
                    ? 'action'
                    : 'tag',
              localName: specifier.local.name,
              source,
              start: specifier.start,
              end: specifier.end,
            });
          }
        } else if (specifier.type === 'ImportNamespaceSpecifier' && specifier.local) {
          namespaceBindings.set(specifier.local.name, {
            localName: specifier.local.name,
            source,
            start: specifier.start,
            end: specifier.end,
          });
        }
      }
    }
  }
  return { directBindings, namespaceBindings };
}

function walkAstWithScope(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  node: any,
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  parent: any,
  shadowed: Set<string>,
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  visitor: (node: any, parent: any, shadowed: Set<string>) => boolean | undefined,
): void {
  if (!node || typeof node !== 'object') {
    return;
  }

  let nextShadowed = shadowed;
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    const localNames = new Set<string>(shadowed);
    if (node.type === 'FunctionExpression' && node.id?.type === 'Identifier') {
      localNames.add(node.id.name);
    }
    if (Array.isArray(node.params)) {
      for (const param of node.params) {
        extractDeclaredNames(param, localNames);
      }
    }
    if (node.body?.type === 'BlockStatement' && Array.isArray(node.body.body)) {
      for (const stmt of node.body.body) {
        if (stmt.type === 'VariableDeclaration') {
          for (const dec of stmt.declarations) {
            extractDeclaredNames(dec.id, localNames);
          }
        } else if (
          (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') &&
          stmt.id?.type === 'Identifier'
        ) {
          localNames.add(stmt.id.name);
        }
      }
    }
    nextShadowed = localNames;
  } else if (node.type === 'ClassExpression' && node.id?.type === 'Identifier') {
    const localNames = new Set<string>(shadowed);
    localNames.add(node.id.name);
    nextShadowed = localNames;
  } else if (node.type === 'BlockStatement' && parent?.type !== 'Program') {
    const localNames = new Set<string>(shadowed);
    if (Array.isArray(node.body)) {
      for (const stmt of node.body) {
        if (stmt.type === 'VariableDeclaration' && stmt.kind !== 'var') {
          for (const dec of stmt.declarations) {
            extractDeclaredNames(dec.id, localNames);
          }
        } else if (
          (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') &&
          stmt.id?.type === 'Identifier'
        ) {
          localNames.add(stmt.id.name);
        }
      }
    }
    nextShadowed = localNames;
  } else if (node.type === 'CatchClause' && node.param) {
    const localNames = new Set<string>(shadowed);
    extractDeclaredNames(node.param, localNames);
    nextShadowed = localNames;
  } else if (
    (node.type === 'ForOfStatement' || node.type === 'ForInStatement') &&
    node.left?.type === 'VariableDeclaration'
  ) {
    const localNames = new Set<string>(shadowed);
    for (const dec of node.left.declarations) {
      extractDeclaredNames(dec.id, localNames);
    }
    nextShadowed = localNames;
  } else if (
    node.type === 'ForStatement' &&
    node.init?.type === 'VariableDeclaration' &&
    node.init.kind !== 'var'
  ) {
    const localNames = new Set<string>(shadowed);
    for (const dec of node.init.declarations) {
      extractDeclaredNames(dec.id, localNames);
    }
    nextShadowed = localNames;
  }

  const shouldRecurse = visitor(node, parent, nextShadowed);
  if (shouldRecurse === false) {
    return;
  }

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
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item === 'object' && typeof item.type === 'string') {
          walkAstWithScope(item, node, nextShadowed, visitor);
        }
      }
    } else if (child && typeof child === 'object' && typeof child.type === 'string') {
      walkAstWithScope(child, node, nextShadowed, visitor);
    }
  }
}

function resolveReknewCall(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  callNode: any,
  directBindings: Map<string, DirectReknewBinding>,
  namespaceBindings: Map<string, NamespaceReknewBinding>,
  shadowed: Set<string>,
): {
  kind: 'loader' | 'action' | 'tag';
  source: 'reknew' | 'reknew/server';
  isNamespace: boolean;
} | null {
  if (!Array.isArray(callNode.arguments) || callNode.arguments.length === 0) {
    return null;
  }
  const callee = callNode.callee;
  if (callee?.type === 'Identifier' && !shadowed.has(callee.name)) {
    const direct = directBindings.get(callee.name);
    if (direct) {
      return { kind: direct.kind, source: direct.source, isNamespace: false };
    }
  }
  if (
    callee?.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object?.type === 'Identifier' &&
    callee.property?.type === 'Identifier' &&
    !shadowed.has(callee.object.name)
  ) {
    const ns = namespaceBindings.get(callee.object.name);
    if (ns) {
      if (callee.property.name === 'serverLoader') {
        return { kind: 'loader', source: ns.source, isNamespace: true };
      }
      if (callee.property.name === 'serverAction') {
        return { kind: 'action', source: ns.source, isNamespace: true };
      }
      if (callee.property.name === 'createTag') {
        return { kind: 'tag', source: ns.source, isNamespace: true };
      }
    }
  }
  return null;
}

function isRpcOrTagExpr(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  expr: any,
  directBindings: Map<string, DirectReknewBinding>,
  namespaceBindings: Map<string, NamespaceReknewBinding>,
  rpcOrTagBindings: Set<string>,
): boolean {
  const unwrapped = unwrapTsExpression(expr);
  if (!unwrapped) {
    return false;
  }
  if (unwrapped.type === 'CallExpression') {
    return resolveReknewCall(unwrapped, directBindings, namespaceBindings, new Set()) !== null;
  }
  if (unwrapped.type === 'Identifier') {
    return rpcOrTagBindings.has(unwrapped.name);
  }
  return false;
}

function collectRpcOrTagBindings(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  ast: any,
  directBindings: Map<string, DirectReknewBinding>,
  namespaceBindings: Map<string, NamespaceReknewBinding>,
): Set<string> {
  const rpcOrTagBindings = new Set<string>();
  if (!Array.isArray(ast?.program?.body)) {
    return rpcOrTagBindings;
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const stmt of ast.program.body) {
      const varDecl =
        stmt.type === 'VariableDeclaration'
          ? stmt
          : stmt.type === 'ExportNamedDeclaration' &&
              stmt.declaration?.type === 'VariableDeclaration'
            ? stmt.declaration
            : null;
      if (!varDecl) {
        continue;
      }
      for (const declarator of varDecl.declarations) {
        if (
          declarator.id?.type === 'Identifier' &&
          !rpcOrTagBindings.has(declarator.id.name) &&
          isRpcOrTagExpr(declarator.init, directBindings, namespaceBindings, rpcOrTagBindings)
        ) {
          rpcOrTagBindings.add(declarator.id.name);
          changed = true;
        }
      }
    }
  }
  return rpcOrTagBindings;
}

function getNamedExportName(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  node: any,
): string | null {
  if (!node) {
    return null;
  }
  if (node.type === 'Identifier') {
    return node.name;
  }
  if (node.type === 'StringLiteral') {
    return node.value;
  }
  return null;
}

/**
 * Extracts export names from a server module that are allowed in client imports
 * (type-only exports plus serverLoader, serverAction, and createTag bindings).
 */
export function getAllowedServerModuleExports(code: string, cleanId: string): Set<string> {
  const allowed = new Set<string>();
  const ast = parseModuleAst(code, cleanId);
  const { directBindings, namespaceBindings } = collectReknewBindings(ast);
  const rpcOrTagBindings = collectRpcOrTagBindings(ast, directBindings, namespaceBindings);

  if (!Array.isArray(ast?.program?.body)) {
    return allowed;
  }

  for (const stmt of ast.program.body) {
    if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.exportKind === 'type') {
        if (stmt.declaration?.id?.type === 'Identifier') {
          allowed.add(stmt.declaration.id.name);
        } else if (Array.isArray(stmt.specifiers)) {
          for (const spec of stmt.specifiers) {
            const name = getNamedExportName(spec.exported);
            if (name) {
              allowed.add(name);
            }
          }
        }
        continue;
      }
      if (stmt.declaration) {
        if (
          stmt.declaration.type === 'TSTypeAliasDeclaration' ||
          stmt.declaration.type === 'TSInterfaceDeclaration'
        ) {
          if (stmt.declaration.id?.type === 'Identifier') {
            allowed.add(stmt.declaration.id.name);
          }
          continue;
        }
        if (stmt.declaration.type === 'VariableDeclaration') {
          for (const declarator of stmt.declaration.declarations) {
            if (
              declarator.id?.type === 'Identifier' &&
              (rpcOrTagBindings.has(declarator.id.name) ||
                isRpcOrTagExpr(
                  declarator.init,
                  directBindings,
                  namespaceBindings,
                  rpcOrTagBindings,
                ))
            ) {
              allowed.add(declarator.id.name);
            }
          }
        }
        continue;
      }
      if (Array.isArray(stmt.specifiers)) {
        for (const spec of stmt.specifiers) {
          const exportedName = getNamedExportName(spec.exported);
          if (!exportedName) {
            continue;
          }
          if (
            spec.exportKind === 'type' ||
            (!stmt.source &&
              spec.local?.type === 'Identifier' &&
              rpcOrTagBindings.has(spec.local.name))
          ) {
            allowed.add(exportedName);
          }
        }
      }
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      if (isRpcOrTagExpr(stmt.declaration, directBindings, namespaceBindings, rpcOrTagBindings)) {
        allowed.add('default');
      }
    }
  }

  return allowed;
}

function removeDeclaratorListItems(
  s: MagicString,
  declarators: Array<{ start: number; end: number; removed: boolean }>,
): void {
  const firstKeptIdx = declarators.findIndex((d) => !d.removed);
  const firstDecl = declarators[0];
  const firstKept = firstKeptIdx >= 0 ? declarators[firstKeptIdx] : undefined;
  if (firstKeptIdx > 0 && firstDecl && firstKept) {
    s.remove(firstDecl.start, firstKept.start);
  }
  for (let i = firstKeptIdx + 1; i < declarators.length; i++) {
    const prev = declarators[i - 1];
    const curr = declarators[i];
    if (curr?.removed && prev) {
      s.remove(prev.end, curr.end);
    }
  }
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
function extractCallVarName(node: any, parent: any, fallback: string): string {
  if (parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier') {
    return parent.id.name;
  }
  if (parent?.type === 'ObjectProperty' && parent.value === node && parent.key) {
    if (parent.key.type === 'Identifier') {
      return parent.key.name;
    }
    if (parent.key.type === 'StringLiteral') {
      return parent.key.value;
    }
  }
  if (parent?.type === 'ExportDefaultDeclaration') {
    return 'default';
  }
  return fallback;
}

function allocateDeterministicId(
  prefix: 'loader' | 'action',
  varName: string,
  cleanId: string,
  usedIds: Map<string, number>,
): string {
  const deterministicHash = xxHash64(`${cleanId}:${varName}`).slice(0, 8);
  const baseId = `${prefix}_${varName}_${deterministicHash}`;
  const count = usedIds.get(baseId) ?? 0;
  usedIds.set(baseId, count + 1);
  return count === 0 ? baseId : `${baseId}_${count}`;
}

function isServerSideEffectImport(source: string): boolean {
  return /\.server(?:\.[cm]?[jt]sx?)?$/i.test(source);
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
export function parseModuleAst(code: string, cleanId: string): any {
  const isTsWithoutJsx = /\.(?:ts|mts|cts)$/i.test(cleanId);
  if (!isTsWithoutJsx) {
    return parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'] });
  }
  try {
    return parse(code, { sourceType: 'module', plugins: ['typescript'] });
  } catch {
    return parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'] });
  }
}

function collectCandidateReferences(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  node: any,
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  parent: any,
  bindingNodes: Set<object>,
  shadowed: Set<string>,
  out: Array<{ name: string; start: number; end: number }>,
): void {
  if (!node || typeof node !== 'object') {
    return;
  }

  let nextShadowed = shadowed;
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    const localNames = new Set<string>(shadowed);
    if (node.type === 'FunctionExpression' && node.id?.type === 'Identifier') {
      localNames.add(node.id.name);
    }
    if (Array.isArray(node.params)) {
      for (const param of node.params) {
        extractDeclaredNames(param, localNames);
      }
    }
    if (node.body?.type === 'BlockStatement' && Array.isArray(node.body.body)) {
      for (const stmt of node.body.body) {
        if (stmt.type === 'VariableDeclaration') {
          for (const dec of stmt.declarations) {
            extractDeclaredNames(dec.id, localNames);
          }
        } else if (
          (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') &&
          stmt.id?.type === 'Identifier'
        ) {
          localNames.add(stmt.id.name);
        }
      }
    }
    nextShadowed = localNames;
  } else if (node.type === 'ClassExpression' && node.id?.type === 'Identifier') {
    const localNames = new Set<string>(shadowed);
    localNames.add(node.id.name);
    nextShadowed = localNames;
  } else if (node.type === 'BlockStatement' && parent?.type !== 'Program') {
    const localNames = new Set<string>(shadowed);
    if (Array.isArray(node.body)) {
      for (const stmt of node.body) {
        if (stmt.type === 'VariableDeclaration' && stmt.kind !== 'var') {
          for (const dec of stmt.declarations) {
            extractDeclaredNames(dec.id, localNames);
          }
        } else if (
          (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') &&
          stmt.id?.type === 'Identifier'
        ) {
          localNames.add(stmt.id.name);
        }
      }
    }
    nextShadowed = localNames;
  } else if (node.type === 'CatchClause' && node.param) {
    const localNames = new Set<string>(shadowed);
    extractDeclaredNames(node.param, localNames);
    nextShadowed = localNames;
  } else if (
    (node.type === 'ForOfStatement' || node.type === 'ForInStatement') &&
    node.left?.type === 'VariableDeclaration'
  ) {
    const localNames = new Set<string>(shadowed);
    for (const dec of node.left.declarations) {
      extractDeclaredNames(dec.id, localNames);
    }
    nextShadowed = localNames;
  } else if (
    node.type === 'ForStatement' &&
    node.init?.type === 'VariableDeclaration' &&
    node.init.kind !== 'var'
  ) {
    const localNames = new Set<string>(shadowed);
    for (const dec of node.init.declarations) {
      extractDeclaredNames(dec.id, localNames);
    }
    nextShadowed = localNames;
  }

  if (node.type === 'Identifier') {
    if (!nextShadowed.has(node.name) && isVariableReference(node, parent, bindingNodes)) {
      out.push({ name: node.name, start: node.start, end: node.end });
    }
  } else if (node.type === 'JSXIdentifier' && parent) {
    const isComponentTag =
      (parent.type === 'JSXOpeningElement' || parent.type === 'JSXClosingElement') &&
      parent.name === node &&
      !/^[a-z]/.test(node.name);
    const isMemberObject = parent.type === 'JSXMemberExpression' && parent.object === node;
    if ((isComponentTag || isMemberObject) && !nextShadowed.has(node.name)) {
      out.push({ name: node.name, start: node.start, end: node.end });
    }
  }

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
          collectCandidateReferences(item, node, bindingNodes, nextShadowed, out);
        }
      }
    } else if (val && typeof val === 'object' && typeof val.type === 'string') {
      collectCandidateReferences(val, node, bindingNodes, nextShadowed, out);
    }
  }
}

export function normalizeHashFileId(filePath: string, projectRoot?: string): string {
  const cleanPosix = (filePath.split('?')[0] ?? filePath)
    .replace(/\\/g, '/')
    .replace(/^([A-Z]):\//, (_m, d: string) => `${d.toLowerCase()}:/`);
  if (!projectRoot) {
    return cleanPosix;
  }
  const rootPosix = projectRoot
    .replace(/\\/g, '/')
    .replace(/^([A-Z]):\//, (_m, d: string) => `${d.toLowerCase()}:/`)
    .replace(/\/+$/, '');
  if (rootPosix.length > 0 && cleanPosix.startsWith(`${rootPosix}/`)) {
    return cleanPosix.slice(rootPosix.length + 1);
  }
  return cleanPosix;
}

/**
 * Transforms server module code for client builds by replacing serverLoader and serverAction with client proxies.
 */
export function transformServerCode(
  code: string,
  options: TransformServerCodeOptions,
): TransformResult {
  const isSsr = Boolean(options.ssr);
  const cleanId = (options.id.split('?')[0] ?? options.id).replace(/\\/g, '/');
  const hashFileId = normalizeHashFileId(options.id, options.projectRoot);
  const ast = parseModuleAst(code, cleanId);
  const topLevelConsts = collectTopLevelConsts(ast);
  const { directBindings, namespaceBindings } = collectReknewBindings(ast);
  const usedIds = new Map<string, number>();

  const s = new MagicString(code);

  if (isSsr) {
    let hasModifiedSsr = false;

    walkAstWithScope(ast.program, undefined, new Set<string>(), (node, parent, shadowed) => {
      if (node.type === 'CallExpression') {
        const match = resolveReknewCall(node, directBindings, namespaceBindings, shadowed);
        if (match && (match.kind === 'loader' || match.kind === 'action')) {
          const isLoader = match.kind === 'loader';
          const varName = extractCallVarName(node, parent, isLoader ? 'loader' : 'action');
          const deterministicId = allocateDeterministicId(
            isLoader ? 'loader' : 'action',
            varName,
            hashFileId,
            usedIds,
          );

          const secondArg = node.arguments[1];
          const unwrappedSecond = unwrapTsExpression(secondArg);
          if (!secondArg) {
            s.appendRight(node.arguments[0].end, `, { id: ${JSON.stringify(deterministicId)} }`);
            hasModifiedSsr = true;
          } else if (unwrappedSecond?.type === 'ObjectExpression') {
            if (!hasIdProperty(unwrappedSecond)) {
              s.appendRight(unwrappedSecond.start + 1, ` id: ${JSON.stringify(deterministicId)},`);
              hasModifiedSsr = true;
            }
          } else {
            const spreadExpr =
              secondArg.type === 'Identifier'
                ? secondArg.name
                : `(${code.slice(secondArg.start, secondArg.end)})`;
            s.overwrite(
              secondArg.start,
              secondArg.end,
              `{ id: ${JSON.stringify(deterministicId)}, ...${spreadExpr} }`,
            );
            hasModifiedSsr = true;
          }
          return false;
        }
      }
      return undefined;
    });

    if (hasModifiedSsr) {
      return {
        code: s.toString(),
        map: s.generateMap({ hires: true }),
      };
    }

    return { code };
  }

  let hasTransformedLoader = false;
  let hasTransformedAction = false;
  let reknewLoaderDirect: DirectReknewBinding | null = null;
  let reknewActionDirect: DirectReknewBinding | null = null;
  for (const binding of directBindings.values()) {
    if (binding.source === 'reknew') {
      if (binding.kind === 'loader' && !reknewLoaderDirect) {
        reknewLoaderDirect = binding;
      } else if (binding.kind === 'action' && !reknewActionDirect) {
        reknewActionDirect = binding;
      }
    }
  }
  let reknewImportStart = -1;

  const transformedRanges: { start: number; end: number }[] = [];
  const allImports: ImportDeclarationInfo[] = [];
  const candidateReferences: { name: string; start: number; end: number }[] = [];
  const bindingNodes = new Set<object>();

  walkAst(ast, (node) => {
    if (node.type === 'VariableDeclarator' && node.id) {
      collectPatternBindingNodes(node.id, bindingNodes);
    } else if (
      (node.type === 'FunctionDeclaration' ||
        node.type === 'FunctionExpression' ||
        node.type === 'ArrowFunctionExpression') &&
      Array.isArray(node.params)
    ) {
      if (node.type === 'FunctionExpression' && node.id) {
        bindingNodes.add(node.id);
      }
      for (const p of node.params) {
        collectPatternBindingNodes(p, bindingNodes);
      }
    } else if (node.type === 'ClassExpression' && node.id) {
      bindingNodes.add(node.id);
    } else if (node.type === 'CatchClause' && node.param) {
      collectPatternBindingNodes(node.param, bindingNodes);
    } else if (
      (node.type === 'ForOfStatement' || node.type === 'ForInStatement') &&
      node.left?.type === 'VariableDeclaration'
    ) {
      for (const dec of node.left.declarations) {
        collectPatternBindingNodes(dec.id, bindingNodes);
      }
    } else if (node.type === 'ForStatement' && node.init?.type === 'VariableDeclaration') {
      for (const dec of node.init.declarations) {
        collectPatternBindingNodes(dec.id, bindingNodes);
      }
    }
  });

  collectCandidateReferences(
    ast.program,
    undefined,
    bindingNodes,
    new Set<string>(),
    candidateReferences,
  );

  for (const stmt of ast.program.body) {
    if (stmt.type === 'ImportDeclaration') {
      const specifiers: ImportSpecifierInfo[] = [];
      for (const specifier of stmt.specifiers) {
        if (specifier.local && typeof specifier.local.name === 'string') {
          specifiers.push({
            start: specifier.start,
            end: specifier.end,
            localName: specifier.local.name,
          });
        }
      }
      allImports.push({
        node: stmt,
        source: stmt.source.value,
        start: stmt.start,
        end: stmt.end,
        specifiers,
      });
      if (stmt.source.value === 'reknew' && reknewImportStart === -1) {
        reknewImportStart = stmt.start;
      }
    }
  }

  const pendingReplacements: Array<{
    kind: 'loader' | 'action';
    start: number;
    end: number;
    replacement: string;
  }> = [];

  walkAstWithScope(ast.program, undefined, new Set<string>(), (node, parent, shadowed) => {
    if (node.type === 'CallExpression') {
      const match = resolveReknewCall(node, directBindings, namespaceBindings, shadowed);
      if (match?.kind === 'loader') {
        hasTransformedLoader = true;
        transformedRanges.push({ start: node.start, end: node.end });
        const secondArg = node.arguments[1];
        validateStaticOptionsObject(
          secondArg,
          topLevelConsts,
          `serverLoader options in "${cleanId}"`,
        );
        const extracted = extractLoaderMeta(secondArg, topLevelConsts);
        const varName = extractCallVarName(node, parent, 'loader');
        const deterministicId = allocateDeterministicId('loader', varName, hashFileId, usedIds);
        const id = extracted.id ?? deterministicId;
        const replacement = `__createLoaderProxy(${JSON.stringify(id)}, ${JSON.stringify(extracted.meta)})`;
        pendingReplacements.push({
          kind: 'loader',
          start: node.start,
          end: node.end,
          replacement,
        });
        return false;
      }
      if (match?.kind === 'action') {
        hasTransformedAction = true;
        transformedRanges.push({ start: node.start, end: node.end });
        const secondArg = node.arguments[1];
        validateStaticOptionsObject(
          secondArg,
          topLevelConsts,
          `serverAction options in "${cleanId}"`,
        );
        const props = extractObjectProperties(secondArg, topLevelConsts);
        const explicitId = typeof props.id === 'string' ? props.id : undefined;
        const varName = extractCallVarName(node, parent, 'action');
        const deterministicId = allocateDeterministicId('action', varName, hashFileId, usedIds);
        const id = explicitId ?? deterministicId;
        const replacement = `__createActionProxy(${JSON.stringify(id)})`;
        pendingReplacements.push({
          kind: 'action',
          start: node.start,
          end: node.end,
          replacement,
        });
        return false;
      }
    }
    return undefined;
  });

  const excludedRanges = [...transformedRanges];
  const removedExportRanges: Array<{ start: number; end: number }> = [];
  const removedDeclRanges: Array<{ start: number; end: number }> = [];
  let hasStrippedServerExports = false;

  if (!isSsr && IS_SERVER_FILE_RE.test(cleanId)) {
    const rpcOrTagBindings = collectRpcOrTagBindings(ast, directBindings, namespaceBindings);
    for (const stmt of ast.program.body) {
      if (
        typeof stmt.start !== 'number' ||
        typeof stmt.end !== 'number' ||
        (stmt.type !== 'ExportNamedDeclaration' && stmt.type !== 'ExportDefaultDeclaration')
      ) {
        continue;
      }
      if (stmt.type === 'ExportDefaultDeclaration') {
        if (
          !isRpcOrTagExpr(stmt.declaration, directBindings, namespaceBindings, rpcOrTagBindings)
        ) {
          removeStatementRange(s, code, stmt.start, stmt.end);
          excludedRanges.push({ start: stmt.start, end: stmt.end });
          removedExportRanges.push({ start: stmt.start, end: stmt.end });
          hasStrippedServerExports = true;
        }
        continue;
      }
      if (stmt.exportKind === 'type') {
        continue;
      }
      if (stmt.declaration) {
        if (
          stmt.declaration.type === 'TSTypeAliasDeclaration' ||
          stmt.declaration.type === 'TSInterfaceDeclaration'
        ) {
          continue;
        }
        if (stmt.declaration.type === 'VariableDeclaration') {
          const tracked = (
            stmt.declaration.declarations as Array<{
              start: number;
              end: number;
              id?: { type: string; name?: string };
              init?: unknown;
            }>
          ).map((declarator) => {
            const isKept =
              declarator.id?.type === 'Identifier' &&
              typeof declarator.id.name === 'string' &&
              (rpcOrTagBindings.has(declarator.id.name) ||
                isRpcOrTagExpr(
                  declarator.init,
                  directBindings,
                  namespaceBindings,
                  rpcOrTagBindings,
                ));
            return {
              start: declarator.start,
              end: declarator.end,
              removed: !isKept,
            };
          });
          const keptCount = tracked.filter((d) => !d.removed).length;
          if (keptCount === tracked.length) {
            continue;
          }
          if (keptCount === 0) {
            removeStatementRange(s, code, stmt.start, stmt.end);
            excludedRanges.push({ start: stmt.start, end: stmt.end });
            removedExportRanges.push({ start: stmt.start, end: stmt.end });
            hasStrippedServerExports = true;
          } else {
            removeDeclaratorListItems(s, tracked);
            for (const item of tracked) {
              if (item.removed) {
                excludedRanges.push({ start: item.start, end: item.end });
                removedExportRanges.push({ start: item.start, end: item.end });
              }
            }
            hasStrippedServerExports = true;
          }
          continue;
        }
        removeStatementRange(s, code, stmt.start, stmt.end);
        excludedRanges.push({ start: stmt.start, end: stmt.end });
        removedExportRanges.push({ start: stmt.start, end: stmt.end });
        hasStrippedServerExports = true;
        continue;
      }
      if (Array.isArray(stmt.specifiers)) {
        const keptSpecs: Array<{ start: number; end: number }> = [];
        const removedSpecs: Array<{ start: number; end: number }> = [];
        for (const spec of stmt.specifiers) {
          const isKept =
            spec.exportKind === 'type' ||
            (!stmt.source &&
              spec.local?.type === 'Identifier' &&
              rpcOrTagBindings.has(spec.local.name));
          if (isKept) {
            keptSpecs.push(spec);
          } else {
            removedSpecs.push(spec);
          }
        }
        if (removedSpecs.length === 0) {
          continue;
        }
        if (keptSpecs.length === 0) {
          removeStatementRange(s, code, stmt.start, stmt.end);
          excludedRanges.push({ start: stmt.start, end: stmt.end });
          removedExportRanges.push({ start: stmt.start, end: stmt.end });
          hasStrippedServerExports = true;
        } else {
          const firstSpec = stmt.specifiers[0];
          const lastSpec = stmt.specifiers[stmt.specifiers.length - 1];
          if (firstSpec && lastSpec) {
            s.overwrite(
              firstSpec.start,
              lastSpec.end,
              keptSpecs.map((sp) => code.slice(sp.start, sp.end)).join(', '),
            );
          }
          for (const spec of removedSpecs) {
            excludedRanges.push({ start: spec.start, end: spec.end });
            removedExportRanges.push({ start: spec.start, end: spec.end });
          }
          hasStrippedServerExports = true;
        }
      }
    }
  }

  if (hasTransformedLoader || hasTransformedAction || hasStrippedServerExports) {
    interface MultiDeclParent {
      start: number;
      end: number;
      declarators: Array<{ start: number; end: number; removed: boolean }>;
    }
    const multiDeclParents: MultiDeclParent[] = [];
    const topLevelDecls: Array<{
      start: number;
      end: number;
      declaredNames: Set<string>;
      removed: boolean;
      isDeclaratorOnly: boolean;
      parentStmt?: MultiDeclParent;
    }> = [];

    for (const stmt of ast.program.body) {
      if (
        stmt.type === 'VariableDeclaration' &&
        typeof stmt.start === 'number' &&
        typeof stmt.end === 'number'
      ) {
        if (stmt.declarations.length === 1) {
          const declaredNames = new Set<string>();
          extractDeclaredNames(stmt.declarations[0].id, declaredNames);
          if (declaredNames.size > 0) {
            topLevelDecls.push({
              start: stmt.start,
              end: stmt.end,
              declaredNames,
              removed: false,
              isDeclaratorOnly: false,
            });
          }
        } else {
          const parentStmt: MultiDeclParent = {
            start: stmt.start,
            end: stmt.end,
            declarators: [],
          };
          multiDeclParents.push(parentStmt);
          for (const declarator of stmt.declarations) {
            if (typeof declarator.start === 'number' && typeof declarator.end === 'number') {
              const decTrack = { start: declarator.start, end: declarator.end, removed: false };
              parentStmt.declarators.push(decTrack);
              const declaredNames = new Set<string>();
              extractDeclaredNames(declarator.id, declaredNames);
              if (declaredNames.size > 0) {
                topLevelDecls.push({
                  start: declarator.start,
                  end: declarator.end,
                  declaredNames,
                  removed: false,
                  isDeclaratorOnly: true,
                  parentStmt,
                });
              }
            }
          }
        }
      } else if (
        (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') &&
        stmt.id?.type === 'Identifier' &&
        typeof stmt.id.name === 'string' &&
        typeof stmt.start === 'number' &&
        typeof stmt.end === 'number'
      ) {
        topLevelDecls.push({
          start: stmt.start,
          end: stmt.end,
          declaredNames: new Set([stmt.id.name]),
          removed: false,
          isDeclaratorOnly: false,
        });
      }
    }

    const declRanges = topLevelDecls.map((d) => ({ start: d.start, end: d.end }));
    const reachableNames = new Set<string>();
    for (const ref of candidateReferences) {
      if (
        !isInsideRanges(ref.start, ref.end, excludedRanges) &&
        !isInsideRanges(ref.start, ref.end, declRanges)
      ) {
        reachableNames.add(ref.name);
      }
    }

    const reachableDecls = new Set<number>();
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < topLevelDecls.length; i++) {
        if (reachableDecls.has(i)) {
          continue;
        }
        const decl = topLevelDecls[i];
        if (!decl) {
          continue;
        }
        let isReachable = false;
        for (const name of decl.declaredNames) {
          if (reachableNames.has(name)) {
            isReachable = true;
            break;
          }
        }
        if (isReachable) {
          reachableDecls.add(i);
          changed = true;
          for (const ref of candidateReferences) {
            if (
              ref.start >= decl.start &&
              ref.end <= decl.end &&
              !isInsideRanges(ref.start, ref.end, excludedRanges)
            ) {
              reachableNames.add(ref.name);
            }
          }
        }
      }
    }

    for (let i = 0; i < topLevelDecls.length; i++) {
      if (reachableDecls.has(i)) {
        continue;
      }
      const decl = topLevelDecls[i];
      if (!decl) {
        continue;
      }
      decl.removed = true;
      excludedRanges.push({ start: decl.start, end: decl.end });
      removedDeclRanges.push({ start: decl.start, end: decl.end });
      if (decl.isDeclaratorOnly && decl.parentStmt) {
        const target = decl.parentStmt.declarators.find(
          (d) => d.start === decl.start && d.end === decl.end,
        );
        if (target) {
          target.removed = true;
        }
      } else {
        removeStatementRange(s, code, decl.start, decl.end);
      }
    }

    for (const parentStmt of multiDeclParents) {
      const removedAny = parentStmt.declarators.some((d) => d.removed);
      if (!removedAny) {
        continue;
      }
      const remaining = parentStmt.declarators.filter((d) => !d.removed);
      if (remaining.length === 0) {
        removeStatementRange(s, code, parentStmt.start, parentStmt.end);
      } else {
        removeDeclaratorListItems(s, parentStmt.declarators);
      }
    }
  }

  let hasRemainingLoader = false;
  let hasRemainingAction = false;
  for (const rep of pendingReplacements) {
    if (
      isInsideRanges(rep.start, rep.end, removedDeclRanges) ||
      isInsideRanges(rep.start, rep.end, removedExportRanges)
    ) {
      continue;
    }
    s.overwrite(rep.start, rep.end, rep.replacement);
    if (rep.kind === 'loader') {
      hasRemainingLoader = true;
    } else {
      hasRemainingAction = true;
    }
  }

  const outsideReferences = new Set<string>();
  for (const ref of candidateReferences) {
    if (!isInsideRanges(ref.start, ref.end, excludedRanges)) {
      outsideReferences.add(ref.name);
    }
  }

  if (hasTransformedLoader || hasTransformedAction || hasStrippedServerExports) {
    for (const importDecl of allImports) {
      if (importDecl.source === 'reknew' || importDecl.source === 'reknew/server') {
        continue;
      }
      if (importDecl.specifiers.length === 0) {
        if (isServerSideEffectImport(importDecl.source)) {
          removeStatementRange(s, code, importDecl.start, importDecl.end);
        }
        continue;
      }

      const activeSpecifiers = importDecl.specifiers.filter((spec) =>
        outsideReferences.has(spec.localName),
      );

      if (activeSpecifiers.length === 0) {
        removeStatementRange(s, code, importDecl.start, importDecl.end);
      } else if (activeSpecifiers.length < importDecl.specifiers.length) {
        const rawSpecifiers = importDecl.node.specifiers as Array<{
          type: string;
          start: number;
          end: number;
          local: { name: string };
        }>;
        const defaultSpec = rawSpecifiers.find((sp) => sp.type === 'ImportDefaultSpecifier');
        const namedSpecs = rawSpecifiers.filter((sp) => sp.type === 'ImportSpecifier');
        const activeNamed = namedSpecs.filter((sp) => outsideReferences.has(sp.local.name));

        if (defaultSpec && namedSpecs.length > 0 && activeNamed.length === 0) {
          const lastNamedEnd = namedSpecs[namedSpecs.length - 1]?.end;
          const closingBraceIdx = lastNamedEnd !== undefined ? code.indexOf('}', lastNamedEnd) : -1;
          if (closingBraceIdx !== -1) {
            s.remove(defaultSpec.end, closingBraceIdx + 1);
          }
        } else if (namedSpecs.length > 0) {
          const firstNamed = namedSpecs[0];
          const lastNamed = namedSpecs[namedSpecs.length - 1];
          if (firstNamed && lastNamed) {
            const rebuilt = activeNamed.map((sp) => code.slice(sp.start, sp.end)).join(', ');
            s.overwrite(firstNamed.start, lastNamed.end, rebuilt);
          }
          if (defaultSpec && !outsideReferences.has(defaultSpec.local.name)) {
            const firstBrace = code.indexOf('{', defaultSpec.end);
            if (firstBrace !== -1) {
              s.remove(defaultSpec.start, firstBrace);
            }
          }
        }
      }
    }
  }

  for (const importDecl of allImports) {
    if (importDecl.source !== 'reknew/server') {
      continue;
    }
    const rawSpecifiers = importDecl.node.specifiers as Array<{
      type: string;
      start: number;
      end: number;
      local?: { name: string };
      imported?: { type: string; name?: string; value?: string };
    }>;
    if (rawSpecifiers.length === 0) {
      removeStatementRange(s, code, importDecl.start, importDecl.end);
      continue;
    }
    const remainingSpecs: typeof rawSpecifiers = [];
    for (const sp of rawSpecifiers) {
      const importedName =
        sp.type === 'ImportSpecifier' && sp.imported
          ? sp.imported.type === 'Identifier'
            ? sp.imported.name
            : sp.imported.value
          : undefined;
      const localName = sp.local?.name;
      const isTransformedHook =
        (hasTransformedLoader && importedName === 'serverLoader') ||
        (hasTransformedAction && importedName === 'serverAction');
      if (isTransformedHook && !(localName && outsideReferences.has(localName))) {
        continue;
      }
      if (localName && outsideReferences.has(localName)) {
        throw new Error(
          `[reknew] Client code in "${cleanId}" cannot reference "${localName}" imported from "reknew/server".`,
        );
      }
    }
    if (remainingSpecs.length === 0) {
      removeStatementRange(s, code, importDecl.start, importDecl.end);
    }
  }

  for (const binding of directBindings.values()) {
    if (
      binding.kind !== 'tag' &&
      binding.source === 'reknew' &&
      outsideReferences.has(binding.localName)
    ) {
      throw new Error(
        `[reknew] Client code in "${cleanId}" cannot reference "${binding.localName}" imported from "reknew" outside a direct call.`,
      );
    }
  }

  if (hasRemainingLoader) {
    if (reknewLoaderDirect) {
      s.overwrite(reknewLoaderDirect.start, reknewLoaderDirect.end, '__createLoaderProxy');
    } else if (reknewImportStart !== -1) {
      s.appendLeft(reknewImportStart, "import { __createLoaderProxy } from 'reknew';\n");
    } else {
      s.prepend("import { __createLoaderProxy } from 'reknew';\n");
    }
  }

  if (hasRemainingAction) {
    if (reknewActionDirect) {
      s.overwrite(reknewActionDirect.start, reknewActionDirect.end, '__createActionProxy');
    } else if (reknewImportStart !== -1) {
      s.appendLeft(reknewImportStart, "import { __createActionProxy } from 'reknew';\n");
    } else {
      s.prepend("import { __createActionProxy } from 'reknew';\n");
    }
  }

  return {
    code: s.toString(),
    map: s.generateMap({ hires: true }),
  };
}
