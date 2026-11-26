import { parse } from '@babel/parser';
import MagicString from 'magic-string';
import { xxHash64 } from '../server/etag';
import type { ClientLoaderMeta } from '../types';

export interface TransformServerCodeOptions {
  id: string;
  ssr?: boolean;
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

interface ExtractedLoaderMeta {
  id?: string;
  meta: ClientLoaderMeta;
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

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
function unwrapTsExpression(node: any): any {
  let current = node;
  while (
    current &&
    (current.type === 'TSAsExpression' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'TSNonNullExpression' ||
      current.type === 'ParenthesizedExpression' ||
      current.type === 'TSTypeAssertion')
  ) {
    current = current.expression;
  }
  return current;
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
function extractStaticValue(node: any): unknown {
  const unwrapped = unwrapTsExpression(node);
  if (!unwrapped) {
    return undefined;
  }
  if (
    unwrapped.type === 'StringLiteral' ||
    unwrapped.type === 'NumericLiteral' ||
    unwrapped.type === 'BooleanLiteral'
  ) {
    return unwrapped.value;
  }
  if (
    unwrapped.type === 'TemplateLiteral' &&
    Array.isArray(unwrapped.expressions) &&
    unwrapped.expressions.length === 0 &&
    Array.isArray(unwrapped.quasis) &&
    unwrapped.quasis.length === 1
  ) {
    return unwrapped.quasis[0]?.value?.cooked ?? unwrapped.quasis[0]?.value?.raw;
  }
  return undefined;
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
function collectTopLevelConsts(ast: any): Map<string, any> {
  const consts = new Map<string, unknown>();
  if (!Array.isArray(ast?.program?.body)) {
    return consts;
  }
  for (const stmt of ast.program.body) {
    if (stmt.type === 'VariableDeclaration' && stmt.kind === 'const') {
      for (const dec of stmt.declarations) {
        if (dec.id?.type === 'Identifier' && dec.init) {
          consts.set(dec.id.name, dec.init);
        }
      }
    }
  }
  return consts;
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
function resolveOptionsNode(node: any, topLevelConsts?: Map<string, any>): any {
  const unwrapped = unwrapTsExpression(node);
  if (unwrapped?.type === 'Identifier' && topLevelConsts?.has(unwrapped.name)) {
    return unwrapTsExpression(topLevelConsts.get(unwrapped.name));
  }
  return unwrapped;
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
function hasIdProperty(objectNode: any, topLevelConsts?: Map<string, any>): boolean {
  const resolved = resolveOptionsNode(objectNode, topLevelConsts);
  if (resolved?.type !== 'ObjectExpression' || !Array.isArray(resolved.properties)) {
    return false;
  }
  for (const prop of resolved.properties) {
    if (prop.type === 'ObjectProperty' && prop.key) {
      const keyName =
        prop.key.type === 'Identifier'
          ? prop.key.name
          : prop.key.type === 'StringLiteral'
            ? prop.key.value
            : undefined;
      if (keyName === 'id') {
        return true;
      }
    }
  }
  return false;
}

function extractObjectProperties(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  objectNode: any,
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  topLevelConsts?: Map<string, any>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const resolved = resolveOptionsNode(objectNode, topLevelConsts);
  if (resolved?.type !== 'ObjectExpression' || !Array.isArray(resolved.properties)) {
    return result;
  }

  for (const prop of resolved.properties) {
    if (prop.type === 'ObjectProperty' && prop.key) {
      const keyName =
        prop.key.type === 'Identifier'
          ? prop.key.name
          : prop.key.type === 'StringLiteral'
            ? prop.key.value
            : undefined;
      if (typeof keyName === 'string') {
        const val = extractStaticValue(prop.value);
        if (val !== undefined) {
          result[keyName] = val;
        }
      }
    }
  }
  return result;
}

function extractLoaderMeta(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  optionsNode: any,
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  topLevelConsts?: Map<string, any>,
): ExtractedLoaderMeta {
  const props = extractObjectProperties(optionsNode, topLevelConsts);
  const id = typeof props.id === 'string' ? props.id : undefined;
  const scope = props.scope === 'public' ? 'public' : 'private';
  const staleTime = typeof props.staleTime === 'number' ? props.staleTime : 0;
  const gcTime = typeof props.gcTime === 'number' ? props.gcTime : 300000;
  const revalidateOnFocus =
    typeof props.revalidateOnFocus === 'boolean' ? props.revalidateOnFocus : true;

  return {
    id,
    meta: {
      scope,
      staleTime,
      gcTime,
      revalidateOnFocus,
    },
  };
}

interface DirectReknewBinding {
  kind: 'loader' | 'action';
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
          if (importedName === 'serverLoader' || importedName === 'serverAction') {
            directBindings.set(specifier.local.name, {
              kind: importedName === 'serverLoader' ? 'loader' : 'action',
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
): { kind: 'loader' | 'action'; source: 'reknew' | 'reknew/server'; isNamespace: boolean } | null {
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
    }
  }
  return null;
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

/**
 * Transforms server module code for client builds by replacing serverLoader and serverAction with client proxies.
 */
export function transformServerCode(
  code: string,
  options: TransformServerCodeOptions,
): TransformResult {
  const isSsr = Boolean(options.ssr);
  const cleanId = (options.id.split('?')[0] ?? options.id).replace(/\\/g, '/');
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
        if (match) {
          const isLoader = match.kind === 'loader';
          const varName = extractCallVarName(node, parent, isLoader ? 'loader' : 'action');
          const deterministicId = allocateDeterministicId(
            isLoader ? 'loader' : 'action',
            varName,
            cleanId,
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

  walkAstWithScope(ast.program, undefined, new Set<string>(), (node, parent, shadowed) => {
    if (node.type === 'CallExpression') {
      const match = resolveReknewCall(node, directBindings, namespaceBindings, shadowed);
      if (match?.kind === 'loader') {
        hasTransformedLoader = true;
        transformedRanges.push({ start: node.start, end: node.end });
        const secondArg = node.arguments[1];
        if (
          secondArg &&
          resolveOptionsNode(secondArg, topLevelConsts)?.type !== 'ObjectExpression'
        ) {
          throw new Error(
            `[reknew] serverLoader options in "${cleanId}" must be an inline object literal or a local top-level const object.`,
          );
        }
        const extracted = extractLoaderMeta(secondArg, topLevelConsts);
        const varName = extractCallVarName(node, parent, 'loader');
        const deterministicId = allocateDeterministicId('loader', varName, cleanId, usedIds);
        const id = extracted.id ?? deterministicId;
        const replacement = `__createLoaderProxy(${JSON.stringify(id)}, ${JSON.stringify(extracted.meta)})`;
        s.overwrite(node.start, node.end, replacement);
        return false;
      }
      if (match?.kind === 'action') {
        hasTransformedAction = true;
        transformedRanges.push({ start: node.start, end: node.end });
        const props = extractObjectProperties(node.arguments[1], topLevelConsts);
        const explicitId = typeof props.id === 'string' ? props.id : undefined;
        const varName = extractCallVarName(node, parent, 'action');
        const deterministicId = allocateDeterministicId('action', varName, cleanId, usedIds);
        const id = explicitId ?? deterministicId;
        const replacement = `__createActionProxy(${JSON.stringify(id)})`;
        s.overwrite(node.start, node.end, replacement);
        return false;
      }
    }
    return undefined;
  });

  const excludedRanges = [...transformedRanges];

  if (hasTransformedLoader || hasTransformedAction) {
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

    let changed = true;
    while (changed) {
      changed = false;
      for (const decl of topLevelDecls) {
        if (decl.removed) {
          continue;
        }
        let isReferencedOutside = false;
        for (const ref of candidateReferences) {
          if (ref.start >= decl.start && ref.end <= decl.end) {
            continue;
          }
          if (isInsideRanges(ref.start, ref.end, excludedRanges)) {
            continue;
          }
          if (decl.declaredNames.has(ref.name)) {
            isReferencedOutside = true;
            break;
          }
        }
        if (!isReferencedOutside) {
          decl.removed = true;
          excludedRanges.push({ start: decl.start, end: decl.end });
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
          changed = true;
        }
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
        const firstDec = parentStmt.declarators[0];
        const lastDec = parentStmt.declarators[parentStmt.declarators.length - 1];
        if (firstDec && lastDec) {
          const rebuilt = remaining.map((d) => code.slice(d.start, d.end)).join(', ');
          s.overwrite(firstDec.start, lastDec.end, rebuilt);
        }
      }
    }
  }

  const outsideReferences = new Set<string>();
  for (const ref of candidateReferences) {
    if (!isInsideRanges(ref.start, ref.end, excludedRanges)) {
      outsideReferences.add(ref.name);
    }
  }

  if (hasTransformedLoader || hasTransformedAction) {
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

  if (hasTransformedLoader) {
    if (reknewLoaderDirect) {
      s.overwrite(reknewLoaderDirect.start, reknewLoaderDirect.end, '__createLoaderProxy');
    } else if (reknewImportStart !== -1) {
      s.appendLeft(reknewImportStart, "import { __createLoaderProxy } from 'reknew';\n");
    } else {
      s.prepend("import { __createLoaderProxy } from 'reknew';\n");
    }
  }

  if (hasTransformedAction) {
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
