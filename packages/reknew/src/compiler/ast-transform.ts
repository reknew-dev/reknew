import { parse } from '@babel/parser';
import MagicString, { type SourceMap } from 'magic-string';
import { xxHash64 } from '../server/etag';
import type { ClientLoaderMeta } from '../types';

export interface TransformServerCodeOptions {
  id: string;
  ssr?: boolean;
}

export interface TransformResult {
  code: string;
  map?: SourceMap | null;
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
function isVariableReference(node: any, parent: any): boolean {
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
  while (
    forwardIndex < code.length &&
    (code[forwardIndex] === ' ' || code[forwardIndex] === '\t')
  ) {
    forwardIndex++;
  }
  if (code[forwardIndex] === ',') {
    forwardIndex++;
    while (
      forwardIndex < code.length &&
      (code[forwardIndex] === ' ' || code[forwardIndex] === '\t')
    ) {
      forwardIndex++;
    }
    s.remove(spec.start, forwardIndex);
    return;
  }

  let backwardIndex = spec.start - 1;
  while (backwardIndex >= 0 && (code[backwardIndex] === ' ' || code[backwardIndex] === '\t')) {
    backwardIndex--;
  }
  if (code[backwardIndex] === ',') {
    s.remove(backwardIndex, spec.end);
    return;
  }

  s.remove(spec.start, spec.end);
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

/**
 * Transforms server module code for client builds by replacing serverLoader with client proxies.
 */
export function transformServerCode(
  code: string,
  options: TransformServerCodeOptions,
): TransformResult {
  const isSsr = Boolean(options.ssr);

  const ast = parse(code, {
    sourceType: 'module',
    plugins: ['typescript', 'jsx'],
  });

  const s = new MagicString(code);

  if (isSsr) {
    let hasModifiedSsr = false;
    walkAst(ast, (node, parent) => {
      if (node.type === 'CallExpression') {
        const callee = node.callee;
        const calleeName = callee.type === 'Identifier' ? callee.name : null;

        if (calleeName === 'serverLoader' || calleeName === 'serverAction') {
          let varName = calleeName === 'serverLoader' ? 'loader' : 'action';
          if (
            parent &&
            parent.type === 'VariableDeclarator' &&
            parent.id &&
            parent.id.type === 'Identifier'
          ) {
            varName = parent.id.name;
          }

          const deterministicHash = xxHash64(`${options.id}:${varName}`).slice(0, 8);
          const prefix = calleeName === 'serverLoader' ? 'loader' : 'action';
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
    loaderSpecifier: null as ImportSpecifierInfo | null,
    actionSpecifier: null as ImportSpecifierInfo | null,
  };
  let reknewImportStart = -1;

  const transformedRanges: { start: number; end: number }[] = [];
  const allImports: ImportDeclarationInfo[] = [];
  const candidateReferences: { name: string; start: number; end: number }[] = [];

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
        reknewImportStart = node.start;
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
              };
            } else if (importedName === 'serverAction') {
              serverImports.actionSpecifier = {
                start: specifier.start,
                end: specifier.end,
                localName: specifier.local.name,
              };
            }
          }
        }
      }
    }

    if (node.type === 'Identifier') {
      if (isVariableReference(node, parent)) {
        candidateReferences.push({
          name: node.name,
          start: node.start,
          end: node.end,
        });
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

        const deterministicHash = xxHash64(`${options.id}:${varName}`).slice(0, 8);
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

        const deterministicHash = xxHash64(`${options.id}:${varName}`).slice(0, 8);
        const id = explicitId ?? `action_${varName}_${deterministicHash}`;
        const replacement = `__createActionProxy(${JSON.stringify(id)})`;

        s.overwrite(node.start, node.end, replacement);
      }
    }
  });

  if (hasTransformedLoader || hasTransformedAction) {
    const outsideReferences = new Set<string>();
    for (const ref of candidateReferences) {
      let isInsideTransformed = false;
      for (const range of transformedRanges) {
        if (ref.start >= range.start && ref.end <= range.end) {
          isInsideTransformed = true;
          break;
        }
      }
      if (!isInsideTransformed) {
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
        let end = importDecl.end;
        if (code[end] === '\r' && code[end + 1] === '\n') {
          end += 2;
        } else if (code[end] === '\n') {
          end += 1;
        }
        s.remove(importDecl.start, end);
      } else if (activeSpecifiers.length < importDecl.specifiers.length) {
        for (const spec of importDecl.specifiers) {
          if (!outsideReferences.has(spec.localName)) {
            removeImportSpecifier(s, code, spec);
          }
        }
      }
    }
  }

  if (hasTransformedLoader) {
    if (serverImports.loaderSpecifier) {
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
    if (serverImports.actionSpecifier) {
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
