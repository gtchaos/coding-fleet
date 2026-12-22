import os
from pathlib import Path
import subprocess
import tempfile
import unittest

INSTALL = Path(__file__).resolve().parents[1] / "install.sh"
URL = "https://github.com/gtchaos/engineering-governance-skill.git"


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.remote = self.root / "remote.git"
        self.source = self.root / "source"
        self.git("init", "--bare", "--initial-branch=main", str(self.remote))
        self.git("clone", str(self.remote), str(self.source))
        self.git("-C", str(self.source), "config", "user.name", "Test")
        self.git("-C", str(self.source), "config", "user.email", "test@example.invalid")
        for name in ("fleet", "engineering-governance"):
            path = self.source / "skills" / name
            path.mkdir(parents=True)
            (path / "SKILL.md").write_text("v1")
        self.commit("initial")
        self.git("-C", str(self.source), "push", "-u", "origin", "main")
        config = self.root / "gitconfig"
        config.write_text('[url "file://' + str(self.remote) + '"]\n insteadOf = ' + URL + '\n')
        self.env = dict(os.environ, HOME=str(self.home), PATH=str(self.bin) + ":" + os.environ["PATH"],
                        GIT_CONFIG_GLOBAL=str(config), GIT_CONFIG_NOSYSTEM="1")
        for name in ("codex", "claude", "gemini", "agy", "pi", "opencode"):
            file = self.bin / name
            file.write_text("#!/bin/sh\nexit 0\n")
            file.chmod(0o755)

    def git(self, *args):
        return subprocess.run(["git", *args], check=True, capture_output=True, text=True)

    def commit(self, message):
        self.git("-C", str(self.source), "add", ".")
        self.git("-C", str(self.source), "commit", "-m", message)

    def install(self):
        return subprocess.run(["sh", str(INSTALL)], env=self.env, capture_output=True, text=True)

    def test_install_upgrade_and_rerun_with_git_url_rewrite(self):
        self.assertEqual(self.install().returncode, 0)
        for host in (".agents", ".claude", ".gemini", ".gemini/config", ".pi/agent", ".config/opencode"):
            for name in ("fleet", "engineering-governance"):
                self.assertEqual((self.home / host / "skills" / name / "SKILL.md").read_text(), "v1")
        (self.source / "skills/fleet/SKILL.md").write_text("v2")
        self.commit("update")
        self.git("-C", str(self.source), "push")
        result = self.install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.home / ".claude/skills/fleet/SKILL.md").read_text(), "v2")
        self.assertEqual((self.home / ".gemini/config/skills/fleet/SKILL.md").read_text(), "v2")
        self.assertEqual(self.install().returncode, 0)

    def test_wrong_branch_and_local_changes_are_preserved(self):
        self.assertEqual(self.install().returncode, 0)
        checkout = self.home / ".engineering-governance"
        self.git("-C", str(checkout), "checkout", "-b", "other")
        result = self.install()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("must be on main", result.stderr)
        self.git("-C", str(checkout), "checkout", "main")
        (checkout / "skills/fleet/SKILL.md").write_text("local")
        result = self.install()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("local changes", result.stderr)
        self.assertEqual((checkout / "skills/fleet/SKILL.md").read_text(), "local")

    def test_conflict_preserves_existing_and_reports_partial(self):
        target = self.home / ".claude/skills/fleet"
        target.mkdir(parents=True)
        (target / "keep").write_text("keep")
        result = self.install()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Installation incomplete", result.stderr)
        self.assertIn("Installed:", result.stdout)
        self.assertEqual((target / "keep").read_text(), "keep")
        self.assertTrue((self.home / ".agents/skills/fleet").is_symlink())

    def test_pi_only_install_and_opencode_only_install(self):
        for name in ("codex", "claude", "gemini", "agy", "opencode"):
            (self.bin / name).unlink()
        result = self.install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.home / ".pi/agent/skills/fleet").is_symlink())
        (self.bin / "pi").unlink()
        path = self.bin / "opencode"
        path.write_text("#!/bin/sh\nexit 0\n")
        path.chmod(0o755)
        result = self.install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.home / ".config/opencode/skills/fleet").is_symlink())

    def test_network_error_is_reported(self):
        self.assertEqual(self.install().returncode, 0)
        self.remote.rename(self.root / "offline.git")
        result = self.install()
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue((self.home / ".agents/skills/fleet/SKILL.md").is_file())


if __name__ == "__main__":
    unittest.main()
