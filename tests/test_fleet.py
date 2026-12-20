import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "skills/engineering-governance/scripts/fleet.py"


class FleetTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.parent = Path(self.tmp.name)
        self.repo = self.parent / "repo"
        self.repo.mkdir()
        self.git(self.repo, "init", "-q")
        self.git(self.repo, "config", "user.name", "Test")
        self.git(self.repo, "config", "user.email", "test@example.invalid")
        self.write(self.repo, "README.md", "base\n")
        self.write(self.repo, ".gitignore", "cache/\n")
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "-qm", "base")
        self.base = self.git(self.repo, "rev-parse", "HEAD")
        self.git(self.repo, "checkout", "-qb", "integration")

    def git(self, path, *args):
        return subprocess.check_output(["git", "-C", str(path), *args],
                                       text=True, stderr=subprocess.DEVNULL).strip()

    def write(self, root, path, content):
        file = Path(root) / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content, encoding="utf-8")
        return file

    def call(self, *args, repo=None, code=0):
        r = subprocess.run([sys.executable, str(SCRIPT), "--repo", str(repo or self.repo),
                            "--fleet", "demo", *args], capture_output=True, text=True)
        self.assertEqual(r.returncode, code, r.stdout + r.stderr)
        return json.loads(r.stdout)

    def task(self, tid, paths, **kw):
        return {"id": tid, "goal": f"Implement {tid}", "paths": paths, **kw}

    def init(self, tasks, code=0, check=None, providers=("alpha", "beta"), **kw):
        path = self.write(self.parent, "plan.json", json.dumps({
            "version": 1, "fleet": "demo", "tasks": tasks, **kw}))
        name = (kw.get("integration_checks") or ["unit"])[0]
        flags = [arg for provider in providers for arg in ("--provider", provider)]
        return self.call("init", *flags, "--plan", str(path), "--base", self.base,
                         "--integration-ref", "integration", "--check",
                         check or f"{name}={sys.executable} -c pass", code=code)

    def commit_task(self, task, path, content="new\n"):
        self.write(task["worktree"], path, content)
        self.git(task["worktree"], "add", ".")
        self.git(task["worktree"], "commit", "-qm", "task")
        return self.git(task["worktree"], "rev-parse", "HEAD")

    def claim(self, task="one", code=0, provider="alpha"):
        return self.call("claim", "--task", task, "--worker", "dev-" + task,
                         "--provider", provider, code=code)

    def local_tools(self, *tools):
        folder = self.parent / "bin"
        folder.mkdir(exist_ok=True)
        if not (folder / "git").exists():
            (folder / "git").symlink_to(shutil.which("git"))
        for tool in tools:
            script = self.write(folder, tool, "#!/bin/sh\ntouch " + str(self.parent / "called") + "\n")
            script.chmod(0o755)
        old = os.environ["PATH"]
        self.addCleanup(os.environ.__setitem__, "PATH", old)
        os.environ["PATH"] = str(folder)

    def test_native_fleet_auto_and_peer_review(self):
        self.local_tools("codex", "opencode")
        detected = self.call("discover")
        self.assertEqual(detected["mode"], "native")
        self.assertTrue(detected["opencode"])
        state = self.init([self.task("one", ["src"])], providers=())
        self.assertEqual(state["mode"], "native")
        t = self.call("claim", "--task", "one", "--worker", "dev-one")
        self.assertEqual(t["provider"], "openai")
        self.call("launch", "--task", "one", "--provider", "openai", code=2)
        self.commit_task(t, "src/a.py")
        self.call("finish", "--task", "one")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        cmd = sys.executable + " -c pass"
        self.close_audit({"provider": "openai", "reviewer": "dev-one"}, command=cmd, code=2)
        self.close_audit({"provider": "openai"}, command=cmd)
        self.call("gate")
        self.assertFalse((self.parent / "called").exists())

    def test_auto_cross_vendor_no_cli_invocation(self):
        self.local_tools("claude", "gemini", "codex")
        self.assertEqual(self.call("discover")["mode"], "cross_provider")
        state = self.init([self.task("one", ["src"])], providers=())
        self.assertEqual(state["mode"], "cross_provider")
        self.assertEqual(set(state["providers"]), {"anthropic", "google", "openai"})
        self.assertFalse((self.parent / "called").exists())

    def test_launch_hands_off_one_claim_to_real_process(self):
        self.local_tools("codex", "claude", "gemini", "opencode")
        self.init([self.task(key, [key]) for key in ("api", "docs", "tests", "data")],
                  providers=["openai", "anthropic", "google", "deepseek"])
        for tid, vendor, cli, flags in (
                ("api", "openai", "codex", ["exec", "--sandbox", "workspace-write"]),
                ("docs", "anthropic", "claude", ["-p"]), ("tests", "google", "gemini", ["-p"]),
                ("data", "deepseek", "opencode", ["run", "--model", "deepseek/test"])):
            t = self.claim(tid, provider=vendor)
            binary = self.parent / "bin" / cli
            binary.write_text(f"#!{sys.executable}\nimport json, os, sys\n"
                              "print(json.dumps([os.getcwd(), sys.argv[1:]]))\n")
            args = ["launch", "--task", tid, "--provider", vendor]
            if cli == "opencode":
                self.call(*args, "--opencode-model", "other/test", code=2)
                args.extend(["--opencode-model", "deepseek/test"])
            path, argv = self.call(*args)
            self.assertEqual(path, t["worktree"])
            self.assertEqual(argv[:-1], flags)
            self.assertIn(json.dumps(t), argv[-1])
            self.write(path, tid + "/a", "pending")
            self.call(*args, code=2)

    def test_launch_cannot_switch_providers_or_replace_native_workers(self):
        self.local_tools("codex", "gemini")
        self.init([self.task("one", ["src"])], providers=())
        self.claim(provider="openai")
        self.call("launch", "--task", "one", "--provider", "google", code=2)
        self.assertFalse((self.parent / "called").exists())

    def test_explicit_authorization_limits_discovery(self):
        self.local_tools("codex", "gemini")
        state = self.init([self.task("one", ["src"])], providers=["google"])
        self.assertEqual(state["mode"], "native")
        self.claim(provider="openai", code=2)

    def test_no_local_cli_keeps_host_native(self):
        self.local_tools()
        state = self.init([self.task("one", ["src"])], providers=())
        self.assertEqual(state["providers"], ["native"])
        self.assertEqual(state["mode"], "native")

    def test_reject_execution_metadata(self):
        for key in ("agent", "model", "profile", "effort"):
            self.init([self.task("one", ["src"], **{key: "example"})], code=2)

    def test_provider_scope_before_worktree_creation(self):
        tasks = [self.task("one", ["src"])]
        self.init(tasks, providers=["alpha", "alpha"], code=2)
        self.init(tasks)
        self.claim(provider="other", code=2)
        self.assertEqual(self.claim(provider="beta")["provider"], "beta")

    def test_cross_provider_gate_rejects_single_vendor_and_unknown_reviewer(self):
        self.prepare_audit()
        self.close_audit({"provider": "alpha"}, code=2)
        self.close_audit({"provider": "other"}, code=2)
        self.call("gate", code=1)
        self.close_audit({"provider": "beta"})
        self.call("gate")

    def test_host_selects_task_and_claim_is_exclusive(self):
        self.init([self.task("one", ["src"]), self.task("two", ["docs"])])
        self.assertEqual(self.claim("two")["worker"], "dev-two")
        self.claim("two", code=2)
        self.assertEqual(self.call("status")["tasks"]["one"]["status"], "pending")

    def test_shared_resource_requires_explicit_dependency(self):
        a = self.task("one", ["src"], contracts=["resource:db"])
        b = self.task("two", ["docs"], contracts=["resource:db"])
        self.init([a, b], code=2)
        self.init([a, dict(b, depends_on=["one"])])
        self.claim("two", code=2)

    def start_one(self, path="src"):
        self.init([self.task("one", [path])])
        return self.claim()

    def test_native_contract_cannot_inject_commands(self):
        self.init([self.task("one", ["src"], argv=["echo", "unsafe"])], code=2)

    def test_scope_and_contract_conflicts(self):
        r = self.init([self.task("one", ["src"]),
                       self.task("two", ["SRC/app.py"])], code=2)
        self.assertIn("scope conflicts", r["message"])
        r = self.init([self.task("one", ["a"], contracts=["api"]),
                       self.task("two", ["b"], contracts=["api"])], code=2)
        self.assertIn("api", r["message"])

    def test_cycle_unknown_and_invalid_paths(self):
        self.init([self.task("one", ["a"], depends_on=["two"]),
                   self.task("two", ["b"], depends_on=["one"])], code=2)
        self.init([self.task("one", ["a"], depends_on=["absent"])], code=2)
        for path in ("../x", "/tmp/x", "src/*", ".git/config"):
            self.init([self.task("one", [path])], code=2)

    def test_dependencies_wait_for_integration_and_use_new_base(self):
        self.init([self.task("one", ["src"]), self.task("two", ["src/app.py"], depends_on=["one"]),
                   self.task("three", ["other"])])
        one = self.claim()
        self.claim("three")
        self.claim("two", code=2)
        self.assertEqual(self.call("status")["tasks"]["two"]["blocked_by"],
                         [{"task": "one", "reason": "not_finished"}])
        head = self.commit_task(one, "src/app.py", "first\n")
        self.call("finish", "--task", "one", repo=one["worktree"])
        self.assertEqual(self.call("status")["tasks"]["two"]["blocked_by"],
                         [{"task": "one", "reason": "not_integrated"}])
        self.claim("two", code=2)
        self.git(self.repo, "merge", "--ff-only", one["branch"])
        two = self.claim("two")
        self.assertEqual(two["base"], head)
        self.assertEqual((Path(two["worktree"]) / "src/app.py").read_text(), "first\n")
        self.assertEqual(self.call("status", repo=two["worktree"])["tasks"]["one"]["status"], "completed")

    def test_finish_detects_out_of_scope_or_dirty(self):
        t = self.start_one()
        self.write(t["worktree"], "src/app.py", "uncommitted\n")
        self.call("finish", "--task", "one", code=2)
        self.commit_task(t, "outside.py")
        r = self.call("finish", "--task", "one", code=2)
        self.assertIn("outside its contract", r["message"])

    def test_case_sensitive_scope(self):
        t = self.start_one("src")
        self.commit_task(t, "SRC/app.py")
        self.call("finish", "--task", "one", code=2)

    def test_finish_hidden_index_rejected(self):
        t = self.start_one()
        self.commit_task(t, "src/app.py")
        self.git(t["worktree"], "update-index", "--assume-unchanged", "src/app.py")
        self.call("finish", "--task", "one", code=2)

    def test_cleanup_retains_branch_and_refuses_ignored_files(self):
        t = self.start_one()
        head = self.commit_task(t, "src/app.py")
        self.call("finish", "--task", "one")
        ignored = self.write(t["worktree"], "cache/private.txt", "keep\n")
        self.call("cleanup", "--task", "one", code=2)
        self.assertTrue(ignored.exists())
        ignored.unlink()
        ignored.parent.rmdir()
        self.call("cleanup", "--task", "one")
        self.assertFalse(Path(t["worktree"]).exists())
        self.assertEqual(self.git(self.repo, "rev-parse", t["branch"]), head)

    def test_cleanup_all_only_removes_clean_finished_tasks(self):
        self.init([self.task("one", ["src"]), self.task("two", ["other"])])
        tasks = [self.claim(), self.claim("two")]
        for t, path in zip(tasks, ["src/a.py", "other/b.py"]):
            self.commit_task(t, path)
            self.call("finish", "--task", t["id"])
        self.write(tasks[1]["worktree"], "untracked", "keep")
        result = self.call("cleanup", "--all", code=1)
        self.assertEqual(result["cleaned"], ["one"])
        self.assertEqual(result["blocked"][0]["task"], "two")
        self.assertTrue((Path(tasks[1]["worktree"]) / "untracked").exists())

    def test_gate_requires_integration_and_evidence(self):
        self.init([self.task("one", ["src"], checks=["unit"])], integration_checks=["integration"])
        t = self.claim()
        self.commit_task(t, "src/app.py")
        self.call("finish", "--task", "one", code=2)
        evidence = self.write(self.parent, "evidence.json", '{"unit":"local test exit 0"}')
        self.call("finish", "--task", "one", "--evidence", str(evidence))
        self.assertEqual(self.call("gate", code=1)["missing_tasks"], ["one"])
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        self.call("gate", code=1)
        self.assertEqual(self.call("gate", code=1)["audit_status"], "missing")
        self.write(self.repo, "unrelated.txt", "extra\n")
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "-qm", "unrelated")
        self.assertEqual(self.call("gate", code=1)["outside_scope"],
                         ["unrelated.txt"])

    def test_gate_requires_trusted_repo_policy_checks(self):
        self.write(self.repo, ".engineering-governance.json",
                   '{"version":1,"required_checks":["repo-tests"]}')
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "-qm", "trusted governance")
        self.base = self.git(self.repo, "rev-parse", "HEAD")
        self.init([self.task("one", ["src"])], code=2)
        self.init([self.task("one", ["src"])], check=f"repo-tests={sys.executable} -c pass")
        t = self.claim()
        self.commit_task(t, "src/a.py")
        self.call("finish", "--task", "one")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        self.assertEqual(self.call("gate", code=1)["evidence"][0]["status"], "not_run")
        self.assertEqual(self.call("gate", code=1)["audit_status"], "missing")

    def test_protected_change_preserves_review_required(self):
        t = self.start_one("AGENTS.md")
        self.commit_task(t, "AGENTS.md")
        self.assertEqual(self.call("finish", "--task", "one")["status"], "review_required")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        self.assertEqual(self.call("gate", code=3)["status"], "review_required")

    def test_collision_never_overwrites_worktree(self):
        self.init([self.task("one", ["src"])])
        path = self.parent / "repo-fleet-worktrees" / "demo" / "one"
        self.write(path, "keep.txt", "keep")
        self.claim(code=2)
        self.assertEqual((path / "keep.txt").read_text(), "keep")

    def prepare_audit(self, scope="src", required=("unit",), exit_code=0):
        self.init([self.task("one", [scope])], integration_checks=list(required),
                  check=f"unit={sys.executable} -c 'raise SystemExit({exit_code})'")
        t = self.claim()
        head = self.commit_task(t, scope if "." in scope else scope + "/a.txt")
        self.call("finish", "--task", "one")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        return head

    def close_audit(self, review=None, command=None, code=0):
        data = {"commit": self.git(self.repo, "rev-parse", "integration"), "reviewer": "peer",
                "provider": "beta",
                "coverage": "Checked regression cases", "verdict": "pass", "findings": []}
        data.update(review or {})
        path = self.write(self.parent, "review.json", json.dumps(data))
        return self.call("close", "--review", str(path), "--check",
                         "unit=" + (command or f"{sys.executable} -c 'raise SystemExit(0)'"), code=code)

    def test_detached_snapshot_and_cleanup(self):
        head = self.prepare_audit()
        audit = self.close_audit()
        self.assertEqual(audit["commit"], head)
        self.assertEqual(audit["checks"]["unit"]["exit_code"], 0)
        self.assertTrue(audit["cleaned"])
        self.assertFalse(Path(audit["worktree"]).exists())
        self.assertEqual(self.call("gate")["status"], "pass")

    def test_review_must_be_independent_current_and_complete(self):
        self.prepare_audit()
        for bad in ({"commit": self.base}, {"reviewer": "dev-one"}, {"verdict": "maybe"},
                    {"coverage": " "}, {"findings": "none"}, {"command": "echo"}):
            self.close_audit(bad, code=2)
        self.call("gate", code=1)

    def test_open_findings_override_pass_and_invalidate_prior_audit(self):
        self.prepare_audit()
        self.close_audit()
        self.close_audit({"findings": ["missing case"]}, code=1)
        self.assertEqual(self.call("gate", code=1)["audit_status"], "fail")

    def test_audit_rejects_mutation_and_retains_worktree(self):
        cmd = f"""{sys.executable} -c "open('marker','w').close()" """
        self.init([self.task("one", ["src"])], check="unit=" + cmd)
        t = self.claim()
        self.commit_task(t, "src/app.py")
        self.call("finish", "--task", "one")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        audit = self.close_audit(command=cmd, code=1)
        self.assertFalse(audit["unchanged"])
        self.assertTrue((Path(audit["worktree"]) / "marker").exists())
        self.assertFalse((self.repo / "marker").exists())
        self.call("gate", code=1)

    def test_no_audit_before_integration_or_missing_checks(self):
        self.init([self.task("one", ["src"])], integration_checks=["lint"])
        self.close_audit(code=2)
        t = self.claim()
        self.commit_task(t, "src/a.txt")
        self.call("finish", "--task", "one")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        result = self.close_audit(code=2)
        self.assertIn("Missing trusted check", result["message"])

    def test_protected_change_requires_human_review(self):
        self.prepare_audit("AGENTS.md")
        result = self.close_audit(code=3)
        self.assertEqual(result["status"], "review_required")
        self.assertNotIn("checks", result)

    def test_repair_preserves_scope_dependencies_and_audit_history(self):
        self.prepare_audit()
        self.close_audit({"verdict": "fail"}, code=1)
        plan = self.write(self.parent, "repair.json", json.dumps({
            "version": 1, "fleet": "demo", "tasks": [self.task("fix", ["other"])]}))
        self.call("repair", "--plan", str(plan), code=2)
        plan.write_text(json.dumps({"version": 1, "fleet": "demo",
                                    "tasks": [self.task("fix", ["src/a.txt"])]}))
        repaired = self.call("repair", "--plan", str(plan))
        self.assertEqual(repaired["repair_count"], 1)
        self.assertEqual(repaired["tasks"]["fix"]["depends_on"], ["one"])
        self.assertEqual(repaired["audit_history"][0]["status"], "fail")
        t = self.claim("fix")
        self.commit_task(t, "src/a.txt", "repair\n")
        self.call("finish", "--task", "fix")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        self.assertEqual(self.close_audit()["status"], "pass")

    def test_failed_measured_check_cannot_be_replaced(self):
        self.prepare_audit(exit_code=7)
        self.close_audit(None, f"{sys.executable} -c 'raise SystemExit(7)'", 1)
        self.assertEqual(self.call("gate", code=1)["audit_status"], "fail")
        self.assertIn("pinned", self.close_audit(code=2)["message"])
        self.assertEqual(self.call("gate", code=1)["audit_status"], "fail")

    def test_pass_expires_on_head_change(self):
        self.prepare_audit()
        self.close_audit()
        self.assertEqual(self.call("gate")["status"], "pass")
        self.git(self.repo, "commit", "--allow-empty", "-qm", "new head")
        self.assertEqual(self.call("status")["audit"]["status"], "stale")
        self.assertEqual(self.call("gate", code=1)["audit_status"], "stale")

    def test_reverted_delivery_is_blocked(self):
        head = self.prepare_audit()
        self.git(self.repo, "revert", "--no-edit", head)
        self.assertEqual(self.call("gate", code=1)["cancelled_tasks"], ["one"])
        self.assertIn("non-empty", self.close_audit(code=2)["message"])

    def test_partial_revert_requires_owner(self):
        head = self.prepare_audit()
        self.write(self.repo, "src/extra", "other")
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "-qm", "other")
        self.git(self.repo, "revert", "--no-edit", head)
        self.assertEqual(self.call("gate", code=3)["cancelled_tasks"], ["one"])
        self.close_audit(code=3)

    def test_moving_integration_during_checks_blocks_delivery(self):
        cmd = "unit=git update-ref refs/heads/integration " + self.base
        self.init([self.task("one", ["src"])], check=cmd)
        t = self.claim()
        self.commit_task(t, "src/a.py")
        self.call("finish", "--task", "one")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        audit = self.close_audit(command=cmd.split("=", 1)[1], code=1)
        self.assertEqual(audit["checks"]["unit"]["exit_code"], 0)
        self.call("gate", code=1)

    def test_gate_rejects_external_evidence(self):
        r = subprocess.run([sys.executable, str(SCRIPT), "--fleet", "demo", "gate",
                            "--evidence", "ok.json"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 2)
        self.assertIn("unrecognized arguments", r.stderr)

    def test_protected_dependency_waits_for_exact_owner_record(self):
        self.init([self.task("a", ["AGENTS.md"]), self.task("b", ["src"], depends_on=["a"])])
        t = self.claim("a")
        head = self.commit_task(t, "AGENTS.md")
        self.call("finish", "--task", "a")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        self.assertEqual(self.call("status")["tasks"]["b"]["blocked_by"][0]["reason"], "owner_review")
        self.claim("b", code=2)
        args = ("approve", "--task", "a", "--record", "owner review #42", "--commit")
        self.call(*args, self.base, code=2)
        self.call(*args, head)
        self.assertEqual(self.claim("b")["base"], head)
        self.call("gate", code=1)


if __name__ == "__main__":
    unittest.main()
