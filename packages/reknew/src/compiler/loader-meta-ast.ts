import type { ClientLoaderMeta } from '../types';

export interface ExtractedLoaderMeta {
  id?: string;
  meta: ClientLoaderMeta;
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
export function unwrapTsExpression(node: any): any {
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
export function extractStaticValue(node: any): unknown {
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
export function collectTopLevelConsts(ast: any): Map<string, any> {
  const consts = new Map<string, unknown>();
  if (!Array.isArray(ast?.program?.body)) {
    return consts;
  }
  for (const stmt of ast.program.body) {
    const varDecl =
      stmt.type === 'VariableDeclaration'
        ? stmt
        : stmt.type === 'ExportNamedDeclaration' && stmt.declaration?.type === 'VariableDeclaration'
          ? stmt.declaration
          : null;
    if (varDecl && varDecl.kind === 'const') {
      for (const dec of varDecl.declarations) {
        if (dec.id?.type === 'Identifier' && dec.init) {
          consts.set(dec.id.name, dec.init);
        }
      }
    }
  }
  return consts;
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
export function resolveOptionsNode(node: any, topLevelConsts?: Map<string, any>): any {
  const unwrapped = unwrapTsExpression(node);
  if (unwrapped?.type === 'Identifier' && topLevelConsts?.has(unwrapped.name)) {
    return unwrapTsExpression(topLevelConsts.get(unwrapped.name));
  }
  return unwrapped;
}

// biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
export function hasIdProperty(objectNode: any, topLevelConsts?: Map<string, any>): boolean {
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

export function validateStaticOptionsObject(
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  optionsNode: any,
  // biome-ignore lint/suspicious/noExplicitAny: Babel AST node inspection
  topLevelConsts: Map<string, any> | undefined,
  contextLabel: string,
): void {
  if (!optionsNode) {
    return;
  }
  const resolved = resolveOptionsNode(optionsNode, topLevelConsts);
  if (resolved?.type !== 'ObjectExpression') {
    throw new Error(
      `[reknew] ${contextLabel} must be an inline object literal or a local top-level const object.`,
    );
  }
  if (!Array.isArray(resolved.properties)) {
    return;
  }
  for (const prop of resolved.properties) {
    if (prop.type === 'SpreadElement') {
      throw new Error(`[reknew] ${contextLabel} cannot contain spread elements.`);
    }
    if (prop.type === 'ObjectProperty' && prop.key) {
      const keyName =
        prop.key.type === 'Identifier'
          ? prop.key.name
          : prop.key.type === 'StringLiteral'
            ? prop.key.value
            : undefined;
      if (
        (keyName === 'id' || keyName === 'scope') &&
        extractStaticValue(prop.value) === undefined
      ) {
        throw new Error(`[reknew] ${contextLabel} option "${keyName}" must be a static literal.`);
      }
    }
  }
}

export function extractObjectProperties(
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

export function extractLoaderMeta(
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
