import { parse } from '@babel/parser';
import MagicString from 'magic-string';
import { xxHash64 } from '../server/etag';
import type { ClientLoaderMeta } from '../types';

export interface TransformServerCodeOptions {
  id: string;
  ssr?: boolean;
}

export interface TransformResult {
  code: string;
  map?: unknown;
}

interface ExtractedLoaderMeta {
  id?: string;
  meta: ClientLoaderMeta;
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
function extractObjectProperties(objectNode: any): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (
    !objectNode ||
    objectNode.type !== 'ObjectExpression' ||
    !Array.isArray(objectNode.properties)
  ) {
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
  if (options.ssr) {
    return { code };
  }

  const ast = parse(code, {
    sourceType: 'module',
    plugins: ['typescript', 'jsx'],
  });

  const s = new MagicString(code);
  let hasTransformedLoader = false;
  let hasTransformedAction = false;
  let importServerLoaderSpecifier: { start: number; end: number; localName: string } | null = null;
  let importServerActionSpecifier: { start: number; end: number; localName: string } | null = null;
  let reknewImportStart = -1;

  walkAst(ast, (node, parent) => {
    if (
      node.type === 'ImportDeclaration' &&
      (node.source.value === 'reknew' || node.source.value === 'reknew/server')
    ) {
      reknewImportStart = node.start;
      for (const specifier of node.specifiers) {
        if (specifier.type === 'ImportSpecifier' && specifier.imported) {
          const importedName =
            specifier.imported.type === 'Identifier'
              ? specifier.imported.name
              : specifier.imported.value;
          if (importedName === 'serverLoader') {
            importServerLoaderSpecifier = {
              start: specifier.start,
              end: specifier.end,
              localName: specifier.local.name,
            };
          } else if (importedName === 'serverAction') {
            importServerActionSpecifier = {
              start: specifier.start,
              end: specifier.end,
              localName: specifier.local.name,
            };
          }
        }
      }
    }

    if (node.type === 'CallExpression') {
      const callee = node.callee;
      const calleeName = callee.type === 'Identifier' ? callee.name : null;

      if (calleeName === (importServerLoaderSpecifier?.localName ?? 'serverLoader')) {
        hasTransformedLoader = true;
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
      } else if (calleeName === (importServerActionSpecifier?.localName ?? 'serverAction')) {
        hasTransformedAction = true;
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

  if (hasTransformedLoader) {
    if (importServerLoaderSpecifier) {
      s.overwrite(
        importServerLoaderSpecifier.start,
        importServerLoaderSpecifier.end,
        '__createLoaderProxy',
      );
    } else if (reknewImportStart !== -1) {
      s.appendLeft(reknewImportStart, "import { __createLoaderProxy } from 'reknew';\n");
    } else {
      s.prepend("import { __createLoaderProxy } from 'reknew';\n");
    }
  }

  if (hasTransformedAction) {
    if (importServerActionSpecifier) {
      s.overwrite(
        importServerActionSpecifier.start,
        importServerActionSpecifier.end,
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
