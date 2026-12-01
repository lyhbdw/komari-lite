# Agent deployment templates

`caddy/Caddyfile` sends all requests to the Komari panel on `127.0.0.1:25774`. Set `KOMARI_DOMAIN` in Caddy's service environment. Do not add a static `file_server` route for `/download/agent/`: the panel resolves `latest`, while a static directory can silently serve an old release.

`systemd/komari-agent.service` is a manual unit for the installer's default `/var/lib/komari-agent` directory. The installer generates its own unit using the same directory and a matching `ReadWritePaths`; use one unit definition, not both. The Agent needs write access to its own executable directory to stage and atomically replace an update. Keep the controller deployment directory (commonly `/opt/komari`) outside that writable path.

After deployment, run the read-only acceptance check as root:

    sudo python3 scripts/check-agent-deployment.py --endpoint https://your-panel.example --service komari-agent --controller-dir /opt/komari

It checks latest and pinned manifests, both Linux architectures, sidecars, binary SHA-256 values, latest cache headers, and local service-directory permissions. It does not cryptographically verify Ed25519 signatures; the Agent updater verifies signatures against its pinned trust key.
