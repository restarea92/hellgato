import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { refreshRelease } from '../apps/site/latest-release.mjs';

const version = '2.10.3';
const tag = `v${version}`;
const releases = 'https://github.com/restarea92/hellgato/releases';
const defaultLink = `${releases}/latest`;
const name = `Hellgato-${version}-Setup.exe`;
const installerUrl = `${releases}/download/${tag}/${name}`;
const installer = { name, state: 'uploaded', browser_download_url: installerUrl };
const latest = { tag_name: tag, draft: false, prerelease: false, assets: [installer] };
const fallbackElements = {
  '[data-release-version]': { textContent: '' },
  '[data-release-installer]': { textContent: 'Download for Windows', href: defaultLink },
  '[data-release-notes]': { href: defaultLink },
};

function pageFixture() {
  const elements = structuredClone(fallbackElements);
  return { elements, document: { querySelector: selector => elements[selector] ?? null } };
}

test('the website links to the canonical uploaded installer for the latest stable Windows release', async t => {
  const { document, elements } = pageFixture();
  const fetchRelease = t.mock.fn(async () => Response.json(latest));
  assert.equal(await refreshRelease(document, fetchRelease), true);
  assert.equal(fetchRelease.mock.calls[0].arguments[0], 'https://api.github.com/repos/restarea92/hellgato/releases/latest');
  assert.deepEqual(elements, {
    '[data-release-version]': { textContent: ` · ${version}` },
    '[data-release-installer]': { textContent: `Download ${version} for Windows`, href: installerUrl },
    '[data-release-notes]': { href: `${releases}/tag/${tag}` },
  });
});

test('invalid releases and API failures leave the default links intact', async () => {
  const cases = [
    ['draft', async () => Response.json({ ...latest, draft: true })],
    ['prerelease', async () => Response.json({ ...latest, prerelease: true })],
    ['npm tag', async () => Response.json({ ...latest, tag_name: `hellgato@${version}` })],
    ['noncanonical version', async () => Response.json({ ...latest, tag_name: 'v02.10.3' })],
    ['no installer', async () => Response.json({ ...latest, assets: [] })],
    ['unuploaded asset', async () => Response.json({ ...latest, assets: [{ ...installer, state: 'starter' }] })],
    ['foreign URL', async () => Response.json({ ...latest, assets: [{ ...installer, browser_download_url: 'https://example.invalid/setup.exe' }] })],
    ['HTTP error', async () => new Response(null, { status: 429 })],
    ['invalid JSON', async () => new Response('invalid JSON')],
    ['failed fetch', async () => { throw new Error('GitHub unavailable'); }],
  ];
  for (const [reason, fetchRelease] of cases) {
    const { document, elements } = pageFixture();
    assert.equal(await refreshRelease(document, fetchRelease), false, reason);
    assert.deepEqual(elements, fallbackElements, reason);
  }
});

test('the production site build ships the release module and fallback links', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hellgato-site-release-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(new URL('../apps/site/', import.meta.url), directory, {
    recursive: true, filter: source => !['dist', 'node_modules'].includes(basename(source)),
  });
  execFileSync(process.execPath, ['build.mjs'], { cwd: directory });
  const html = await readFile(join(directory, 'dist', 'index.html'), 'utf8');
  assert.match(html, /<script\b[^>]*type="module"[^>]*src="latest-release\.mjs"[^>]*>/);
  assert.match(html, /<span\b[^>]*data-release-version[^>]*>/);
  for (const selector of ['installer', 'notes']) {
    const anchor = html.match(new RegExp(`<a\\b[^>]*data-release-${selector}[^>]*>`))?.[0];
    assert.ok(anchor?.includes(`href="${defaultLink}"`), `Default ${selector} link`);
  }
  assert.equal(await readFile(join(directory, 'dist', 'latest-release.mjs'), 'utf8'),
    await readFile(new URL('../apps/site/latest-release.mjs', import.meta.url), 'utf8'));
});
