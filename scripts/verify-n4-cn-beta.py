from hashlib import sha256
from pathlib import Path
import json
import sys

root, dist = map(Path, sys.argv[1:3])
run_id, attempt = map(int, sys.argv[3:5])
assert sorted(path.name for path in dist.iterdir()) == [
    'Hellgato-0.6.0-beta.1-Setup.exe',
    'Hellgato-0.6.0-beta.1-Setup.exe.sha256',
    'build-manifest.json',
]
installer = 'Hellgato-0.6.0-beta.1-Setup.exe'
checksum = installer + '.sha256'
manifest = json.loads((dist / 'build-manifest.json').read_text(encoding='utf-8-sig'))
expected = {
    'schemaVersion': 1, 'repository': 'restarea92/hellgato',
    'component': 'windows', 'version': '0.6.0-beta.1',
    'channel': 'beta', 'tag': 'v0.6.0-beta.1',
    'releaseSha': 'f56f7dfad6f9c1938dcf9f7bf79612eb05ef782f',
    'build': {'runId': run_id, 'runAttempt': attempt},
}
assert all(manifest.get(key) == value for key, value in expected.items()), manifest
digest = lambda path: sha256(path.read_bytes()).hexdigest()
assert sorted(item['name'] for item in manifest['files']) == [installer, checksum]
for item in manifest['files']:
    path = dist / item['name']
    assert path.stat().st_size == item['size']
    assert digest(path) == item['sha256']
inputs = {'packages/windows-release/package.json', 'app/release.json', 'installer/version.iss', 'docs/releases/0.6.0-beta.1.md'}
assert set(manifest['sources']) == inputs
assert all(digest(root / path) == manifest['sources'][path] for path in inputs)
exe_hash = digest(dist / installer)
assert (dist / checksum).read_text(encoding='utf-8-sig').split() == [exe_hash, installer]
with (dist / installer).open('rb') as f:
    assert f.read(2) == b'MZ'
print(exe_hash, installer)
