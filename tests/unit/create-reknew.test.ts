import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scaffoldProject } from '../../packages/create-reknew/src/index';

describe('create-reknew project scaffolding', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = join(
      tmpdir(),
      `reknew-scaffold-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('generates all ten template files including AGENTS.md with reknew scripts and omits reknew.config.ts', () => {
    scaffoldProject(tempDir, 'my-demo');

    const expectedFiles = [
      'package.json',
      'tsconfig.json',
      'vite.config.ts',
      '.gitignore',
      'AGENTS.md',
      'app/layout.tsx',
      'app/page.tsx',
      'app/not-found.tsx',
      'app/error.tsx',
      'app/api/health/route.ts',
    ];

    for (const relPath of expectedFiles) {
      expect(existsSync(join(tempDir, relPath))).toBe(true);
    }
    expect(existsSync(join(tempDir, 'reknew.config.ts'))).toBe(false);

    const pkg = JSON.parse(readFileSync(join(tempDir, 'package.json'), 'utf8')) as {
      name: string;
      type: string;
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
    };
    expect(pkg.name).toBe('my-demo');
    expect(pkg.type).toBe('module');
    expect(pkg.scripts).toEqual({
      dev: 'reknew dev',
      build: 'reknew build',
      start: 'reknew start',
      typecheck: 'tsc --noEmit',
    });
    expect(pkg.dependencies.reknew).toBe('^0.1.0');
    expect(pkg.dependencies.react).toBe('^19.2.0');

    const tsconfig = JSON.parse(readFileSync(join(tempDir, 'tsconfig.json'), 'utf8')) as {
      compilerOptions: Record<string, unknown>;
      include: string[];
    };
    expect(tsconfig.compilerOptions.strict).toBe(true);
    expect(tsconfig.compilerOptions.noUncheckedIndexedAccess).toBe(true);
    expect(tsconfig.compilerOptions.jsx).toBe('react-jsx');
    expect(tsconfig.include).toContain('.reknew/routes.d.ts');

    expect(readFileSync(join(tempDir, 'vite.config.ts'), 'utf8')).toContain("from 'reknew/vite'");
    const pageTsx = readFileSync(join(tempDir, 'app/page.tsx'), 'utf8');
    expect(pageTsx).toContain('serverLoader');
    expect(pageTsx).toContain('greetingLoader.read()');
    const agentsMd = readFileSync(join(tempDir, 'AGENTS.md'), 'utf8');
    expect(agentsMd).toContain('node_modules/reknew/skills/reknew/SKILL.md');
    expect(agentsMd).toContain('node_modules/reknew/docs/llms-full.txt');
    expect(agentsMd).toContain('useLoaderData');
    expect(readFileSync(join(tempDir, 'app/api/health/route.ts'), 'utf8')).toContain(
      'export function GET',
    );
    const errorTsx = readFileSync(join(tempDir, 'app/error.tsx'), 'utf8');
    expect(errorTsx).toContain('error: unknown');
    expect(errorTsx).toContain('error instanceof Error');
  });

  it('throws and preserves existing files when target directory is non-empty', () => {
    const existingFile = join(tempDir, 'keep.txt');
    writeFileSync(existingFile, 'do-not-overwrite', 'utf8');

    expect(() => scaffoldProject(tempDir, 'existing-app')).toThrow(/not empty/i);
    expect(readFileSync(existingFile, 'utf8')).toBe('do-not-overwrite');
    expect(existsSync(join(tempDir, 'package.json'))).toBe(false);
  });
});
