#!/usr/bin/env python3
"""Read-only Agent deployment acceptance; never installs or executes downloads.

Checks public latest/pinned metadata, actual binary hashes and mutable caching.
The updater remains responsible for Ed25519 authentication against its trust pin.
"""
import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import urllib.parse
import urllib.request

CACHE_HEADERS = ('Cache-Control', 'CDN-Cache-Control', 'Cloudflare-CDN-Cache-Control')
MAX_BINARY_BYTES = 100 << 20


def require(condition, message):
    if not condition:
        raise ValueError(message)


def fetch(url, *, binary=False, allow_loopback_http=False):
    request = urllib.request.Request(url, headers={'User-Agent': 'Go-http-client/1.1'})
    with urllib.request.urlopen(request, timeout=15) as response:
        final = urllib.parse.urlsplit(response.geturl())
        require(final.scheme == 'https' or (allow_loopback_http and is_loopback_http(final)),
                'download redirect must retain HTTPS (HTTP is only allowed on explicit loopback fixtures)')
        headers = dict(response.headers.items())
        limit = MAX_BINARY_BYTES if binary else 4096
        digest = hashlib.sha256()
        body = bytearray()
        size = 0
        while True:
            chunk = response.read(min(64 << 10, limit - size + 1))
            if not chunk:
                break
            size += len(chunk)
            require(size <= limit, 'download exceeds verifier size limit')
            if binary:
                digest.update(chunk)
            else:
                body.extend(chunk)
        require(size > 0, 'empty release response')
        return (digest.digest() if binary else bytes(body)), headers


def is_loopback_http(url):
    if url.scheme != 'http' or not url.hostname:
        return False
    try:
        return ipaddress.ip_address(url.hostname).is_loopback
    except ValueError:
        return url.hostname == 'localhost'


def check_mutable_cache(headers):
    # Cloudflare consumes Cloudflare-CDN-Cache-Control at the edge and never
    # forwards it downstream, so behind Cloudflare a client can only see the
    # other two headers. Tolerate its absence only when the response actually
    # came through a Cloudflare edge; every other origin must still send it.
    lower = {key.lower(): value.lower() for key, value in headers.items()}
    via_cloudflare = 'cf-ray' in lower or 'cloudflare' in lower.get('server', '')
    require('no-store' in lower.get('cache-control', ''),
            'latest cache policy must be no-store: Cache-Control')
    for name in CACHE_HEADERS:
        if name == 'Cache-Control':
            continue
        value = lower.get(name.lower())
        if value is None:
            if name == 'Cloudflare-CDN-Cache-Control' and via_cloudflare:
                continue
            raise ValueError('latest cache policy must be no-store: ' + name)
        directives = {part.strip() for part in value.split(',')}
        require('no-store' in directives and 'immutable' not in directives,
                'latest cache policy must be no-store: ' + name)


def check_architecture(endpoint, expected_version, arch, allow_loopback_http):
    result = {'name': 'public_' + arch, 'architecture': arch, 'passed': False}
    asset = 'komari-agent-linux-' + arch
    base = endpoint + '/download/agent/'
    options = {'allow_loopback_http': allow_loopback_http}
    try:
        pinned_data, _ = fetch(base + expected_version + '/' + asset + '.sig.json', **options)
        pinned = json.loads(pinned_data)
        require(isinstance(pinned, dict), 'pinned manifest must be a JSON object')
        require(pinned.get('version') == expected_version, 'pinned manifest version differs from expected version')
        require(pinned.get('asset') == asset, 'pinned manifest asset mismatch')
        expected_sha = pinned.get('sha256', '')
        require(isinstance(expected_sha, str) and re.fullmatch('[0-9a-f]{64}', expected_sha), 'invalid manifest sha256')
        require(bool(pinned.get('key_id')) and bool(pinned.get('signature')), 'signed manifest fields are missing')
        for suffix in ('', '.bin'):
            url = base + expected_version + '/' + asset + suffix
            if suffix:
                manifest_data, _ = fetch(url + '.sig.json', **options)
                manifest = json.loads(manifest_data)
                require(isinstance(manifest, dict), 'pinned manifest must be a JSON object')
                require(manifest == pinned, 'pinned manifest differs between binary aliases')
            checksum_data, _ = fetch(url + '.sha256', **options)
            checksum = checksum_data.decode('ascii').split()[0]
            require(checksum == expected_sha, 'pinned checksum differs from signed manifest sha256')
            actual_sha, _ = fetch(url, binary=True, **options)
            require(actual_sha.hex() == expected_sha, 'pinned binary sha256 differs from signed manifest')
        for suffix in ('', '.bin'):
            url = base + 'latest/' + asset + suffix
            manifest_data, headers = fetch(url + '.sig.json', **options)
            check_mutable_cache(headers)
            manifest = json.loads(manifest_data)
            require(isinstance(manifest, dict), 'latest manifest must be a JSON object')
            require(manifest.get('version') == expected_version, 'latest manifest version differs from expected version')
            require(manifest == pinned, 'latest manifest differs from pinned manifest')
            checksum_data, headers = fetch(url + '.sha256', **options)
            check_mutable_cache(headers)
            checksum = checksum_data.decode('ascii').split()[0]
            require(checksum == expected_sha, 'latest checksum differs from pinned manifest sha256')
            actual_sha, headers = fetch(url, binary=True, **options)
            check_mutable_cache(headers)
            require(actual_sha.hex() == expected_sha, 'latest binary sha256 differs from pinned manifest')
        result.update(passed=True, version=expected_version, sha256=expected_sha)
    except (ValueError, OSError, IndexError, TypeError) as error:
        result['error'] = str(error)
    return result


def check_local_agent(service, controller_dir):
    """Inspect permissions inside the actual service mount namespace; no writes."""
    result = {'name': 'local_agent_permissions', 'passed': False}
    try:
        require(os.geteuid() == 0, 'local service verification requires root for mount-namespace inspection')
        status = subprocess.run(['systemctl', 'show', service, '--property=MainPID,User,ActiveState'],
                                capture_output=True, text=True, timeout=10, check=True)
        values = dict(line.split('=', 1) for line in status.stdout.splitlines() if '=' in line)
        pid, user = values.get('MainPID', ''), values.get('User', '')
        require(values.get('ActiveState') == 'active' and pid.isdecimal() and int(pid) > 0, 'agent service is not active')
        require(user not in ('', 'root', '0'), 'agent must run as a dedicated non-root service user')
        executable = os.readlink('/proc/' + pid + '/exe')
        require(not executable.endswith(' (deleted)'), 'running agent executable was deleted; restart before checking')
        parent = str(Path(executable).parent)
        command = ['nsenter', '--target', pid, '--mount', '--', 'runuser', '-u', user, '--', 'test', '-w']
        writable = subprocess.run(command + [parent], capture_output=True, timeout=10)
        require(writable.returncode in (0, 1), 'could not inspect agent mount namespace')
        require(writable.returncode == 0, 'agent executable directory is not writable; self-update cannot stage/rename')
        controller = Path(controller_dir)
        controller_checked = controller.is_dir()
        if controller_checked:
            protected = subprocess.run(command + [str(controller)], capture_output=True, timeout=10)
            require(protected.returncode in (0, 1), 'could not inspect controller directory')
            require(protected.returncode != 0, 'agent can write the controller deployment directory')
        result.update(passed=True, executable=executable, user=user, controller_checked=controller_checked)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        result['error'] = str(error)
    return result


def source_version():
    source = Path(__file__).resolve().parents[1] / 'web/public/agent_assets.go'
    match = re.search(r'AgentAssetVersion\s*=\s*"v?([0-9]+\.[0-9]+\.[0-9]+)"', source.read_text())
    if match is None:
        raise ValueError('cannot read expected agent version; pass --expected-version')
    return match.group(1)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--endpoint', required=True, help='Public HTTPS panel base URL; no credentials')
    parser.add_argument('--expected-version', help='Expected agent release; defaults to this checkout')
    parser.add_argument('--allow-loopback-http', action='store_true', help='Allow HTTP only for loopback test fixtures')
    parser.add_argument('--service', help='Also inspect this local systemd Agent service (requires root)')
    parser.add_argument('--controller-dir', default='/opt/komari', help='Controller directory that the agent must not write')
    args = parser.parse_args(argv)
    url = urllib.parse.urlsplit(args.endpoint)
    if url.username or url.password or url.query or url.fragment or not url.hostname:
        parser.error('endpoint must be a base URL without credentials, query or fragment')
    if not (url.scheme == 'https' or (args.allow_loopback_http and is_loopback_http(url))):
        parser.error('endpoint must use HTTPS; explicit loopback HTTP is only for tests')
    try:
        version = args.expected_version or source_version()
        require(re.fullmatch(r'v?[0-9]+\.[0-9]+\.[0-9]+', version), 'expected version must be a numeric release')
    except (ValueError, OSError) as error:
        parser.error(str(error))
    version = version.removeprefix('v')
    checks = [check_architecture(args.endpoint.rstrip('/'), version, arch, args.allow_loopback_http)
              for arch in ('amd64', 'arm64')]
    if args.service:
        checks.append(check_local_agent(args.service, args.controller_dir))
    report = {'expected_version': version, 'architectures': ['amd64', 'arm64'], 'checks': checks,
              'passed': sum(check['passed'] for check in checks),
              'failed': sum(not check['passed'] for check in checks)}
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 1 if report['failed'] else 0


if __name__ == '__main__':
    sys.exit(main())
