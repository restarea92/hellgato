import ast
from pathlib import Path
import tomllib
import unittest

ROOT = Path(__file__).resolve().parents[1]


class PythonBoundaryTests(unittest.TestCase):
    def test_host_helpers_do_not_import_app_or_device_code(self):
        sources = list((ROOT / 'host-integrations/streamdeck/windows/python/hellgato_host').rglob('*.py'))
        self.assertTrue(sources)
        for source in sources:
            tree = ast.parse(source.read_text(encoding='utf-8'), filename=str(source))
            for node in ast.walk(tree):
                modules = []
                if isinstance(node, ast.Import):
                    modules = [alias.name for alias in node.names]
                elif isinstance(node, ast.ImportFrom) and not node.level and node.module:
                    modules = [node.module]
                elif (isinstance(node, ast.Call) and node.args
                      and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str)
                      and ((isinstance(node.func, ast.Name) and node.func.id == '__import__')
                           or (isinstance(node.func, ast.Attribute) and node.func.attr == 'import_module'))):
                    modules = [node.args[0].value]
                for module in modules:
                    self.assertNotIn(module.split('.')[0], {'app', 'apps', 'StreamDock'},
                                     f'{source.relative_to(ROOT)}:{node.lineno}: forbidden dependency {module}')

    def test_all_registry_artifacts_are_content_pinned(self):
        lock = tomllib.loads((ROOT / 'uv.lock').read_text(encoding='utf-8'))
        for package in lock['package']:
            if 'registry' not in package['source']:
                continue
            self.assertEqual(package['source']['registry'], 'https://pypi.org/simple')
            for artifact in ([package['sdist']] if 'sdist' in package else []) + package.get('wheels', []):
                self.assertRegex(artifact['hash'], r'^sha256:[0-9a-f]{64}$')
