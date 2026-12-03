import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from test_onboarding import installer, config
from onboarding_test_helpers import executable_fixture
from verify_plugin_dist import verify


class StatusTests(unittest.TestCase):
    def test_minimax_status_distinguishes_native_authorization_from_an_enabled_hook(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            ingest = root / 'aivision/minimax-code/ingest.json'
            ingest.parent.mkdir(parents=True)
            scope = {'agent': 'minimax-code', 'product': 'MiniMaxCode', 'space_id': 'space',
                     'agent_uuid': 'agent', 'base_url': 'https://vision.test', 'endpoint': 'https://otlp.test'}
            args = SimpleNamespace(agent='minimax-code', config_dir=str(root), base_url=scope['base_url'],
                                   space_id=scope['space_id'], agent_uuid=scope['agent_uuid'])
            token = {**scope, 'agent_product': scope['product']}
            with patch.object(installer, 'minimax_hook_status', return_value='enabled'), \
                 patch.object(installer, 'request_data', return_value=token) as mint:
                for key, auth in [('space_key', 'requires_agent_grant'), ('agent_credential', 'authorized')]:
                    with self.subTest(credential=key):
                        ingest.write_text(json.dumps({**scope, key: 'test-credential'}))
                        status = installer.installation_status(args)
                        self.assertEqual(status['credential'], 'valid')
                        self.assertEqual(status['native_hook_status'], 'enabled')
                        self.assertEqual(status['native_collection_authorization'], auth)
                        self.assertEqual(installer.MINIMAX_SPACE_KEY_GUIDANCE in status['issues'], key == 'space_key')
                mint.side_effect = installer.ConnectError('revoked')
                self.assertEqual(installer.installation_status(args)['native_collection_authorization'], 'unverified')

    def test_minimax_status_leaves_an_uninitialized_profile_untouched(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            args = SimpleNamespace(agent='minimax-code', config_dir=str(root))
            with patch.object(installer.platform, 'system', return_value='Linux'), \
                 patch.object(installer.shutil, 'which', return_value='mcode'), \
                 patch.object(installer, 'run') as invoke:
                self.assertEqual(installer.installation_status(args)['native_hook_status'], 'not_installed')
                self.assertEqual(list(root.iterdir()), [])
                manifest = root / 'plugins/aivision-minimax/.minimax-plugin/plugin.json'
                manifest.parent.mkdir(parents=True)
                manifest.write_text('{"name":"aivision-minimax"}')
                files = set(root.rglob('*'))
                self.assertEqual(installer.installation_status(args)['native_hook_status'], 'unverified')
                self.assertEqual(set(root.rglob('*')), files)
                invoke.assert_not_called()

    def test_minimax_reads_native_host_json_in_utf8_with_a_windows_code_page(self):
        # Node emits JSON as UTF-8; unrelated local plugins may have localized titles.
        entries = [{'pluginId': 'helper@local', 'installed': True, 'displayName': '代码助手', 'description': '代码助手，让你写代码。'},
                   {'pluginId': 'aivision-minimax@local', 'installed': True, 'enabled': True}]
        encoded = json.dumps({'installed': entries}, ensure_ascii=False).encode('utf-8')
        command = [sys.executable, '-c', f'import sys;sys.stdout.buffer.write({encoded!r})']
        run = subprocess.run

        def windows_locale(argv, **kwargs):
            if kwargs.get('text') and not kwargs.get('encoding'):
                kwargs['encoding'] = 'cp936'
            return run(argv, **kwargs)

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            # A locally imported plugin may exist without any aiv installer receipt.
            manifest = root / 'plugins/imported-observer/.minimax-plugin/plugin.json'
            manifest.parent.mkdir(parents=True)
            manifest.write_text('{"name":"aivision-minimax"}')
            database = root / 'v2/sqlite/runtime-state.sqlite'
            database.parent.mkdir(parents=True)
            database.touch()
            with patch.object(installer.platform, 'system', return_value='Windows'), \
                 patch.object(installer, 'windows_program_on_path', return_value='mcode.cmd'), \
                 patch.object(installer, 'minimax_windows_command', return_value=command), \
                 patch.object(installer.subprocess, 'run', side_effect=windows_locale):
                self.assertEqual(installer.minimax_hook_status(root), 'enabled')
                self.assertEqual(installer.minimax_host_plugin(command, root), entries[1])

    def test_status_checks_scoped_credentials_and_registration_without_writes(self):
        with tempfile.TemporaryDirectory() as temp:
            # Match the installer's canonical paths, including macOS temp-dir symlinks.
            root = Path(temp).resolve()
            managed = root / 'aivision/codex'
            managed.mkdir(parents=True)
            binary = managed / 'cdxhooks'
            self.enterContext(executable_fixture(binary, 'print("cdxhooks test")\n'))
            (managed / 'hook_runtime.py').write_text('runtime')
            saved = {'base_url': 'https://vision.test', 'space_id': 'space', 'agent_uuid': 'uuid', 'agent': 'codex',
                     'product': 'Codex', 'agent_credential': 'aiv-agent-secret'}
            (managed / 'ingest.json').write_text(json.dumps(saved))
            (managed / 'installation.json').write_text(json.dumps({'agent': 'codex', 'installed_path': str(binary), 'version': 'test',
                                                                 'sha256': hashlib.sha256(binary.read_bytes()).hexdigest()}))
            (root / 'config.toml').write_text('[features]\nhooks = true\n')
            command_pieces = ['python', str(managed / 'hook_runtime.py'), '--config', str(managed / 'ingest.json'), '--binary', str(binary)]
            command = subprocess.list2cmdline(command_pieces) if os.name == 'nt' else shlex.join(command_pieces)
            hooks = config.merge_hooks({}, command, 'cdxhooks', ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd'])
            (root / 'hooks.json').write_text(json.dumps(hooks))
            args = SimpleNamespace(agent='codex', config_dir=str(root), base_url='https://vision.test', space_id='space', agent_uuid='uuid')
            before = {p: (p.read_bytes(), p.stat().st_mtime_ns) for p in root.rglob('*') if p.is_file()}
            token = {'space_id': 'space', 'agent_uuid': 'uuid', 'agent_product': 'Codex', 'token': 'short-secret'}
            with patch.object(installer, 'request_data', return_value=token) as request:
                result = installer.installation_status(args)
                self.assertTrue(result['installed'])
                self.assertEqual(result['registration'], 'verified')
                self.assertEqual(result['credential'], 'valid')
                request.assert_called_once_with('https://vision.test/openapi/v1/ingest-tokens', {'agent_uuid': 'uuid'}, {'Authorization': 'Bearer aiv-agent-secret'})
                self.assertNotIn('secret', json.dumps(result))
            self.assertEqual(before, {p: (p.read_bytes(), p.stat().st_mtime_ns) for p in root.rglob('*') if p.is_file()})
            with patch.object(installer, 'request_data', return_value=token), patch.object(installer, 'check_binary_runtime', side_effect=installer.ConnectError('GLIBC_2.34 unavailable')):
                result = installer.installation_status(args)
                self.assertFalse(result['installed'])
                self.assertEqual(result['registration'], 'verified')
                self.assertEqual(result['credential'], 'valid')
                self.assertIn('GLIBC_2.34 unavailable', result['issues'])
            self.assertEqual(before, {p: (p.read_bytes(), p.stat().st_mtime_ns) for p in root.rglob('*') if p.is_file()})
            args.space_id = 'other'
            with patch.object(installer, 'request_data') as request:
                self.assertEqual(installer.installation_status(args)['credential'], 'scope_mismatch')
                request.assert_not_called()
            args.space_id = 'space'
            args.base_url = 'https://other.test'
            with patch.object(installer, 'DEFAULT_BASE_URL', args.base_url), patch.object(installer, 'request_data') as request:
                self.assertEqual(installer.installation_status(args)['credential'], 'scope_mismatch')
                request.assert_not_called()
            args.base_url = 'https://vision.test'
            with patch.object(installer, 'request_data', side_effect=installer.ConnectError('revoked', status=401)):
                self.assertEqual(installer.installation_status(args)['credential'], 'invalid')
            (root / 'config.toml').write_text('[features]\nhooks = false\n')
            with patch.object(installer, 'request_data', return_value=token):
                self.assertEqual(installer.installation_status(args)['registration'], 'missing')
                binary.write_text('damaged')
                self.assertFalse(installer.installation_status(args)['installed'])

    def test_host_directory_environment_is_shared_with_status(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {'CODEX_HOME': temp}):
            args = SimpleNamespace(agent='cdx', config_dir=None, base_url=None, space_id=None, agent_uuid=None)
            result = installer.installation_status(args)
            self.assertEqual(result['config_dir'], str(Path(temp).resolve()))
            self.assertFalse(result['installed'])
            self.assertEqual(list(Path(temp).iterdir()), [])


class ReleaseArtifactTests(unittest.TestCase):
    def test_optional_preview_is_not_required_by_release_verification(self):
        preview = {'key': 'minimax-code', 'package': 'observ-minimax-code', 'preview': True}
        with tempfile.TemporaryDirectory() as temp:
            dist = Path(temp)
            verify(dist, [preview], {('linux-gnu', 'x64')})
            with self.assertRaises(FileNotFoundError):
                verify(dist, [preview], {('linux-gnu', 'x64')}, agents=['minimax-code'])

    def test_missing_architecture_and_corrupt_binary_fail_release_gate(self):
        with tempfile.TemporaryDirectory() as temp:
            dist = Path(temp)
            root = dist / 'codex'
            (root / 'test').mkdir(parents=True)
            header = bytearray(32)
            header[:6] = b'\x7fELF\x02\x01'
            header[18:20] = (62).to_bytes(2, 'little')
            path = root / 'test/cdxhooks-linux-x64'
            path.write_bytes(header)
            item = {'filename': path.name, 'platform': 'linux-gnu', 'arch': 'x64', 'target_filename': 'cdxhooks', 'sha256': hashlib.sha256(header).hexdigest()}
            (root / 'latest.json').write_text(json.dumps({'version': 'test', 'downloads': [item]}))
            catalog = [{'key': 'codex', 'binary': 'cdxhooks'}]
            verify(dist, catalog, {('linux-gnu', 'x64')})
            with self.assertRaisesRegex(ValueError, 'missing release platforms'):
                verify(dist, catalog, {('linux-gnu', 'arm64')})
            path.write_bytes(header + b'changed')
            with self.assertRaisesRegex(ValueError, 'SHA-256 mismatch'):
                verify(dist, catalog, {('linux-gnu', 'x64')})
            item['sha256'] = hashlib.sha256(path.read_bytes()).hexdigest()
            item['arch'] = 'arm64'
            (root / 'latest.json').write_text(json.dumps({'version': 'test', 'downloads': [item]}))
            with self.assertRaisesRegex(ValueError, 'does not match'):
                verify(dist, catalog, {('linux-gnu', 'arm64')})
