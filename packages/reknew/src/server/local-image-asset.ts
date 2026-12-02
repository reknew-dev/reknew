import { realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import type { ImageHandlerOptions } from './handlers/image-handler';

const IMAGE_MIME_TYPES: Record<string, string> = {
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

/** Creates a traversal-safe local asset loader scoped to a root directory for `/_reknew/image`. */
export function createLocalImageAssetLoader(
  rootDir: string,
): NonNullable<ImageHandlerOptions['loadLocalAsset']> {
  const resolvedRoot = resolve(rootDir);

  return async (pathname: string) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }

    if (!decoded.startsWith('/') || decoded.includes('\0') || decoded.includes('\\')) {
      return null;
    }

    const segments = decoded.slice(1).split('/');
    for (const seg of segments) {
      if (seg === '' || seg === '.' || seg === '..' || seg.startsWith('.')) {
        return null;
      }
    }

    const candidatePath = resolve(resolvedRoot, decoded.slice(1));
    const rel = relative(resolvedRoot, candidatePath);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      return null;
    }

    try {
      const realRoot = realpathSync(resolvedRoot);
      const realCandidate = realpathSync(candidatePath);
      const realRel = relative(realRoot, realCandidate);
      if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
        return null;
      }
      const stats = statSync(realCandidate);
      if (!stats.isFile()) {
        return null;
      }
      const buffer = await readFile(realCandidate);
      const ext = extname(realCandidate).toLowerCase();
      return {
        bytes: new Uint8Array(buffer),
        contentType: IMAGE_MIME_TYPES[ext] ?? 'application/octet-stream',
      };
    } catch {
      return null;
    }
  };
}
