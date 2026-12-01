"""Offline checks for the artifact verifier, runtime metadata and Windows workflows."""

import ast
import importlib.util
import io
import json
from pathlib import Path
import re
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('verify_artifact', ROOT / 'scripts/verify-artifact.py')
verifier = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(verifier)


class ArchiveChecks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        self.root = Path(temp.name); (self.root / 'package.tgz').write_bytes(b'original tarball')
        verifier._VERIFIED_ARCHIVES.clear()

    def verify(self, entries):
        content = io.BytesIO()
        with zipfile.ZipFile(content, 'w') as archive:
            for name, data in entries:
                archive.writestr(name, data)
        data = content.getvalue()
        return verifier.verify_artifact(self.root, 123, verifier.sha256(data), fetch=lambda _: data)

    def test_exact_generic_artifact_passes(self):
        self.verify([('package.tgz', b'original tarball')])

    def test_traversal_absolute_backslash_duplicate_and_tampered_members_fail(self):
        cases = [('../package.tgz', b'original tarball'), ('/package.tgz', b'original tarball'),
                 ('folder\\package.tgz', b'original tarball'), ('package.tgz', b'changed tarball')]
        for entry in cases:
            with self.subTest(entry=entry), self.assertRaises(ValueError): self.verify([entry])
        import warnings
        with warnings.catch_warnings():
            warnings.simplefilter('ignore', UserWarning)
            with self.assertRaisesRegex(ValueError, 'duplicate'):
                self.verify([('package.tgz', b'original tarball')] * 2)

    def test_zip_symlink_and_local_extra_file_fail(self):
        link = zipfile.ZipInfo('package.tgz'); link.create_system = 3; link.external_attr = 0o120777 << 16
        with self.assertRaisesRegex(ValueError, 'unsafe'): self.verify([(link, b'original tarball')])
        (self.root / 'extra.txt').write_text('unexpected')
        with self.assertRaisesRegex(ValueError, 'missing members'): self.verify([('package.tgz', b'original tarball')])

    def test_verification_cache_never_accepts_changed_local_bytes(self):
        self.verify([('package.tgz', b'original tarball')])
        (self.root / 'package.tgz').write_bytes(b'tampered tarball')
        with self.assertRaisesRegex(ValueError, 'differ'): self.verify([('package.tgz', b'original tarball')])


class RuntimeMetadataChecks(unittest.TestCase):
    def test_packaged_and_source_roots_use_identical_runtime_metadata(self):
        source = ast.parse((ROOT / 'apps/stream-dog/python/hellgato_stream_dog/launcher.py').read_text())
        function = next(node for node in source.body if isinstance(node, ast.FunctionDef) and node.name == 'read_release_metadata')
        namespace = {'json': json, 're': re}
        exec(compile(ast.Module(body=[function], type_ignores=[]), '<runtime metadata>', 'exec'), namespace)
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp); (root / 'app').mkdir()
            path = root / 'app/release.json'
            path.write_text('{"version":"0.1.2","channel":"stable"}')
            self.assertEqual(namespace['read_release_metadata'](root)['version'], '0.1.2')
            for data in ({'version': '0.1.1-rc.1', 'channel': 'stable'}, {'version': '0.1.2', 'channel': 'beta'}, {}):
                path.write_text(json.dumps(data))
                with self.assertRaises(ValueError): namespace['read_release_metadata'](root)


class WorkflowContractChecks(unittest.TestCase):
    def test_build_is_read_only_and_checks_application(self):
        text = (ROOT / '.github/workflows/windows-build.yml').read_text()
        self.assertIn('contents: read', text); self.assertNotIn('contents: write', text)
        self.assertNotIn('GH_TOKEN', text)
        for command in ('pnpm run build:npm', 'cargo build --release --locked',
                        './scripts/stream-dog/build-installer.ps1', 'Get-FileHash -LiteralPath $file.FullName',
                        'dist/build-manifest.json'):
            self.assertIn(command, text)
        self.assertIn('if-no-files-found: error', text)
        self.assertIn('windows-installer-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT', text)
        self.assertNotIn('ipc-candidate', text)
        self.assertNotIn('scripts/release-ci.mjs', text)
        self.assertLess(text.index('pnpm run build:npm'), text.index('./scripts/stream-dog/build-installer.ps1'))

    def test_versioning_does_not_publish_packages(self):
        versions = (ROOT / '.github/workflows/versions.yml').read_text()
        self.assertIn('changesets/action/version@', versions)
        self.assertNotIn('draft-windows-release.mjs', versions)
        self.assertIn("steps.status.outputs.has_changesets == 'true'", versions)
        self.assertNotIn('id-token: write', versions)
        windows = (ROOT / '.github/workflows/windows-release.yml').read_text()
        self.assertIn('draft-windows-release.mjs publish', windows)
        self.assertIn('workflow_dispatch:', windows)
        self.assertIn('default: draft', windows)
        self.assertIn('cancel-in-progress: false', windows)
        for path in (ROOT / '.github/workflows').glob('*.yml'):
            source = path.read_text()
            self.assertNotIn('npm-release.mjs publish', source)
            self.assertNotIn('changeset publish', source)
            self.assertNotIn('npm publish', source)
            self.assertNotIn('pull_request_target:', source)
            self.assertNotIn('scripts/release.mjs', source)

    def test_installer_hashes_the_versioned_setup_file(self):
        text = (ROOT / 'scripts/stream-dog/build-installer.ps1').read_text()
        for command in ('packages/windows-release/package.json', 'dist/Hellgato-$Version-Setup.exe',
                        'Get-FileHash -LiteralPath $path -Algorithm SHA256',
                        '"$hash  $([IO.Path]::GetFileName($path))"', "($path+'.sha256')"):
            self.assertIn(command, text)


if __name__ == '__main__':
    unittest.main()
