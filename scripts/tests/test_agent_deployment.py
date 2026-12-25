"""Read-only deployment guard tests, using real local HTTP responses only."""
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

REPO = Path(__file__).resolve().parents[2]
CHECKER = REPO / 'scripts/check-agent-deployment.py'


class DeploymentTemplateTests(unittest.TestCase):
    def test_installers_use_the_writable_agent_state_directory_by_default(self):
        expected = r'target_dir="\$\{KOMARI_INSTALL_DIR:-/var/lib/komari-agent\}"'
        for path in (REPO / 'agent/install.sh', REPO / 'web/public/agent-install.sh'):
            with self.subTest(path=path.relative_to(REPO)):
                self.assertRegex(path.read_text(), expected)

    def test_systemd_template_allows_writes_only_in_agent_state_directory(self):
        unit = (REPO / 'deploy/systemd/komari-agent.service').read_text()
        for required in (
            'ExecStart=/var/lib/komari-agent/run-agent.sh',
            'WorkingDirectory=/var/lib/komari-agent',
            'ReadWritePaths=/var/lib/komari-agent',
            'ProtectSystem=strict',
            'User=komari',
        ):
            self.assertIn(required, unit)
        self.assertNotIn('Group=', unit)
        self.assertNotIn('/opt/komari', unit)

    def test_caddy_template_routes_agent_downloads_through_the_panel(self):
        config = (REPO / 'deploy/caddy/Caddyfile').read_text()
        self.assertIn('reverse_proxy 127.0.0.1:25774', config)
        self.assertNotIn('file_server', config)
        self.assertNotRegex(config, r'(?m)^\s*root\s+\S*agent-assets')


class DeploymentHTTPTests(unittest.TestCase):
    def setUp(self):
        self.files = {}
        for arch in ('amd64', 'arm64'):
            asset = 'komari-agent-linux-' + arch
            binary = ('release-' + arch).encode()
            digest = hashlib.sha256(binary).hexdigest()
            manifest = json.dumps({'version': '1.1.10', 'asset': asset, 'sha256': digest,
                                   'key_id': 'fixture', 'signature': 'fixture-not-executed'}).encode()
            for version in ('1.1.10', 'latest'):
                for alias in ('', '.bin'):
                    base = '/download/agent/' + version + '/' + asset + alias
                    self.files[base] = binary
                    self.files[base + '.sha256'] = (digest + '  ' + asset + '\n').encode()
                    self.files[base + '.sig.json'] = manifest
        self.latest_cache = 'no-store'
        self.cloudflare = False
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_GET(self):
                data = fixture.files.get(self.path)
                self.send_response(200 if data is not None else 404)
                for header in ('Cache-Control', 'CDN-Cache-Control', 'Cloudflare-CDN-Cache-Control'):
                    if fixture.cloudflare and header == 'Cloudflare-CDN-Cache-Control':
                        continue  # Cloudflare consumes this header at the edge
                    self.send_header(header, fixture.latest_cache if '/latest/' in self.path else 'public, max-age=31536000, immutable')
                if fixture.cloudflare:
                    self.send_header('Server', 'cloudflare')
                    self.send_header('cf-ray', 'fixture')
                self.end_headers()
                if data is not None:
                    self.wfile.write(data)

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.endpoint = 'http://127.0.0.1:' + str(self.server.server_port)

    def run_check(self, *extra):
        result = subprocess.run([sys.executable, str(CHECKER), '--endpoint', self.endpoint,
                                 '--expected-version', '1.1.10', '--allow-loopback-http', *extra],
                                text=True, capture_output=True, timeout=15)
        self.assertTrue(CHECKER.is_file(), 'repository is missing the executable deployment verifier')
        return result

    def test_matching_release_passes(self):
        result = self.run_check()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report['failed'], 0)
        self.assertEqual(set(report['architectures']), {'amd64', 'arm64'})

    def test_malformed_manifest_shape_fails_as_json(self):
        self.files['/download/agent/1.1.10/komari-agent-linux-amd64.sig.json'] = b'[]'
        result = self.run_check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        report = json.loads(result.stdout)
        self.assertIn('JSON object', report['checks'][0]['error'])

    def test_stale_pinned_binary_fails_even_when_latest_is_current(self):
        self.files['/download/agent/1.1.10/komari-agent-linux-amd64'] = b'old-pinned-binary'
        result = self.run_check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('pinned binary', result.stdout)

    def test_stale_pinned_bin_manifest_fails(self):
        key = '/download/agent/1.1.10/komari-agent-linux-amd64.bin.sig.json'
        data = json.loads(self.files[key])
        data['signature'] = 'stale-pinned-sidecar'
        self.files[key] = json.dumps(data).encode()
        result = self.run_check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('pinned manifest', result.stdout)

    def test_stale_pinned_checksum_fails(self):
        self.files['/download/agent/1.1.10/komari-agent-linux-arm64.bin.sha256'] = b'0' * 64 + b' asset\n'
        result = self.run_check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('pinned checksum', result.stdout)

    def test_stale_latest_version_fails(self):
        key = '/download/agent/latest/komari-agent-linux-amd64.sig.json'
        data = json.loads(self.files[key])
        data['version'] = '1.1.8'
        self.files[key] = json.dumps(data).encode()
        result = self.run_check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('version', result.stdout)

    def test_stale_binary_behind_current_manifest_fails(self):
        self.files['/download/agent/latest/komari-agent-linux-amd64.bin'] = b'old-1.1.8'
        result = self.run_check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('sha256', result.stdout)

    def test_stale_checksum_fails(self):
        self.files['/download/agent/latest/komari-agent-linux-arm64.bin.sha256'] = b'0' * 64 + b'  asset\n'
        result = self.run_check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('checksum', result.stdout)

    def test_immutable_latest_fails(self):
        self.latest_cache = 'public, max-age=31536000, immutable'
        result = self.run_check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('cache', result.stdout)

    def test_cloudflare_edge_without_origin_only_header_passes(self):
        self.cloudflare = True
        result = self.run_check()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report['failed'], 0)

    def test_non_cloudflare_origin_missing_header_still_fails(self):
        headers = {'Cache-Control': 'no-store', 'CDN-Cache-Control': 'no-store'}
        with self.assertRaises(ValueError) as caught:
            self.checker().check_mutable_cache(headers)
        self.assertIn('Cloudflare-CDN-Cache-Control', str(caught.exception))

    def checker(self):
        spec = importlib.util.spec_from_file_location('agent_deployment_checker', CHECKER)
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_missing_architecture_fails(self):
        del self.files['/download/agent/latest/komari-agent-linux-arm64']
        result = self.run_check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('arm64', result.stdout)

    def test_inconsistent_signature_sidecar_fails(self):
        key = '/download/agent/latest/komari-agent-linux-amd64.bin.sig.json'
        data = json.loads(self.files[key])
        data['signature'] = 'different-sidecar'
        self.files[key] = json.dumps(data).encode()
        result = self.run_check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('manifest', result.stdout)

    def test_http_requires_explicit_loopback_opt_in(self):
        result = subprocess.run([sys.executable, str(CHECKER), '--endpoint', self.endpoint,
                                 '--expected-version', '1.1.10'], capture_output=True, text=True, timeout=10)
        self.assertTrue(CHECKER.is_file())
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('HTTPS', result.stdout + result.stderr)


class LocalAgentTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue(CHECKER.is_file(), 'deployment checker has not been implemented')
        spec = importlib.util.spec_from_file_location('agent_deployment_checker', CHECKER)
        assert spec is not None and spec.loader is not None
        self.checker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.checker)
        self.temp = tempfile.TemporaryDirectory(dir=os.environ.get('TMPDIR'))
        self.addCleanup(self.temp.cleanup)
        self.controller = Path(self.temp.name) / 'controller'
        self.controller.mkdir()
        self.parent_writable = True
        self.controller_writable = False
        self.commands = []

    def fake_run(self, args, **kwargs):
        self.commands.append(args)
        if args[0] == 'systemctl':
            return subprocess.CompletedProcess(args, 0, 'MainPID=123\nUser=komari\nActiveState=active\n', '')
        writable = self.controller_writable if args[-1] == str(self.controller) else self.parent_writable
        return subprocess.CompletedProcess(args, 0 if writable else 1, '', '')

    def check(self):
        with mock.patch.object(self.checker.os, 'geteuid', return_value=0), \
             mock.patch.object(self.checker.os, 'readlink', return_value='/var/lib/komari-agent/bin/agent'), \
             mock.patch.object(self.checker.subprocess, 'run', side_effect=self.fake_run):
            return self.checker.check_local_agent('komari-agent', str(self.controller))

    def test_writable_agent_and_isolated_controller_pass(self):
        result = self.check()
        self.assertTrue(result['passed'], result)
        self.assertTrue(any('nsenter' in args and 'runuser' in args for args in self.commands))

    def test_read_only_executable_directory_fails(self):
        self.parent_writable = False
        result = self.check()
        self.assertFalse(result['passed'])
        self.assertIn('writable', result['error'])

    def test_agent_writable_controller_directory_fails(self):
        self.controller_writable = True
        result = self.check()
        self.assertFalse(result['passed'])
        self.assertIn('controller', result['error'])

    def test_root_agent_is_rejected(self):
        with mock.patch.object(self.checker.os, 'geteuid', return_value=0), \
             mock.patch.object(self.checker.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, 'MainPID=123\nUser=root\nActiveState=active\n', '')):
            result = self.checker.check_local_agent('komari-agent', str(self.controller))
        self.assertFalse(result['passed'])


if __name__ == '__main__':
    unittest.main()
