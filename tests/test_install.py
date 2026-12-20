import os
from pathlib import Path
import subprocess
import tempfile
import unittest

INSTALL = Path(__file__).resolve().parents[1] / "install.sh"


class InstallerTests(unittest.TestCase):
    def test_detect_rerun_and_preserve_conflict(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            bin_dir = home / "bin"
            bin_dir.mkdir()
            checkout = home / ".engineering-governance"
            (checkout / ".git").mkdir(parents=True)
            skill = checkout / "skills/engineering-governance"
            skill.mkdir(parents=True)
            (skill / "SKILL.md").write_text("test")
            git = bin_dir / "git"
            git.write_text("#!/bin/sh\ncase \"$*\" in *'remote get-url origin'*) echo https://github.com/gtchaos/engineering-governance-skill.git;; esac\n")
            git.chmod(0o755)
            for name in ("codex", "claude", "gemini"):
                file = bin_dir / name
                file.write_text("#!/bin/sh\nexit 0\n")
                file.chmod(0o755)
            env = dict(os.environ, HOME=tmp, PATH=str(bin_dir) + ":" + os.environ["PATH"])
            for _ in range(2):
                result = subprocess.run(["sh", str(INSTALL)], env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
            for directory in (".agents", ".claude", ".gemini"):
                self.assertEqual((home / directory / "skills/engineering-governance").resolve(), skill)
            conflict = home / ".claude/skills/engineering-governance"
            conflict.unlink()
            conflict.mkdir()
            marker = conflict / "keep"
            marker.write_text("keep")
            result = subprocess.run(["sh", str(INSTALL)], env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(marker.read_text(), "keep")


if __name__ == "__main__":
    unittest.main()
