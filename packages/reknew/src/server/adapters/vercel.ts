import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import type { VercelAdapterConfig } from '../../types';

function importRuntimePackage<T>(segments: readonly string[]): Promise<T> {
  const specifier = segments.join('/');
  return import(/* @vite-ignore */ specifier) as Promise<T>;
}

/** Options for generating Vercel Build Output API v3 artifacts under `.vercel/output`. */
export interface VercelBuildOutputOptions {
  /** Project root containing `dist/client` and `dist/server`. Default: `process.cwd()`. */
  cwd?: string;
  /** Vercel serverless function configuration overrides. */
  vercelConfig?: VercelAdapterConfig;
  /** Optional dependency tracer hook for testing or custom bundling. */
  traceFiles?: (entries: string[], base: string) => Promise<Iterable<string>>;
  /** Optional base directory used when resolving traced dependency paths. */
  traceBase?: string;
}

function buildVercelEntrySource(nativeCache: boolean): string {
  return [
    "import { readFileSync } from 'node:fs';",
    "import { dirname, join } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    'import {',
    '  createRequestHandler,',
    '  createVercelPlatformAdapter,',
    '  nodeRequestToWebRequest,',
    '  resolveServerRuntimeConfig,',
    '  sendWebResponse,',
    "} from 'reknew/server';",
    "import { config, getActions, getLoaders, manifest } from './entry.js';",
    '',
    'const funcDir = dirname(fileURLToPath(import.meta.url));',
    "const viteManifest = JSON.parse(readFileSync(join(funcDir, 'manifest.json'), 'utf8'));",
    `const defaultNativeCache = ${nativeCache ? 'true' : 'false'};`,
    'const resolved = resolveServerRuntimeConfig({',
    '  ...config,',
    "  mode: 'serverless',",
    '  platform:',
    '    config?.platform ??',
    '    (defaultNativeCache && config?.vercel?.nativeCache !== false',
    '      ? createVercelPlatformAdapter()',
    '      : undefined),',
    '});',
    'const requestHandler = createRequestHandler({',
    '  manifest,',
    '  loaders: getLoaders(),',
    '  actions: getActions(),',
    '  viteManifest,',
    '  ...resolved,',
    '});',
    'const trustProxy = resolved.trustProxy ?? true;',
    '',
    'export default async function handler(req, res) {',
    '  const webRequest = nodeRequestToWebRequest(req, trustProxy);',
    '  const webResponse = await requestHandler(webRequest);',
    "  await sendWebResponse(res, webResponse, req.method ?? 'GET');",
    '}',
    '',
  ].join('\n');
}

function copyTracedFile(srcAbsPath: string, destAbsPath: string): void {
  if (!existsSync(srcAbsPath)) {
    return;
  }
  let realSrc: string;
  try {
    realSrc = realpathSync(srcAbsPath);
  } catch {
    return;
  }
  if (!existsSync(realSrc) || statSync(realSrc).isDirectory()) {
    return;
  }
  mkdirSync(dirname(destAbsPath), { recursive: true });
  copyFileSync(realSrc, destAbsPath);
}

/**
 * Emits Vercel Build Output API v3 directory structure under `.vercel/output`.
 */
export async function emitVercelBuildOutput(options: VercelBuildOutputOptions = {}): Promise<void> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const clientDistDir = join(cwd, 'dist', 'client');
  const serverDistDir = join(cwd, 'dist', 'server');
  const outputDir = join(cwd, '.vercel', 'output');
  const staticDir = join(outputDir, 'static');
  const funcDir = join(outputDir, 'functions', '__reknew.func');

  if (!existsSync(join(serverDistDir, 'entry.js'))) {
    throw new Error('Missing dist/server/entry.js. Run production Vite SSR build first.');
  }

  rmSync(outputDir, { recursive: true, force: true });
  mkdirSync(staticDir, { recursive: true });
  mkdirSync(funcDir, { recursive: true });

  if (existsSync(clientDistDir)) {
    const viteMetaDir = join(clientDistDir, '.vite');
    cpSync(clientDistDir, staticDir, {
      recursive: true,
      filter: (src) => src !== viteMetaDir && !src.startsWith(`${viteMetaDir}${sep}`),
    });

    const viteManifestPath = join(viteMetaDir, 'manifest.json');
    if (existsSync(viteManifestPath)) {
      copyFileSync(viteManifestPath, join(funcDir, 'manifest.json'));
    } else {
      writeFileSync(join(funcDir, 'manifest.json'), '{}', 'utf8');
    }
  } else {
    writeFileSync(join(funcDir, 'manifest.json'), '{}', 'utf8');
  }

  cpSync(serverDistDir, funcDir, { recursive: true });

  writeFileSync(join(funcDir, 'package.json'), JSON.stringify({ type: 'module' }, null, 2), 'utf8');

  const nativeCache = options.vercelConfig?.nativeCache !== false;
  const indexMjsPath = join(funcDir, 'index.mjs');
  writeFileSync(indexMjsPath, buildVercelEntrySource(nativeCache), 'utf8');

  const traceBase = resolve(options.traceBase ?? parse(cwd).root);
  const traceEntries = [indexMjsPath, join(funcDir, 'entry.js')];

  const tracedFiles = options.traceFiles
    ? await options.traceFiles(traceEntries, traceBase)
    : await (async () => {
        const { nodeFileTrace } = await importRuntimePackage<typeof import('@vercel/nft')>([
          '@vercel',
          'nft',
        ]);
        const traced = await nodeFileTrace(traceEntries, { base: traceBase });
        return traced.fileList;
      })();

  const nodeModulesSegment = `${sep}node_modules${sep}`;
  const posixNodeModulesPrefix = 'node_modules/';
  const realFuncDir = existsSync(funcDir) ? realpathSync(funcDir) : funcDir;

  const internalSymlinks: Array<{
    destLinkPath: string;
    destTargetPath: string;
    isDir: boolean;
  }> = [];
  const externalDirAliases: Array<{ realDir: string; destDir: string }> = [];
  const regularFiles: Array<{ raw: string; srcAbs: string }> = [];

  for (const tracedItem of tracedFiles) {
    const normalizedItem = String(tracedItem);
    const srcAbs = isAbsolute(normalizedItem) ? normalizedItem : resolve(traceBase, normalizedItem);
    if (
      srcAbs === funcDir ||
      srcAbs.startsWith(`${funcDir}${sep}`) ||
      srcAbs === realFuncDir ||
      srcAbs.startsWith(`${realFuncDir}${sep}`)
    ) {
      continue;
    }

    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(srcAbs);
    } catch {
      continue;
    }

    if (lst.isSymbolicLink()) {
      let realTarget: string;
      let targetIsDir: boolean;
      try {
        realTarget = realpathSync(srcAbs);
        targetIsDir = statSync(realTarget).isDirectory();
      } catch {
        continue;
      }
      const nmIdx = srcAbs.indexOf(nodeModulesSegment);
      if (nmIdx !== -1) {
        const destLinkPath = join(funcDir, srcAbs.slice(nmIdx + 1));
        const targetNmIdx = realTarget.indexOf(nodeModulesSegment);
        if (targetNmIdx !== -1) {
          const destTargetPath = join(funcDir, realTarget.slice(targetNmIdx + 1));
          internalSymlinks.push({
            destLinkPath,
            destTargetPath,
            isDir: targetIsDir,
          });
        } else if (targetIsDir) {
          externalDirAliases.push({ realDir: realTarget, destDir: destLinkPath });
        } else {
          copyTracedFile(realTarget, destLinkPath);
        }
      }
      continue;
    }

    if (lst.isFile()) {
      regularFiles.push({ raw: normalizedItem, srcAbs });
    }
  }

  externalDirAliases.sort((a, b) => b.realDir.length - a.realDir.length);

  for (const { raw, srcAbs } of regularFiles) {
    let copied = false;
    if (raw.startsWith(posixNodeModulesPrefix) || raw.startsWith('node_modules\\')) {
      copyTracedFile(srcAbs, join(funcDir, raw));
      copied = true;
    } else {
      const nmIndex = srcAbs.indexOf(nodeModulesSegment);
      if (nmIndex !== -1) {
        const relFromNm = srcAbs.slice(nmIndex + 1);
        copyTracedFile(srcAbs, join(funcDir, relFromNm));
        copied = true;
      }
    }

    for (const alias of externalDirAliases) {
      if (srcAbs.startsWith(`${alias.realDir}${sep}`)) {
        copyTracedFile(srcAbs, join(alias.destDir, relative(alias.realDir, srcAbs)));
        copied = true;
      }
    }

    if (!copied && options.traceBase && srcAbs.startsWith(traceBase)) {
      const relPath = relative(traceBase, srcAbs);
      if (relPath && !relPath.startsWith('..') && !isAbsolute(relPath)) {
        copyTracedFile(srcAbs, join(funcDir, relPath));
      }
    }
  }

  for (const { destLinkPath, destTargetPath, isDir } of internalSymlinks) {
    mkdirSync(dirname(destLinkPath), { recursive: true });
    mkdirSync(dirname(destTargetPath), { recursive: true });
    let linkExists = false;
    try {
      lstatSync(destLinkPath);
      linkExists = true;
    } catch {
      linkExists = false;
    }
    if (linkExists) {
      continue;
    }
    const relTarget = relative(dirname(destLinkPath), destTargetPath);
    symlinkSync(
      relTarget,
      destLinkPath,
      isDir ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file',
    );
  }

  const vcConfig: Record<string, unknown> = {
    runtime: options.vercelConfig?.runtime ?? 'nodejs22.x',
    handler: 'index.mjs',
    launcherType: 'Nodejs',
    supportsResponseStreaming: true,
    shouldAddHelpers: false,
    ...(options.vercelConfig?.regions !== undefined
      ? { regions: options.vercelConfig.regions }
      : {}),
    ...(options.vercelConfig?.maxDuration !== undefined
      ? { maxDuration: options.vercelConfig.maxDuration }
      : {}),
    ...(options.vercelConfig?.memory !== undefined ? { memory: options.vercelConfig.memory } : {}),
  };
  writeFileSync(join(funcDir, '.vc-config.json'), JSON.stringify(vcConfig, null, 2), 'utf8');

  const outputConfig = {
    version: 3,
    routes: [
      {
        src: '^/assets/(.*)$',
        headers: { 'cache-control': 'public, max-age=31536000, immutable' },
        continue: true,
      },
      {
        src: '^/sw\\.js$',
        headers: { 'cache-control': 'no-cache, must-revalidate' },
        continue: true,
      },
      { handle: 'filesystem' },
      { src: '/(.*)', dest: '/__reknew' },
    ],
  };
  writeFileSync(join(outputDir, 'config.json'), JSON.stringify(outputConfig, null, 2), 'utf8');
}
