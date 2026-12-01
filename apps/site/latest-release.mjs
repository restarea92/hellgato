const repository = 'restarea92/hellgato';
const github = `https://github.com/${repository}`;
const latest = `https://api.github.com/repos/${repository}/releases/latest`;

export async function refreshRelease(document, fetchRelease = fetch) {
  try {
    const response = await fetchRelease(latest, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) return false;
    const release = await response.json();
    if (release?.draft !== false || release.prerelease !== false) return false;
    const tag = release.tag_name;
    if (typeof tag !== 'string' || !/^v(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(tag)) return false;
    const version = tag.slice(1);
    const name = `Hellgato-${version}-Setup.exe`;
    const installer = `${github}/releases/download/${tag}/${name}`;
    if (!Array.isArray(release.assets) || !release.assets.some(asset =>
      asset?.name === name && asset.state === 'uploaded' && asset.browser_download_url === installer
    )) return false;

    const label = document.querySelector('[data-release-version]');
    const download = document.querySelector('[data-release-installer]');
    const notes = document.querySelector('[data-release-notes]');
    if (!label || !download || !notes) return false;
    label.textContent = ` · ${version}`;
    download.textContent = `Download ${version} for Windows`;
    download.href = installer;
    notes.href = `${github}/releases/tag/${tag}`;
    return true;
  } catch {
    return false;
  }
}

if (typeof document !== 'undefined') void refreshRelease(document);
