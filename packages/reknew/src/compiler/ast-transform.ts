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
  if (typeof pt === 'string' && pt.startsWith('TS')) {
    return false;
  }
  return true;
}

function removeImportSpecifier(
  s: MagicString,
  code: string,
  spec: { start: number; end: number },
): void {
  let forwardIndex = spec.end;
  while (forwardIndex < code.length && /\s/.test(code[forwardIndex] ?? '')) {
    forwardIndex++;
  }
  if (code[forwardIndex] === ',') {
    forwardIndex++;
    while (forwardIndex < code.length && /\s/.test(code[forwardIndex] ?? '')) {
      forwardIndex++;
    }
    s.remove(spec.start, forwardIndex);
    return;
  }

  let backwardIndex = spec.start - 1;
  while (backwardIndex >= 0 && /\s/.test(code[backwardIndex] ?? '')) {
    backwardIndex--;
  }
  if (code[backwardIndex] === ',') {
    s.remove(backwardIndex, spec.end);
    return;
  }

  s.remove(spec.start, spec.end);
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
function extractObjectProperties(objectNode: any): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (objectNode?.type !== 'ObjectExpression' || !Array.isArray(objectNode.properties)) {
    return result;
  }

  for (const prop of objectNode.properties) {
    if (prop.type === 'ObjectProperty' && prop.key) {
      const keyName = prop.key.type === 'Identifier' ? prop.key.name : prop.key.value;
      if (typeof keyName === 'string') {
        if (
          prop.value.type === 'StringLiteral' ||
          prop.value.type === 'NumericLiteral' ||
          prop.value.type === 'BooleanLiteral'
        ) {
          result[keyName] = prop.value.value;
        }
      }
    }
  }
  return result;
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
function extractLoaderMeta(optionsNode: any): ExtractedLoaderMeta {
  const props = extractObjectProperties(optionsNode);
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

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
function parseModuleAst(code: string, cleanId: string): any {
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
  const cleanId = options.id.split('?')[0] ?? options.id;
  const ast = parseModuleAst(code, cleanId);

  const s = new MagicString(code);

  if (isSsr) {
    let hasModifiedSsr = false;
    let ssrLoaderName = 'serverLoader';
    let ssrActionName = 'serverAction';

    walkAst(ast, (node, parent) => {
      if (
        node.type === 'ImportDeclaration' &&
        (node.source.value === 'reknew' || node.source.value === 'reknew/server')
      ) {
        for (const specifier of node.specifiers) {
          if (specifier.type === 'ImportSpecifier' && specifier.imported) {
            const importedName =
              specifier.imported.type === 'Identifier'
                ? specifier.imported.name
                : specifier.imported.value;
            if (importedName === 'serverLoader') {
              ssrLoaderName = specifier.local.name;
            } else if (importedName === 'serverAction') {
              ssrActionName = specifier.local.name;
            }
          }
        }
      }

      if (node.type === 'CallExpression') {
        const callee = node.callee;
        const calleeName = callee.type === 'Identifier' ? callee.name : null;

        if (calleeName === ssrLoaderName || calleeName === ssrActionName) {
          const isLoader = calleeName === ssrLoaderName;
          let varName = isLoader ? 'loader' : 'action';
          if (
            parent &&
            parent.type === 'VariableDeclarator' &&
            parent.id &&
            parent.id.type === 'Identifier'
          ) {
            varName = parent.id.name;
          }

          const deterministicHash = xxHash64(`${cleanId}:${varName}`).slice(0, 8);
          const prefix = isLoader ? 'loader' : 'action';
          const deterministicId = `${prefix}_${varName}_${deterministicHash}`;

          const secondArg = node.arguments[1];
          if (!secondArg) {
            s.appendRight(node.arguments[0].end, `, { id: ${JSON.stringify(deterministicId)} }`);
            hasModifiedSsr = true;
          } else if (secondArg.type === 'ObjectExpression') {
            const props = extractObjectProperties(secondArg);
            if (!props.id) {
              s.appendRight(secondArg.start + 1, ` id: ${JSON.stringify(deterministicId)},`);
              hasModifiedSsr = true;
            }
          }
        }
      }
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
  const serverImports = {
    loaderSpecifier: null as (ImportSpecifierInfo & { source: string }) | null,
    actionSpecifier: null as (ImportSpecifierInfo & { source: string }) | null,
  };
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
      for (const p of node.params) {
        collectPatternBindingNodes(p, bindingNodes);
      }
    } else if (node.type === 'CatchClause' && node.param) {
      collectPatternBindingNodes(node.param, bindingNodes);
    }
  });

  collectCandidateReferences(
    ast.program,
    undefined,
    bindingNodes,
    new Set<string>(),
    candidateReferences,
  );

  walkAst(ast, (node, parent) => {
    if (node.type === 'ImportDeclaration') {
      const specifiers: ImportSpecifierInfo[] = [];
      for (const specifier of node.specifiers) {
        if (specifier.local && typeof specifier.local.name === 'string') {
          specifiers.push({
            start: specifier.start,
            end: specifier.end,
            localName: specifier.local.name,
          });
        }
      }
      allImports.push({
        node,
        source: node.source.value,
        start: node.start,
        end: node.end,
        specifiers,
      });

      if (node.source.value === 'reknew' || node.source.value === 'reknew/server') {
        if (node.source.value === 'reknew') {
          reknewImportStart = node.start;
        }
        for (const specifier of node.specifiers) {
          if (specifier.type === 'ImportSpecifier' && specifier.imported) {
            const importedName =
              specifier.imported.type === 'Identifier'
                ? specifier.imported.name
                : specifier.imported.value;
            if (importedName === 'serverLoader') {
              serverImports.loaderSpecifier = {
                start: specifier.start,
                end: specifier.end,
                localName: specifier.local.name,
                source: node.source.value,
              };
            } else if (importedName === 'serverAction') {
              serverImports.actionSpecifier = {
                start: specifier.start,
                end: specifier.end,
                localName: specifier.local.name,
                source: node.source.value,
              };
            }
          }
        }
      }
    }

    if (node.type === 'CallExpression') {
      const callee = node.callee;
      const calleeName = callee.type === 'Identifier' ? callee.name : null;

      if (calleeName === (serverImports.loaderSpecifier?.localName ?? 'serverLoader')) {
        hasTransformedLoader = true;
        transformedRanges.push({ start: node.start, end: node.end });
        const secondArg = node.arguments[1];
        const extracted = extractLoaderMeta(secondArg);

        let varName = 'loader';
        if (
          parent &&
          parent.type === 'VariableDeclarator' &&
          parent.id &&
          parent.id.type === 'Identifier'
        ) {
          varName = parent.id.name;
        }

        const deterministicHash = xxHash64(`${cleanId}:${varName}`).slice(0, 8);
        const id = extracted.id ?? `loader_${varName}_${deterministicHash}`;
        const replacement = `__createLoaderProxy(${JSON.stringify(id)}, ${JSON.stringify(extracted.meta)})`;

        s.overwrite(node.start, node.end, replacement);
      } else if (calleeName === (serverImports.actionSpecifier?.localName ?? 'serverAction')) {
        hasTransformedAction = true;
        transformedRanges.push({ start: node.start, end: node.end });
        const secondArg = node.arguments[1];
        const props = extractObjectProperties(secondArg);
        const explicitId = typeof props.id === 'string' ? props.id : undefined;

        let varName = 'action';
        if (
          parent &&
          parent.type === 'VariableDeclarator' &&
          parent.id &&
          parent.id.type === 'Identifier'
        ) {
          varName = parent.id.name;
        }

        const deterministicHash = xxHash64(`${cleanId}:${varName}`).slice(0, 8);
        const id = explicitId ?? `action_${varName}_${deterministicHash}`;
        const replacement = `__createActionProxy(${JSON.stringify(id)})`;

        s.overwrite(node.start, node.end, replacement);
      }
    }
  });

  if (hasTransformedLoader || hasTransformedAction) {
    const excludedRanges = [...transformedRanges];
    const topLevelDecls: Array<{
      start: number;
      end: number;
      declaredNames: Set<string>;
      removed: boolean;
      isDeclaratorOnly: boolean;
      parentStmt?: {
        start: number;
        end: number;
        declarators: Array<{ start: number; end: number; removed: boolean }>;
      };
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
          const parentStmt = {
            start: stmt.start,
            end: stmt.end,
            declarators: [] as Array<{ start: number; end: number; removed: boolean }>,
          };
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
            const remaining = decl.parentStmt.declarators.filter((d) => !d.removed);
            if (remaining.length === 0) {
              removeStatementRange(s, code, decl.parentStmt.start, decl.parentStmt.end);
            } else {
              removeImportSpecifier(s, code, { start: decl.start, end: decl.end });
            }
          } else {
            removeStatementRange(s, code, decl.start, decl.end);
          }
          changed = true;
        }
      }
    }

    const outsideReferences = new Set<string>();
    for (const ref of candidateReferences) {
      if (!isInsideRanges(ref.start, ref.end, excludedRanges)) {
        outsideReferences.add(ref.name);
      }
    }

    for (const importDecl of allImports) {
      if (
        importDecl.source === 'reknew' ||
        importDecl.source === 'reknew/server' ||
        importDecl.specifiers.length === 0
      ) {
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
        } else {
          for (const spec of importDecl.specifiers) {
            if (!outsideReferences.has(spec.localName)) {
              removeImportSpecifier(s, code, spec);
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
      imported?: { type: string; name?: string; value?: string };
    }>;
    const serverHookSpecs = rawSpecifiers.filter((sp) => {
      if (sp.type !== 'ImportSpecifier' || !sp.imported) return false;
      const name = sp.imported.type === 'Identifier' ? sp.imported.name : sp.imported.value;
      return (
        (hasTransformedLoader && name === 'serverLoader') ||
        (hasTransformedAction && name === 'serverAction')
      );
    });
    if (serverHookSpecs.length > 0) {
      if (serverHookSpecs.length === rawSpecifiers.length) {
        removeStatementRange(s, code, importDecl.start, importDecl.end);
      } else {
        for (const sp of serverHookSpecs) {
          removeImportSpecifier(s, code, { start: sp.start, end: sp.end });
        }
      }
    }
  }

  if (hasTransformedLoader) {
    if (serverImports.loaderSpecifier && serverImports.loaderSpecifier.source === 'reknew') {
      s.overwrite(
        serverImports.loaderSpecifier.start,
        serverImports.loaderSpecifier.end,
        '__createLoaderProxy',
      );
    } else if (reknewImportStart !== -1) {
      s.appendLeft(reknewImportStart, "import { __createLoaderProxy } from 'reknew';\n");
    } else {
      s.prepend("import { __createLoaderProxy } from 'reknew';\n");
    }
  }

  if (hasTransformedAction) {
    if (serverImports.actionSpecifier && serverImports.actionSpecifier.source === 'reknew') {
      s.overwrite(
        serverImports.actionSpecifier.start,
        serverImports.actionSpecifier.end,
        '__createActionProxy',
      );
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
