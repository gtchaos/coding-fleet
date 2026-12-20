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

    def test_staged_change_reversed_in_worktree(self):
        self.write(".github/workflows/ci.yml", "name: altered\n")
        self.git("add", ".github/workflows/ci.yml")
        self.write(".github/workflows/ci.yml", "name: test\n")
        code, result = self.verify("--worktree")
        self.assertEqual(code, 3)
        self.assertIn(".github/workflows/ci.yml", result["changes_by_scope"]["staged"])
        self.assertIn(".github/workflows/ci.yml", result["changes_by_scope"]["unstaged"])

    def test_committed_change_reversed_in_worktree(self):
        self.write(".github/workflows/ci.yml", "name: altered\n")
        self.git("add", ".")
        self.git("commit", "-qm", "alter")
        self.write(".github/workflows/ci.yml", "name: test\n")
        code, result = self.verify("--worktree")
        self.assertEqual(code, 3)
        self.assertIn(".github/workflows/ci.yml", result["changes_by_scope"]["committed"])

    def test_whitespace_in_staged_content(self):
        self.write("src/app.py", "print(2)  \n")
        self.git("add", "src/app.py")
        self.write("src/app.py", "print(1)\n")
        code, result = self.verify("--worktree")
        self.assertEqual(code, 1)
        self.assertFalse(result["tracked_diff_check_passed"])

    def test_local_whitespace_config_does_not_disable_baseline(self):
        self.git("config", "core.whitespace", "-blank-at-eol,-blank-at-eof,-space-before-tab")
        self.write("src/app.py", "print(2)  \n")
        self.assertEqual(self.verify("--worktree")[0], 1)

    def test_assume_unchanged_requires_review(self):
        self.write(".github/workflows/ci.yml", "name: hidden\n")
        self.git("update-index", "--assume-unchanged", ".github/workflows/ci.yml")
        code, result = self.verify("--worktree")
        self.assertEqual(code, 3)
        self.assertIn(".github/workflows/ci.yml", result["index_visibility_flags"])

    def test_skip_worktree_requires_review(self):
        self.git("update-index", "--skip-worktree", "src/app.py")
        code, result = self.verify("--worktree")
        self.assertEqual(code, 3)
        self.assertEqual(result["index_visibility_flags"], {"src/app.py": "S"})

    def test_committed_mode_ignores_local_index_flags(self):
        self.git("update-index", "--assume-unchanged", "src/app.py")
        self.assertEqual(self.verify("--head", "HEAD")[0], 0)

    def test_governance_and_test_paths(self):
        self.write("skills/engineering-governance/scripts/verify.py", "pass\n")
        self.write(".mcp.json", "{}\n")
        self.write(".gitattributes", "*.py -whitespace\n")
        self.write("src/tests/test_app.py", "assert True\n")
        code, result = self.verify("--worktree")
        self.assertEqual(code, 3)
        self.assertEqual(result["protected_paths"], [
            ".gitattributes", ".mcp.json", "skills/engineering-governance/scripts/verify.py"])
        self.assertEqual(result["review_paths"], ["src/tests/test_app.py"])

    def test_test_and_lockfile_changes_are_advisory(self):
        self.write("src/app_test.go", "package src\n")
        self.write("pnpm-lock.yaml", "lockfileVersion: 9\n")
        code, result = self.verify("--worktree")
        self.assertEqual(code, 0)
        self.assertEqual(result["review_paths"], ["pnpm-lock.yaml", "src/app_test.go"])

    def test_policy_from_base_only(self):
        self.write(".engineering-governance.json", json.dumps({
            "version": 1, "protected_paths": ["infra/**"], "review_paths": ["api/**"],
            "required_checks": ["unit-tests", "lint"]}))
        self.git("add", ".")
        self.git("commit", "-qm", "policy")
        self.base = self.git("rev-parse", "HEAD").strip()
        self.write(".engineering-governance.json", '{"version": 1}')
        self.write("infra/role.json", "{}\n")
        self.write("api/contract.txt", "contract\n")
        code, result = self.verify("--worktree")
        self.assertEqual(code, 3)
        self.assertEqual(result["policy_source"], self.base)
        self.assertEqual(result["protected_paths"], [".engineering-governance.json", "infra/role.json"])
        self.assertEqual(result["review_paths"], ["api/contract.txt"])
        self.assertEqual([c["status"] for c in result["required_checks"]], ["not_run", "not_run"])

    def test_new_policy_not_used_until_trusted(self):
        self.write(".engineering-governance.json", '{"version": 1, "protected_paths": ["infra/**"]}')
        self.write("infra/role.json", "{}\n")
        code, result = self.verify("--worktree")
        self.assertEqual(code, 3)
        self.assertEqual(result["policy_source"], "defaults")
        self.assertEqual(result["protected_paths"], [".engineering-governance.json"])

    def test_invalid_base_policy_fails_closed(self):
        self.write(".engineering-governance.json", '{"version": 1, "protected_paths": "infra/**"}')
        self.git("add", ".")
        self.git("commit", "-qm", "policy")
        code, result = self.verify("--head", "HEAD", base="HEAD")
        self.assertEqual(code, 2)
        self.assertEqual(result["status"], "error")

    def test_nonancestor_base_rejected(self):
        self.write("src/app.py", "print(2)\n")
        self.git("add", ".")
        self.git("commit", "-qm", "later")
        self.assertEqual(self.verify("--head", self.base, base="HEAD")[0], 2)

    def test_unmerged_index_fails(self):
        self.git("checkout", "-qb", "other")
        self.write("src/app.py", "print(2)\n")
        self.git("commit", "-qam", "other")
        other = self.git("rev-parse", "HEAD").strip()
        self.git("checkout", "--detach", self.base)
        self.write("src/app.py", "print(3)\n")
        self.git("commit", "-qam", "local")
        conflict = subprocess.run(["git", "-C", str(self.repo), "merge", other],
                                  capture_output=True)
        self.assertNotEqual(conflict.returncode, 0)
        code, result = self.verify("--worktree")
        self.assertEqual(code, 1)
        self.assertEqual(result["unmerged_paths"], ["src/app.py"])

    def test_invalid_base(self):
        self.assertEqual(self.verify("--worktree", base="nonexistent")[0], 2)

    def test_option_like_base(self):
        self.assertEqual(self.verify("--head", "HEAD", base="--help")[0], 2)

if __name__ == "__main__":
    unittest.main()
