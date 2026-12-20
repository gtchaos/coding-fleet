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

    def call(self, *args, repo=None, code=0, env=None):
        r = subprocess.run([sys.executable, str(SCRIPT), "--repo", str(repo or self.repo),
                            "--fleet", "demo", *args], capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, code, r.stdout + r.stderr)
        return json.loads(r.stdout)

    def task(self, tid, paths, **kw):
        return {"id": tid, "goal": f"Implement {tid}", "paths": paths, **kw}

    def init(self, tasks, code=0, check=None, **kw):
        path = self.write(self.parent, "plan.json", json.dumps({
            "version": 1, "fleet": "demo", "tasks": tasks, **kw}))
        name = (kw.get("integration_checks") or ["unit"])[0]
        return self.call("init", "--plan", str(path), "--base", self.base,
                         "--integration-ref", "integration", "--check",
                         check or f"{name}={sys.executable} -c pass", code=code)

    def commit_task(self, task, path, content="new\n"):
        self.write(task["worktree"], path, content)
        self.git(task["worktree"], "add", ".")
        self.git(task["worktree"], "commit", "-qm", "task")
        return self.git(task["worktree"], "rev-parse", "HEAD")

    def start_one(self, path="src"):
        self.init([self.task("one", [path])])
        return self.call("schedule")["started"][0]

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
        tasks = self.call("schedule", "--limit", "2")["started"]
        self.assertEqual([t["id"] for t in tasks], ["one", "three"])
        self.assertEqual(self.call("schedule", "--limit", "2")["started"], [])
        self.assertEqual(self.call("status")["tasks"]["two"]["blocked_by"],
                         [{"task": "one", "reason": "not_finished"}])
        one = tasks[0]
        head = self.commit_task(one, "src/app.py", "first\n")
        self.call("finish", "--task", "one", repo=one["worktree"])
        self.assertEqual(self.call("status")["tasks"]["two"]["blocked_by"],
                         [{"task": "one", "reason": "not_integrated"}])
        self.assertEqual(self.call("schedule", "--limit", "2")["started"], [])
        self.git(self.repo, "merge", "--ff-only", one["branch"])
        two = self.call("schedule", "--limit", "2")["started"][0]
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
        tasks = self.call("schedule")["started"]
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
        t = self.call("schedule")["started"][0]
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
        t = self.call("schedule")["started"][0]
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
        self.call("schedule", code=2)
        self.assertEqual((path / "keep.txt").read_text(), "keep")

    def test_dispatch_multiple_agent_commands(self):
        self.init([self.task("one", ["a.txt"], agent="codex"),
                   self.task("two", ["b.txt"], agent="claude")])
        # Local stand-ins for different authorized CLI hosts; no real model or network.
        worker = ("import os,json,sys,pathlib,subprocess,time;"
                  "t=json.loads(os.environ['EG_TASK_CONTRACT']);"
                  "assert t['agent']==sys.argv[1];"
                  "assert 'approved task contract' in sys.argv[2];"
                  "barrier=pathlib.Path(sys.argv[3]);(barrier/t['agent']).touch();"
                  "deadline=time.monotonic()+5;\n"
                  "while len(list(barrier.iterdir()))<2 and time.monotonic()<deadline: time.sleep(.02)\n"
                  "assert len(list(barrier.iterdir()))==2, 'not concurrent';"
                  "pathlib.Path(t['paths'][0]).write_text(t['agent']+'\\n');"
                  "subprocess.run(['git','add','.'],check=True);"
                  "subprocess.run(['git','commit','-qm','mock agent'],check=True)")
        barrier = self.parent / "barrier"
        barrier.mkdir()
        env = self.fake_hosts("codex", "claude")
        for name in ("codex", "claude"):
            binary = Path(env["PATH"]) / name
            binary.write_text(f"#!{sys.executable}\nimport sys\nsys.argv = [sys.argv[0], {name!r}, sys.argv[-1], {str(barrier)!r}]\n" + worker)
        r = self.call("dispatch", "--host", "codex", "--host", "claude", "--limit", "2", env=env)
        self.assertEqual([a["exit_code"] for a in r["executions"]], [0, 0])
        state = self.call("status")
        for tid, filename, label in (("one", "a.txt", "codex"), ("two", "b.txt", "claude")):
            t = state["tasks"][tid]
            self.assertEqual((Path(t["worktree"]) / filename).read_text(), label + "\n")
            self.assertEqual(t["execution"]["exit_code"], 0)
            self.call("finish", "--task", tid)

    def fake_hosts(self, *hosts):
        """Use isolated PATH and local fake CLI binaries; never invoke real models."""
        directory = self.parent / "bin"
        directory.mkdir(exist_ok=True)
        git = directory / "git"
        if not git.exists():
            git.symlink_to(shutil.which("git"))
        for host in hosts:
            p = self.write(directory, host, f"#!{sys.executable}\n" + (
                "import json,os,sys,pathlib\n"
                "t=json.loads(os.environ['EG_TASK_CONTRACT'])\n"
                "pathlib.Path(t['paths'][0]).write_text(json.dumps(sys.argv[1:]))\n"))
            p.chmod(0o755)
        return dict(os.environ, PATH=str(directory))

    def test_host_authored_plan_dispatch(self):
        env = self.fake_hosts("codex")
        self.init([self.task("one", ["a.txt"], profile="deep", model="known-model")])
        result = self.call("dispatch", env=env)["executions"][0]
        self.assertEqual(result["selection"]["host"], "codex")
        self.assertEqual(result["selection"]["model"], "known-model")
        self.assertEqual(result["selection"]["requested_effort"], "high")
        t = self.call("status")["tasks"]["one"]
        flags = json.loads((Path(t["worktree"]) / "a.txt").read_text())
        self.assertIn("model_reasoning_effort=high", flags)
        self.assertIn("known-model", flags)

    @unittest.skipIf(os.name == "nt", "Requires POSIX executable fixtures")
    def test_auto_per_task_effort_and_default_model(self):
        env = self.fake_hosts("codex")
        self.init([self.task("docs", ["a.txt"], profile="fast"),
                   self.task("ordinary", ["b.txt"]),
                   self.task("critical", ["c.txt"], profile="deep", model="strong-model")])
        r = self.call("dispatch", env=env)["executions"]
        self.assertEqual([x["selection"]["requested_effort"] for x in r], ["low", "medium", "high"])
        self.assertEqual([x["selection"]["model"] for x in r], ["host_default", "host_default", "strong-model"])

    @unittest.skipIf(os.name == "nt", "Requires POSIX executable fixtures")
    def test_auto_explicit_cross_host_routes_and_variants(self):
        env = self.fake_hosts("codex", "claude", "opencode")
        self.init([self.task("a", ["a.txt"], profile="fast", agent="codex"),
                   self.task("b", ["b.txt"], profile="deep", agent="claude", model="opus", effort="high"),
                   self.task("c", ["c.txt"], profile="balanced", agent="opencode",
                             model="provider/model#medium")])
        # Ambiguous/unauthorized host sets never launch or allocate worktrees.
        self.call("dispatch", env=env, code=2)
        self.call("dispatch", "--host", "codex", env=env, code=2)
        self.assertTrue(all(t["status"] == "pending" for t in self.call("status")["tasks"].values()))
        r = self.call("dispatch", "--host", "codex", "--host", "claude", "--host",
                      "opencode", env=env)["executions"]
        self.assertEqual([x["selection"]["host"] for x in r], ["codex", "claude", "opencode"])
        self.assertEqual(r[1]["selection"]["effort_flag"], "high")
        self.assertEqual(r[2]["selection"]["model"], "provider/model#medium")
        self.assertIsNone(r[2]["selection"]["effort_flag"])

    @unittest.skipIf(os.name == "nt", "Requires POSIX executable fixtures")
    def test_auto_missing_opencode_variant_fails_without_fallback(self):
        env = self.fake_hosts("opencode")
        self.init([self.task("one", ["a.txt"], profile="deep")])
        r = self.call("dispatch", env=env, code=2)
        self.assertIn("known model#variant", r["message"])
        self.assertEqual(self.call("status")["tasks"]["one"]["status"], "pending")

    @unittest.skipIf(os.name == "nt", "Requires POSIX executable fixtures")
    def test_coordinator_escalation_persists_without_silent_downgrade(self):
        env = self.fake_hosts("codex")
        self.init([self.task("one", ["a.txt"], profile="fast")])
        self.call("schedule")
        self.call("run", "--task", "one", env=env)
        self.call("run", "--task", "one", "--profile", "deep", "--model", "strong-model", env=env)
        self.call("run", "--task", "one", "--profile", "fast", env=env, code=2)
        r = self.call("run", "--task", "one", env=env)
        self.assertEqual(r["selection"]["profile"], "deep")
        self.assertEqual(r["selection"]["model"], "strong-model")
        self.assertEqual(r["selection"]["requested_effort"], "high")

    def test_invalid_model_and_effort_below_profile(self):
        self.init([self.task("one", ["src"], profile="deep", model="--danger")], code=2)
        self.init([self.task("one", ["src"], profile="deep", effort="low")], code=2)

    def test_invalid_profile_rejected(self):
        result = self.init([self.task("one", ["src"], profile="turbo")], code=2)
        self.assertIn("Invalid profile", result["message"])

    def test_failed_cli_can_be_retried(self):
        self.start_one()
        env = self.fake_hosts("codex")
        binary = Path(env["PATH"]) / "codex"
        binary.write_text(f"#!{sys.executable}\nraise SystemExit(7)")
        self.call("run", "--task", "one", env=env, code=1)
        self.call("finish", "--task", "one", code=2)
        self.call("fail", "--task", "one", "--reason", "agent exited 7")
        self.assertEqual(self.call("status")["tasks"]["one"]["status"], "failed")
        self.call("retry", "--task", "one")
        binary.write_text(f"#!{sys.executable}\npass")
        self.call("run", "--task", "one", env=env)
        self.assertEqual(self.call("status")["tasks"]["one"]["execution"]["exit_code"], 0)

    def test_discovery_does_not_call_installed_hosts(self):
        env = self.fake_hosts("codex", "gemini", "opencode")
        rows = self.call("discover", env=env)["hosts"]
        self.assertEqual({h["host"] for h in rows if h["installed"]},
                         {"codex", "gemini", "opencode", "deepseek"})
        self.assertTrue(all(h["authentication"] == "unverified" for h in rows))

    def test_coordinator_selected_cross_host_routes(self):
        env = self.fake_hosts("codex", "gemini")
        self.init([self.task("one", ["a.txt"], agent="codex"), self.task("two", ["b.txt"], profile="fast", agent="gemini")])
        r = self.call("dispatch", "--host", "codex", "--host", "gemini", env=env)["executions"]
        self.assertEqual([x["selection"]["host"] for x in r], ["codex", "gemini"])
        self.assertEqual(r[1]["selection"]["model"], "flash")
        self.assertIsNone(r[1]["selection"]["effort_flag"])

    def audit_hosts(self, verdict="pass", mutation=False):
        env = self.fake_hosts("codex", "gemini", "opencode")
        for host in ("codex", "gemini", "opencode"):
            binary = Path(env["PATH"]) / host
            binary.write_text(f"#!{sys.executable}\n" + (
                "import json, pathlib, sys, os\n"
                "if sys.argv[1:3] == ['models', 'deepseek']:\n"
                "    print('deepseek/deepseek-v4-flash\\ndeepseek/deepseek-v4-pro')\n"
                "    sys.exit(0)\n"
                "if 'EG_TASK_CONTRACT' in os.environ:\n"
                "    task=json.loads(os.environ['EG_TASK_CONTRACT'])\n"
                "    pathlib.Path(task['paths'][0]).write_text(json.dumps(sys.argv[1:]))\n"
                "    sys.exit(0)\n"
                "assert 'Read-only' in sys.argv[-1]\n"
                + ("pathlib.Path('mutated.txt').write_text('bad')\n" if mutation and host == "gemini" else "")
                + f"response={{'verdict':{verdict!r},'findings':[]}}\n"
                + ("print(json.dumps({'type':'text','part':{'text':json.dumps(response)}}))\n"
                   if host == "opencode" else "print(json.dumps(response))\n")))
        return env

    def test_deepseek_catalog_discovery_and_dispatch(self):
        env = self.audit_hosts()
        catalog = self.call("discover", "--host", "deepseek", env=env)["hosts"][0]
        self.assertEqual(catalog["models"], ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-pro"])
        self.init([self.task("fast", ["a.txt"], profile="fast", agent="deepseek"),
                   self.task("deep", ["b.txt"], profile="deep", agent="deepseek")])
        r = self.call("dispatch", "--host", "deepseek", env=env)["executions"]
        self.assertEqual([x["selection"]["model"] for x in r],
                         ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-pro"])

    def test_deepseek_rejects_unlisted_model_and_effort(self):
        env = self.audit_hosts()
        self.init([self.task("one", ["a.txt"], profile="deep", agent="deepseek",
                             model="deepseek/unknown")])
        result = self.call("dispatch", "--host", "deepseek", env=env, code=2)
        self.assertIn("not in the discovered catalog", result["message"])
        self.assertEqual(self.call("status")["tasks"]["one"]["status"], "pending")

    def prepare_audit(self, scope="src", required=("unit",), exit_code=0):
        self.init([self.task("one", [scope], agent="codex")], integration_checks=list(required),
                  check=f"unit={sys.executable} -c 'raise SystemExit({exit_code})'")
        t = self.call("schedule")["started"][0]
        head = self.commit_task(t, scope if "." in scope else scope + "/a.txt")
        self.call("finish", "--task", "one", "--host", "codex")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        return head

    def close_audit(self, env, command=None, code=0):
        command = command or f"{sys.executable} -c 'raise SystemExit(0)'"
        return self.call("close", "--host", "codex", "--host", "gemini", "--host", "deepseek",
                         "--check", "unit=" + command, code=code, env=env)

    def test_independent_close_uses_snapshot_and_real_exit_codes(self):
        head = self.prepare_audit()
        result = self.close_audit(self.audit_hosts())
        self.assertEqual(result["commit"], head)
        self.assertEqual(result["status"], "pass")
        self.assertEqual(result["roles"]["review"]["selection"]["host"], "gemini")
        self.assertEqual(result["roles"]["test"]["selection"]["host"], "deepseek")
        self.assertEqual(result["roles"]["test"]["checks"]["unit"]["exit_code"], 0)
        self.assertTrue(all(r["cleaned"] for r in result["roles"].values()))
        self.assertEqual(self.call("status")["audit"]["status"], "pass")
        self.assertEqual(self.git(self.repo, "rev-parse", "HEAD"), head)

    def test_failed_measured_test_cannot_be_overridden_by_agent(self):
        self.prepare_audit(exit_code=7)
        result = self.close_audit(self.audit_hosts(), f"{sys.executable} -c 'raise SystemExit(7)'", 1)
        self.assertEqual(result["status"], "fail")
        self.assertEqual(result["roles"]["test"]["verdict"], "pass")
        self.assertEqual(result["roles"]["test"]["checks"]["unit"]["exit_code"], 7)

    def test_invalid_verdict_and_unauthorized_role_fail_closed(self):
        self.prepare_audit()
        env = self.audit_hosts("unknown")
        result = self.close_audit(env, None, 1)
        self.assertEqual(result["roles"]["review"]["verdict"], "fail")
        self.call("close", "--host", "codex", "--reviewer", "gemini",
                  "--check", f"unit={sys.executable} -c 'raise SystemExit(0)'", code=2, env=env)

    def test_audit_rejects_mutation_and_retains_worktree(self):
        self.prepare_audit()
        result = self.close_audit(self.audit_hosts(mutation=True), None, 1)
        review = result["roles"]["review"]
        self.assertFalse(review["unchanged"])
        self.assertTrue((Path(review["worktree"]) / "mutated.txt").exists())

    def test_no_audit_before_integration_or_missing_checks(self):
        self.init([self.task("one", ["src"])], integration_checks=["lint"])
        self.close_audit(self.audit_hosts(), None, 2)
        t = self.call("schedule")["started"][0]
        self.commit_task(t, "src/a.txt")
        self.call("finish", "--task", "one")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        result = self.close_audit(self.audit_hosts(), None, 2)
        self.assertIn("Missing trusted check", result["message"])

    def test_protected_change_requires_human_review(self):
        self.prepare_audit("AGENTS.md")
        result = self.close_audit(self.audit_hosts(), None, 3)
        self.assertEqual(result["status"], "review_required")
        self.assertNotIn("roles", result)

    def test_repair_preserves_scope_dependencies_and_audit_history(self):
        self.prepare_audit()
        self.close_audit(self.audit_hosts("fail"), None, 1)
        plan = self.write(self.parent, "repair.json", json.dumps({
            "version": 1, "fleet": "demo", "tasks": [self.task("fix", ["other"])]}))
        self.call("repair", "--plan", str(plan), code=2)
        plan.write_text(json.dumps({"version": 1, "fleet": "demo",
                                    "tasks": [self.task("fix", ["src/a.txt"])]}))
        repaired = self.call("repair", "--plan", str(plan))
        self.assertEqual(repaired["repair_count"], 1)
        self.assertEqual(repaired["tasks"]["fix"]["depends_on"], ["one"])
        self.assertEqual(repaired["audit_history"][0]["status"], "fail")
        t = self.call("schedule")["started"][0]
        self.commit_task(t, "src/a.txt", "repair\n")
        self.call("finish", "--task", "fix")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        self.assertEqual(self.close_audit(self.audit_hosts())["status"], "pass")


    def test_close_failure_beats_evidence_and_stale_pass(self):
        self.prepare_audit(exit_code=7)
        env = self.audit_hosts()
        self.close_audit(env, f"{sys.executable} -c 'raise SystemExit(7)'", 1)
        self.assertEqual(self.call("gate", code=1)["audit_status"], "fail")
        self.assertEqual(self.call("next")["next_action"], "repair")
        self.assertIn("pinned", self.close_audit(env, code=2)["message"])
        self.assertEqual(self.call("gate", code=1)["audit_status"], "fail")

    def test_pass_expires_on_head_change(self):
        self.prepare_audit()
        self.close_audit(self.audit_hosts())
        self.assertEqual(self.call("gate")["status"], "pass")
        self.assertEqual(self.call("next")["next_action"], "prepare_pr")
        self.git(self.repo, "commit", "--allow-empty", "-qm", "new head")
        self.assertEqual(self.call("status")["audit"]["status"], "stale")
        self.assertEqual(self.call("gate", code=1)["audit_status"], "stale")
        self.assertEqual(self.call("next")["next_action"], "close")

    def test_reverted_delivery_is_blocked(self):
        head = self.prepare_audit()
        self.git(self.repo, "revert", "--no-edit", head)
        self.assertEqual(self.call("gate", code=1)["cancelled_tasks"], ["one"])
        self.assertIn("non-empty", self.close_audit(self.audit_hosts(), None, 2)["message"])

    def test_partial_revert_requires_owner(self):
        head = self.prepare_audit()
        self.write(self.repo, "src/extra", "other")
        self.git(self.repo, "add", ".")
        self.git(self.repo, "commit", "-qm", "other")
        self.git(self.repo, "revert", "--no-edit", head)
        self.assertEqual(self.call("gate", code=3)["cancelled_tasks"], ["one"])
        self.close_audit(self.audit_hosts(), None, 3)

    def test_reject_developer_review_and_mark_single_host(self):
        self.prepare_audit()
        args = ("close", "--host", "codex", "--check", f"unit={sys.executable} -c 'raise SystemExit(0)'")
        env = self.audit_hosts()
        self.call(*args, "--host", "gemini", "--reviewer", "codex", env=env, code=2)
        self.assertEqual(self.call(*args, env=env)["independence"], "limited")

    def test_exclusive_resources_follow_dependency_order(self):
        key = ["resource:db"]
        self.init([self.task("later", ["a"], depends_on=["first"], contracts=key),
                   self.task("first", ["b"], contracts=key),
                   self.task("last", ["c"], contracts=key),
                   self.task("other", ["d"], contracts=["resource:port-88"])])
        self.assertEqual(self.call("next")["tasks"], ["first", "other"])
        self.assertEqual(self.call("status")["tasks"]["last"]["depends_on"], ["later"])
        self.assertEqual([t["id"] for t in self.call("schedule")["started"]], ["first", "other"])

    def test_recover_only_abandoned_worker(self):
        import fcntl
        t = self.start_one()
        directory = self.repo / ".git/engineering-governance/fleets/demo"
        state = self.call("status")
        state["tasks"]["one"]["status"] = "running"
        state["tasks"]["one"]["execution"] = {"status": "running"}
        self.write(directory, "state.json", json.dumps(state))
        dirty = self.write(t["worktree"], "src/file", "preserve")
        with (directory / "worker-one").open("a") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            self.assertEqual(self.call("next")["next_action"], "wait")
            self.call("recover", code=2)
        self.assertEqual(self.call("next")["next_action"], "recover")
        self.assertEqual(self.call("recover")["recovered"], ["one"])
        self.assertEqual(self.call("next")["next_action"], "retry")
        self.assertEqual(dirty.read_text(), "preserve")

    def test_no_provider_guessing(self):
        env = self.fake_hosts("gemini", "codex")
        self.init([self.task("one", ["a"], profile="deep")])
        self.call("dispatch", "--host", "gemini", "--host", "codex", env=env, code=2)
        self.assertEqual(self.call("status")["tasks"]["one"]["status"], "pending")

    def test_reject_unsupported_selection(self):
        self.init([self.task("one", ["a"], agent="gemini", effort="high")])
        self.call("dispatch", env=self.fake_hosts("gemini"), code=2)

    def test_gate_rejects_external_evidence(self):
        r = subprocess.run([sys.executable, str(SCRIPT), "--fleet", "demo", "gate",
                            "--evidence", "ok.json"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 2)
        self.assertIn("unrecognized arguments", r.stderr)


    def test_protected_dependency_waits_for_exact_owner_record(self):
        self.init([self.task("a", ["AGENTS.md"]), self.task("b", ["src"], depends_on=["a"])])
        t = self.call("schedule")["started"][0]
        head = self.commit_task(t, "AGENTS.md")
        self.call("finish", "--task", "a")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        self.assertEqual(self.call("schedule")["started"], [])
        self.assertEqual(self.call("dispatch", env=self.fake_hosts("codex"))["executions"], [])
        self.assertEqual(self.call("next")["next_action"], "owner_review")
        args = ("approve", "--task", "a", "--record", "owner review #42", "--commit")
        self.call(*args, self.base, code=2)
        self.call(*args, head)
        self.assertEqual(self.call("next")["tasks"], ["b"])

    def test_native_handoff_never_relaunches_committed_work(self):
        t = self.start_one()
        self.assertEqual(t["status"], "allocated")
        self.assertEqual(self.call("next")["next_action"], "handoff")
        self.commit_task(t, "src/file")
        self.assertEqual(self.call("next")["next_action"], "finish")
        self.call("run", "--task", "one", env=self.fake_hosts("codex"), code=2)
        self.call("finish", "--task", "one", "--host", "codex")
        self.assertEqual(self.call("status")["tasks"]["one"]["developers"], ["codex"])

    def test_dispatch_only_resolves_current_wave(self):
        self.init([self.task("a", ["a"], agent="codex"),
                   self.task("b", ["b"], agent="gemini", depends_on=["a"]),
                   self.task("c", ["c"], agent="gemini")])
        result = self.call("dispatch", "--host", "codex", "--host", "gemini",
                           "--limit", "1", env=self.fake_hosts("codex"))
        self.assertEqual([r["task"] for r in result["executions"]], ["a"])

    def test_whole_wave_preflight(self):
        self.init([self.task("a", ["a"]), self.task("b", ["b"])])
        self.git(self.repo, "branch", "fleet/demo/b")
        self.call("schedule", code=2)
        self.assertTrue(all(t["status"] == "pending" for t in self.call("status")["tasks"].values()))
        self.assertFalse((self.parent / "repo-fleet-worktrees/demo/a").exists())

    def test_worker_timeout_requires_explicit_retry(self):
        self.init([self.task("one", ["src"])])
        env = self.fake_hosts("codex")
        (Path(env["PATH"]) / "codex").write_text(f"#!{sys.executable}\nimport time; time.sleep(30)")
        result = self.call("dispatch", "--timeout", "1", env=env, code=1)
        self.assertEqual(result["executions"][0]["status"], "timed_out")
        self.assertEqual(self.call("next")["next_action"], "retry")
        self.call("finish", "--task", "one", code=2)
        self.assertEqual(self.call("retry", "--task", "one")["status"], "allocated")


if __name__ == "__main__":
    unittest.main()
