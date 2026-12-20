import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "skills/engineering-governance/scripts/verify.py"

class VerifyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.repo = Path(self.tmp.name)
        self.git("init", "-q")
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@example.invalid")
        self.write("src/app.py", "print(1)\n")
        self.write(".github/workflows/ci.yml", "name: test\n")
        self.write(".gitignore", "ignored/\n")
        self.git("add", ".")
        self.git("commit", "-qm", "initial")
        self.base = self.git("rev-parse", "HEAD").strip()

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.repo), *args], text=True)

    def write(self, name, content):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)

    def verify(self, *args, base=None):
        p = subprocess.run([sys.executable, str(SCRIPT), "--repo", str(self.repo),
                            "--base=" + (base or self.base), *args], capture_output=True, text=True)
        return p.returncode, json.loads(p.stdout)

    def test_clean(self):
        self.assertEqual(self.verify("--worktree")[0], 0)

    def test_committed_change(self):
        self.write("src/app.py", "print(2)\n")
        self.git("add", ".")
        self.git("commit", "-qm", "change")
        self.write("AGENTS.md", "untracked\n")
        code, result = self.verify("--head", "HEAD")
        self.assertEqual(code, 0)
        self.assertEqual(result["changed_paths"], ["src/app.py"])

    def test_staged_and_untracked(self):
        self.write("src/app.py", "print(2)\n")
        self.git("add", "src/app.py")
        self.write("src/new file.py", "pass\n")
        self.write("ignored/private", "secret\n")
        code, result = self.verify("--worktree")
        self.assertEqual(code, 0)
        self.assertEqual(result["changed_paths"], ["src/app.py", "src/new file.py"])
        self.assertEqual(result["untracked_paths"], ["src/new file.py"])

    def test_protected_modified(self):
        self.write(".github/workflows/ci.yml", "name: altered\n")
        code, result = self.verify("--worktree")
        self.assertEqual(code, 3)
        self.assertEqual(result["protected_paths"], [".github/workflows/ci.yml"])

    def test_protected_deleted(self):
        (self.repo / ".github/workflows/ci.yml").unlink()
        self.assertEqual(self.verify("--worktree")[0], 3)

    def test_protected_renamed(self):
        self.git("mv", ".github/workflows/ci.yml", "renamed.yml")
        code, result = self.verify("--worktree")
        self.assertEqual(code, 3)
        self.assertIn(".github/workflows/ci.yml", result["protected_paths"])

    def test_protected_untracked_nested(self):
        self.write("nested/AGENTS.md", "instructions\n")
        self.assertEqual(self.verify("--worktree")[0], 3)

    def test_custom_protection(self):
        self.write("infra/policies/a.json", "{}\n")
        self.assertEqual(self.verify("--worktree", "--protect", "infra/policies/**")[0], 3)

    def test_whitespace(self):
        self.write("src/app.py", "print(2)  \n")
        code, result = self.verify("--worktree")
        self.assertEqual(code, 1)
        self.assertFalse(result["tracked_diff_check_passed"])

    def test_combined(self):
        self.write(".github/workflows/ci.yml", "name: altered  \n")
        code, result = self.verify("--worktree")
        self.assertEqual(code, 3)
        self.assertFalse(result["tracked_diff_check_passed"])

    def test_invalid_base(self):
        self.assertEqual(self.verify("--worktree", base="nonexistent")[0], 2)

    def test_option_like_base(self):
        self.assertEqual(self.verify("--head", "HEAD", base="--help")[0], 2)

if __name__ == "__main__":
    unittest.main()
