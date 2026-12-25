#!/usr/bin/env python3
"""Behavior tests for the normal output of both served installer scripts."""
import re
import unittest

from test_operations import Fixture, STUB


SCRIPTS = ("agent/install.sh", "web/public/agent-install.sh")


class InstallerOutputTests(Fixture):
    def test_success_output_is_compact_and_banner_free_for_both_scripts(self):
        digest = __import__("hashlib").sha256(self.payload.read_bytes()).hexdigest()

        for script in SCRIPTS:
            with self.subTest(script=script):
                result = self.run_script(
                    script,
                    "--install-dir", self.root / "agent",
                    "--install-service-name", "fixture-agent",
                    "--local-binary", self.payload,
                    "--sha256", digest,
                    env={"FAKE_UID": "0", "KOMARI_INIT_SYSTEM": "openrc"},
                )
                output = result.stdout + result.stderr
                plain = re.sub(r"\x1b\[[0-9;]*m", "", output)
                lines = [line for line in plain.splitlines() if line.strip()]

                self.assertEqual(result.returncode, 0, output)
                self.assertNotIn("===========================================", plain)
                self.assertNotIn("Komari Agent Installation Script", plain)
                self.assertNotIn("Installation configuration", plain)
                self.assertNotIn("Arguments:", plain)
                self.assertNotIn("URL:", plain)
                self.assertLessEqual(len(lines), 10, plain)
                self.assertGreaterEqual(len(lines), 5, plain)
                self.assertIn(f"Install target: {self.root / 'agent'}", plain)
                self.assertIn("Agent: linux/amd64 latest", plain)
                self.assertIn("Service: fixture-agent", plain)
                self.assertIn(
                    "Installation completed; service fixture-agent is active", plain
                )

    def test_fallback_retry_does_not_print_download_base(self):
        download_base = "https://fixture.invalid/download?auth=fixture-value"
        expected_sha256 = __import__("hashlib").sha256(self.payload.read_bytes()).hexdigest()
        primary_failure = "    if os.environ.get('DOWNLOAD_PRIMARY_FAIL') == '1' and '.bin?' in url:\n        if output:\n            pathlib.Path(output).write_bytes(b'partial')\n        sys.exit(28)\n"
        modified_stub = STUB.replace(
            "    if os.environ.get('DOWNLOAD_FAIL') == '1':", 
            primary_failure + "    if os.environ.get('DOWNLOAD_FAIL') == '1':",
        )
        self.assertFalse(modified_stub == STUB, "fixture must inject a primary-only failure")
        (self.bin / "curl").write_text(modified_stub)

        for script in SCRIPTS:
            with self.subTest(script=script):
                result = self.run_script(
                    script,
                    "--install-dir", self.root / "agent",
                    "--install-service-name", "fixture-agent",
                    "--download-base", download_base,
                    "--sha256", expected_sha256,
                    env={"FAKE_UID": "0", "KOMARI_INIT_SYSTEM": "openrc", "DOWNLOAD_PRIMARY_FAIL": "1"},
                )
                output = result.stdout + result.stderr
                plain = re.sub(r"\x1b\[[0-9;]*m", "", output)

                self.assertEqual(result.returncode, 0, "the verified fallback must install")
                self.assertFalse(download_base in plain, "fallback URLs must not be printed")
                self.assertIn("Retrying download using fallback", plain)


if __name__ == "__main__":
    unittest.main()
