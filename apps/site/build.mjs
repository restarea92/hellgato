import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('./', import.meta.url);
const output = new URL('dist/', root);
const values = { REPO_URL: 'https://github.com/restarea92/hellgato' };
const template = await readFile(new URL('index.html', root), 'utf8');
const html = template.replace(/\{\{([A-Z_]+)\}\}/g, (_, key) => {
  if (!(key in values)) throw new Error(`Unknown template value: ${key}`);
  return values[key];
});
await mkdir(output, { recursive: true });
await writeFile(new URL('index.html', output), html);
for (const name of ['style.css', 'assets', 'latest-release.mjs']) {
  await cp(new URL(name, root), new URL(name, output), { recursive: true });
}
console.log(`Built Hellgato website: ${fileURLToPath(output)}`);
