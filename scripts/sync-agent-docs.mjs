import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const docsDir = resolve(repoRoot, 'docs');
const pkgDir = resolve(repoRoot, 'packages/reknew');
const pkgDocsDir = resolve(pkgDir, 'docs');
const pkgSkillDir = resolve(pkgDir, 'skills/reknew');

const GUIDE_FILES = [
  'getting-started.md',
  'core-concepts.md',
  'routing-and-api.md',
  'caching-and-security.md',
  'deployment.md',
];

const sections = GUIDE_FILES.map((fileName) =>
  readFileSync(resolve(docsDir, fileName), 'utf8').trim(),
);

const llmsFullContent = `# reknew — Complete Documentation\n\n${sections.join('\n\n---\n\n')}\n`;
writeFileSync(resolve(docsDir, 'llms-full.txt'), llmsFullContent, 'utf8');

rmSync(pkgDocsDir, { recursive: true, force: true });
rmSync(resolve(pkgDir, 'skills'), { recursive: true, force: true });
mkdirSync(pkgDocsDir, { recursive: true });
mkdirSync(pkgSkillDir, { recursive: true });

copyFileSync(resolve(repoRoot, 'llms.txt'), resolve(pkgDocsDir, 'llms.txt'));
copyFileSync(resolve(docsDir, 'llms-full.txt'), resolve(pkgDocsDir, 'llms-full.txt'));
for (const fileName of GUIDE_FILES) {
  copyFileSync(resolve(docsDir, fileName), resolve(pkgDocsDir, fileName));
}
copyFileSync(
  resolve(repoRoot, 'skills/reknew/SKILL.md'),
  resolve(pkgSkillDir, 'SKILL.md'),
);
