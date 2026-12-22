import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicWindowsFeeds, verifyPublicWindowsAssets } from '../scripts/dsh030/windows-feeds.mjs';
import { api, fetchCommunity } from './community-data.mjs';
import { syncProjectDocs } from '../scripts/sync-project-docs.mjs';

const source = dirname(fileURLToPath(import.meta.url));
const output = resolve(source, '../dist/website');
// A stale catalog or README must be fixed before publishing either entry point.
await syncProjectDocs({ check: true });
// Only these public assets enter Pages; source, drafts and working files stay out.
const files = [
  'index.html', 'project.css', 'project.js', 'language.js', 'theme-init.js',
  'assets/eduwork.svg', 'assets/eduwork-blue.svg',
  'assets/screenshots/workspace.png', 'assets/screenshots/studio.png', 'assets/screenshots/litellm-models.png',
];
const data = process.argv.includes('--offline')
  ? JSON.parse(await readFile(join(source, 'assets/data/community.json'), 'utf8'))
  : await fetchCommunity();
const channels = JSON.parse(await readFile(join(source, 'windows-channels.json'), 'utf8'));
const feeds = publicWindowsFeeds(channels);
if (!process.argv.includes('--offline')) {
  for (const target of [channels.stable, channels.preview].filter(Boolean)) {
    verifyPublicWindowsAssets(target, await api('releases/tags/v' + target.version));
  }
}
// Fixed build directory under this checkout, never a path supplied by a caller.
if (output !== join(dirname(source), 'dist', 'website')) throw new Error('Unexpected output directory');
await rm(output, { recursive: true, force: true });
for (const file of files) {
  await mkdir(dirname(join(output, file)), { recursive: true });
  await copyFile(join(source, file), join(output, file));
}
for (const [name, manifest] of Object.entries(feeds)) {
  const file = join(output, 'releases-v2', name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(manifest, null, 2) + '\n');
}
await mkdir(join(output, 'assets/data'), { recursive: true });
await writeFile(join(output, 'assets/data/community.json'), JSON.stringify(data, null, 2) + '\n');
await writeFile(join(output, '.nojekyll'), '');
console.log(JSON.stringify({ output, stars: data.stars, release: data.release.tag, fetchedAt: data.fetchedAt }));
