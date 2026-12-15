#!/usr/bin/env python3
"""Local contract tests for the reusable GitHub Actions CI gate.

PyYAML is used when available. A small standard-library parser covers the
workflow keys asserted here so a missing optional dependency cannot turn into
a false contract failure. The tests never contact GitHub or execute Actions.
"""
from fnmatch import fnmatchcase
from pathlib import Path
import re
import unittest

try:
    import yaml
except ImportError:  # pragma: no cover - exercised on minimal hosts
    yaml = None

REPO = Path(__file__).resolve().parents[2]
WORKFLOWS = REPO / ".github" / "workflows"


def _scalar_list(value):
    return re.findall(r"[A-Za-z0-9_-]+", value)


def _fallback_parse(text):
    """Parse the small YAML subset used by these workflow contracts."""
    lines = text.splitlines()
    jobs = {}
    in_jobs = False
    current = None
    blocks = {}
    for line in lines:
        if line == "jobs:":
            in_jobs = True
            continue
        if not in_jobs:
            continue
        match = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if match:
            current = match.group(1)
            blocks[current] = []
            continue
        if current is not None:
            blocks[current].append(line)
    for name, block in blocks.items():
        value = {"needs": set(), "steps": []}
        block_text = "\n".join(block)
        needs = re.search(r"^    needs:\s*(.+)$", block_text, re.MULTILINE)
        if needs:
            raw = needs.group(1).strip()
            value["needs"] = set(_scalar_list(raw)) if raw.startswith("[") else {raw}
        uses = re.search(r"^    uses:\s*(.+)$", block_text, re.MULTILINE)
        if uses:
            value["uses"] = uses.group(1).strip()
        axes = re.findall(r"^        (goos|goarch):\s*\[([^\]]+)\]", block_text, re.MULTILINE)
        if axes:
            value["strategy"] = {"matrix": {key: _scalar_list(raw) for key, raw in axes}}
        step = None
        for line in block:
            if re.match(r"^      - name:", line):
                step = {}
                value["steps"].append(step)
            elif step is not None:
                uses = re.match(r"^        uses:\s*(.+)$", line)
                run = re.match(r"^        run:\s*(.+)$", line)
                artifact = re.match(r"^          (artifact-name|artifact-ids|name|pattern|path|merge-multiple):\s*(.+)$", line)
                if uses:
                    step["uses"] = uses.group(1).strip()
                if run:
                    step["run"] = run.group(1).strip()
                if artifact:
                    raw = artifact.group(2).strip().strip('"\'')
                    value_input = {"true": True, "false": False}.get(raw, raw)
                    step.setdefault("with", {})[artifact.group(1)] = value_input
        jobs[name] = value
    trigger = {}
    for event in ("pull_request", "push"):
        match = re.search(rf"(?ms)^  {event}:\n(.*?)(?=^  [A-Za-z_]|^\npermissions:)", text)
        if match:
            trigger[event] = {"branches": re.findall(r"^      - (.+)$", match.group(1), re.MULTILINE)}
    if re.search(r"(?m)^  workflow_call:\s*$", text):
        trigger["workflow_call"] = None
    return {"on": trigger, "jobs": jobs}


class WorkflowContractTests(unittest.TestCase):
    def read(self, name):
        return (WORKFLOWS / name).read_text()

    def parsed(self, name):
        text = self.read(name)
        if yaml is not None:
            data = yaml.safe_load(text)
        else:
            data = _fallback_parse(text)
        self.assertIsInstance(data, dict)
        self.assertIsInstance(data.get("jobs"), dict)
        self.assertTrue(data["jobs"], "workflow must define runnable jobs")
        return data

    def job_needs(self, data, job):
        value = data["jobs"][job].get("needs", [])
        if isinstance(value, str):
            return {value}
        return set(value)

    @unittest.skipUnless(yaml is not None, "Full YAML syntax validation needs optional PyYAML; standard-library contract checks still run")
    def test_workflows_parse_as_yaml(self):
        for path in WORKFLOWS.glob("*.yml"):
            with self.subTest(workflow=path.name):
                self.parsed(path.name)

    def test_gate_has_required_triggers(self):
        data = self.parsed("ci-gate.yml")
        triggers = data.get(True, data.get("on", {}))
        self.assertIn("pull_request", triggers)
        self.assertIn("workflow_call", triggers)
        self.assertNotIn("push", triggers)
        self.assertEqual(triggers["pull_request"]["branches"], ["main", "dev"])

    def test_gate_tests_root_and_agent_modules(self):
        text = self.read("ci-gate.yml")
        data = self.parsed("ci-gate.yml")
        self.assertIn("root-go", data["jobs"])
        self.assertIn('CGO_ENABLED: "1"', text)
        self.assertIn("-tags nomsgpack,sqlite_omit_load_extension", text)
        self.assertIn("go test -tags nomsgpack,sqlite_omit_load_extension ./ ./cmd/... ./database/... ./internal/... ./pkg/... ./utils/... ./web/... ./protocol/...", text)
        self.assertIn("working-directory: agent", text)
        self.assertIn('CGO_ENABLED: "0"', text)
        self.assertRegex(text, r"(?m)^\s+run: go test ./\.\.\.\s*$")
        self.assertIn("go build -trimpath -ldflags=\"-s -w\"", text)
        self.assertIn("go test -race ./...", text)

    def test_gate_scans_both_go_modules_for_reachable_vulnerabilities(self):
        data = self.parsed("ci-gate.yml")
        commands = {
            "root-go": "govulncheck -tags nomsgpack,sqlite_omit_load_extension ./...",
            "agent-go": "govulncheck ./...",
        }
        for job_name, command in commands.items():
            with self.subTest(module=job_name):
                job = data["jobs"][job_name]
                self.assertFalse(job.get("continue-on-error", False))
                steps = job["steps"]
                install = next((i for i, step in enumerate(steps) if step.get("run") == "go install golang.org/x/vuln/cmd/govulncheck@v1.10.0"), None)
                scan = next((i for i, step in enumerate(steps) if step.get("run") == command), None)
                if install is None or scan is None:
                    self.fail("pinned install and fail-closed source scan are required")
                self.assertLess(install, scan)
                for index in (install, scan):
                    self.assertFalse(steps[index].get("continue-on-error", False))
                    self.assertNotIn("if", steps[index], "security checks must not silently skip")
                if job_name == "root-go":
                    restore = next(i for i, step in enumerate(steps) if step.get("uses") == "./.github/actions/restore-frontend")
                    self.assertLess(restore, scan)

    def test_gate_runs_its_own_contracts(self):
        text = self.read("ci-gate.yml")
        self.assertIn("run: bash scripts/check-ci-contract.sh", text)

    def test_gate_runs_agent_deployment_acceptance(self):
        data = self.parsed("ci-gate.yml")
        steps = data["jobs"]["contracts"]["steps"]
        self.assertTrue(any(
            step.get("run") == "python3 -m unittest scripts.tests.test_agent_deployment -v"
            for step in steps
        ), "deployment templates and public update behavior must be tested in CI")

    def test_build_workflows_follow_the_module_security_toolchain(self):
        for filename in ("build.yml", "development.yml", "release.yml", "snapshot.yml", "release-docker.yml", "docker-publish.yml"):
            with self.subTest(workflow=filename):
                text = self.read(filename)
                self.assertIn("go-version-file: go.mod", text)
                self.assertNotRegex(text, r"(?m)^\s+go-version:\s*[\"']?1\.25")

    def test_every_release_build_uses_production_sqlite_tags(self):
        for filename in ("build.yml", "development.yml", "release.yml", "snapshot.yml", "release-docker.yml", "docker-publish.yml"):
            for line in self.read(filename).splitlines():
                if "go build " in line:
                    with self.subTest(workflow=filename, command=line.strip()):
                        self.assertIn("-tags nomsgpack,sqlite_omit_load_extension", line)

    def test_main_docker_context_is_restricted_to_runtime_inputs(self):
        rules = [
            line.strip()
            for line in (REPO / ".dockerignore").read_text().splitlines()
            if line.strip() and not line.lstrip().startswith("#")
        ]
        self.assertEqual(rules, ["*", "!Dockerfile", "!.dockerignore", "!komari-linux-*"])
        dockerfile = (REPO / "Dockerfile").read_text()
        self.assertIn(
            "COPY --chmod=755 komari-${TARGETOS}-${TARGETARCH} /app/komari",
            dockerfile,
        )
        for filename in ("release.yml", "snapshot.yml", "release-docker.yml", "docker-publish.yml"):
            with self.subTest(workflow=filename):
                self.assertIn("context: .", self.read(filename))

    def test_gate_tests_and_typebuilds_both_frontends(self):
        text = self.read("ci-gate.yml")
        self.assertIn("working-directory: frontend", text)
        self.assertIn("working-directory: theme", text)
        self.assertEqual(text.count("run: npm test"), 2)
        self.assertIn("uses: ./.github/actions/build-frontend", text)
        action = (REPO / ".github/actions/build-frontend/action.yml").read_text()
        self.assertEqual(action.count("npm run build"), 2)

    def test_root_tests_restore_real_embedded_frontends(self):
        data = self.parsed("ci-gate.yml")
        self.assertIn("frontend", self.job_needs(data, "root-go"))
        steps = data["jobs"]["root-go"]["steps"]
        restore = next(i for i, s in enumerate(steps) if s.get("uses") == "./.github/actions/restore-frontend")
        test = next(i for i, s in enumerate(steps) if s.get("run", "").startswith("go test"))
        self.assertLess(restore, test)
        self.assertEqual(steps[restore]["with"]["artifact-name"], "komari-frontend")
        build = next(s for s in data["jobs"]["frontend"]["steps"] if s.get("uses") == "./.github/actions/build-frontend")
        self.assertEqual(build["with"]["artifact-name"], steps[restore]["with"]["artifact-name"])

    def test_snapshot_release_downloads_only_binary_artifacts(self):
        data = self.parsed("snapshot.yml")
        producer = data["jobs"]["build-and-attach-binaries"]
        upload = next(s for s in producer["steps"] if s.get("uses") == "actions/upload-artifact@v4")
        template = upload["with"]["name"]
        matrix = producer["strategy"]["matrix"]
        binary_names = {
            template.replace("${{ matrix.goos }}", goos).replace("${{ matrix.goarch }}", goarch)
            for goos in matrix["goos"] for goarch in matrix["goarch"]
        }
        self.assertTrue(binary_names)
        self.assertEqual(upload["with"]["path"], template + "*")
        gate = self.parsed("ci-gate.yml")
        build = next(s for s in gate["jobs"]["frontend"]["steps"] if s.get("uses") == "./.github/actions/build-frontend")
        frontend_names = {build["with"]["artifact-name"]}
        self.assertNotIn("build-frontend", data["jobs"], "snapshot must reuse the CI frontend artifact")
        self.assertIn("ci-gate", self.job_needs(data, "build-and-attach-binaries"))
        downloads = [
            step for step in data["jobs"]["publish-snapshot-release"]["steps"]
            if step.get("uses") == "actions/download-artifact@v4"
        ]
        self.assertEqual(len(downloads), 1)
        settings = downloads[0]["with"]
        self.assertFalse(settings.get("name"), "name overrides the artifact pattern")
        self.assertFalse(settings.get("artifact-ids"), "IDs bypass the artifact pattern")
        # No selector means every artifact in this workflow run is downloaded.
        pattern = settings.get("pattern", "*")
        selected = {name for name in binary_names | frontend_names if fnmatchcase(name, pattern)}
        self.assertEqual(selected, binary_names, "snapshot release must exclude frontend artifacts")
        self.assertEqual(settings["path"], "artifacts")
        self.assertIs(settings["merge-multiple"], True)

    def test_publish_workflows_reuse_ci_frontend_artifact(self):
        restore_action = (REPO / ".github/actions/restore-frontend/action.yml").read_text()
        self.assertIn("default: komari-frontend", restore_action)
        for filename, binary_job in (
            ("release.yml", "build-and-attach-binaries"),
            ("snapshot.yml", "build-and-attach-binaries"),
            ("release-docker.yml", "build-docker-binaries"),
            ("docker-publish.yml", "build-docker-binaries"),
        ):
            data = self.parsed(filename)
            with self.subTest(workflow=filename):
                self.assertNotIn("build-frontend", data["jobs"])
                self.assertIn("ci-gate", self.job_needs(data, binary_job))
                steps = data["jobs"][binary_job]["steps"]
                restore = next(s for s in steps if s.get("uses") == "./.github/actions/restore-frontend")
                self.assertEqual(restore.get("with", {}).get("artifact-name", "komari-frontend"), "komari-frontend")

    def test_main_and_dev_pushes_run_one_gate_and_reuse_its_frontend(self):
        gate = self.parsed("ci-gate.yml")
        gate_triggers = gate.get(True, gate.get("on", {}))
        self.assertNotIn("push", gate_triggers)

        snapshot = self.parsed("snapshot.yml")
        snapshot_triggers = snapshot.get(True, snapshot.get("on", {}))
        self.assertEqual(snapshot_triggers["push"]["branches"], ["main"])
        self.assertEqual(snapshot["jobs"]["ci-gate"]["uses"], "./.github/workflows/ci-gate.yml")

        development = self.parsed("development.yml")
        development_triggers = development.get(True, development.get("on", {}))
        self.assertEqual(development_triggers["push"]["branches"], ["dev"])
        self.assertEqual(development["jobs"]["ci-gate"]["uses"], "./.github/workflows/ci-gate.yml")
        build = development["jobs"]["build-binaries"]
        self.assertEqual(self.job_needs(development, "build-binaries"), {"ci-gate"})
        self.assertFalse(any(step.get("uses") == "./.github/actions/build-frontend" for step in build["steps"]))
        restore = next(step for step in build["steps"] if step.get("uses") == "./.github/actions/restore-frontend")
        self.assertEqual(restore.get("with", {}).get("artifact-name", "komari-frontend"), "komari-frontend")

    def test_release_and_snapshot_publish_paths_need_gate(self):
        expectations = {
            "release.yml": {"build-and-attach-binaries", "build-and-push-docker"},
            "snapshot.yml": {"build-and-attach-binaries", "publish-snapshot-release", "build-and-push-docker"},
            "release-docker.yml": {"build-docker-binaries", "build-and-push-multi-arch"},
            "docker-publish.yml": {"build-docker-binaries", "build-and-push-multi-arch"},
        }
        for filename, jobs in expectations.items():
            data = self.parsed(filename)
            with self.subTest(workflow=filename):
                self.assertEqual(data["jobs"]["ci-gate"].get("uses"), "./.github/workflows/ci-gate.yml")
            for job in jobs:
                with self.subTest(workflow=filename, job=job):
                    self.assertIn(job, data["jobs"])
                    self.assertIn("ci-gate", self.job_needs(data, job))

    def test_release_workflows_default_contents_to_read_and_escalate_writes(self):
        for filename in ("release.yml", "snapshot.yml"):
            text = self.read(filename)
            with self.subTest(workflow=filename):
                self.assertRegex(text, r"(?m)^  contents: read\s*$")
                self.assertRegex(text, r"(?m)^      contents: write\s*$")

    def test_main_image_binary_version_matches_oci_label(self):
        text = self.read("docker-publish.yml")
        self.assertIn('VERSION: ${{ github.ref_name }}', text)
        self.assertIn('utils.CurrentVersion=${VERSION}', text)
        self.assertIn('OCI_VERSION=${{ github.ref_name }}', text)
        # Ref names are untrusted input: bind through env, not shell source.
        self.assertNotIn('VERSION="${{ github.ref_name }}"', text)

    def test_oci_version_is_preserved_in_image_publishers(self):
        for filename in ("release.yml", "snapshot.yml", "release-docker.yml", "docker-publish.yml"):
            with self.subTest(workflow=filename):
                self.assertIn("OCI_VERSION=", self.read(filename))

    def test_current_binary_workflows_use_expected_linux_matrix_and_suffixless_name_template(self):
        expected_arches = {"amd64", "arm64"}
        expected_names = {f"komari-linux-{arch}" for arch in expected_arches}
        for filename in ("build.yml", "release.yml", "snapshot.yml"):
            with self.subTest(workflow=filename):
                text = self.read(filename)
                self.assertRegex(text, r"(?m)^        goos: \[linux\]\s*$")
                self.assertIn("BINARY_NAME=komari-${{ matrix.goos }}-${{ matrix.goarch }}", text)
                matrix_arches = re.search(r"(?m)^        goarch: \[([^]]+)\]\s*$", text)
                self.assertIsNotNone(matrix_arches, "workflow must declare a bounded architecture matrix")
                if matrix_arches is None:
                    continue
                actual_arches = {item.strip() for item in matrix_arches.group(1).split(",")}
                self.assertEqual(expected_arches, actual_arches)
                names = {f"komari-linux-{arch}" for arch in actual_arches}
                self.assertEqual(expected_names, names)

    def test_current_binary_workflows_drop_unused_executable_extension_fallback(self):
        for filename in ("build.yml", "release.yml", "snapshot.yml"):
            with self.subTest(workflow=filename):
                self.assertNotIn("binary_extension", self.read(filename))


if __name__ == "__main__":
    unittest.main()
