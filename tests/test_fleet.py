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
        if args[0] in ("launch", "finish", "recover") and "--task" in args and "--worker" not in args:
            args = (*args, "--worker", "dev-" + args[args.index("--task") + 1])
        r = subprocess.run([sys.executable, str(SCRIPT), "--repo", str(repo or self.repo),
                            "--fleet", "demo", *args], capture_output=True, text=True)
        self.assertIn(r.returncode, code if isinstance(code, tuple) else (code,), r.stdout + r.stderr)
        return json.loads(r.stdout)

    def task(self, tid, paths, **kw):
        return {"id": tid, "goal": f"Implement {tid}", "paths": paths, **kw}

    def init(self, tasks, code=0, check=None, providers=("alpha",), limit=None, integration="integration", routes=(), **kw):
        path = self.write(self.parent, "plan.json", json.dumps({
            "version": 1, "fleet": "demo", "tasks": tasks, **kw}))
        name = (kw.get("integration_checks") or ["unit"])[0]
        flags = [arg for provider in providers for arg in ("--provider", provider)]
        flags.extend(arg for route in routes for arg in ("--review-route", route))
        if limit is not None:
            flags += ["--max-workers", str(limit)]
        return self.call("init", *flags, "--plan", str(path), "--base", self.base,
                         "--integration-ref", integration, "--check",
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

    def brief(self):
        return subprocess.check_output([sys.executable, str(SCRIPT), "--repo", str(self.repo),
                                        "--fleet", "demo", "status", "--brief"], text=True)

    def test_brief_separates_assignment_from_execution(self):
        self.local_tools("codex", "claude")
        self.init([self.task("one", ["src"]), self.task("two", ["docs"], depends_on=["one"])],
                  providers=["openai", "anthropic"])
        self.claim(provider="anthropic")
        before = self.call("status")
        output = self.brief()
        self.assertIn("one · Implement one · assigned", output)
        self.assertIn("🟠 Anthropic", output)
        self.assertIn("dev-one · src", output)
        self.assertIn("one/not_finished", output)
        self.assertIn("review not_run", output)
        self.assertNotIn("running", output)
        self.assertEqual(self.call("status"), before)
        self.worker_output("src/a", commit=True, cli="claude")
        self.call("launch", "--task", "one", "--provider", "anthropic", "--model", "example", "--effort", "high")
        output = self.brief()
        self.assertIn("awaiting finish", output)
        self.assertIn("requested model example · effort high · observed model ? · effort ?", output)
        self.assertNotIn("output.log", output)
        self.call("finish", "--task", "one")
        self.assertIn("accepted", self.brief())

    def test_bind_native_reference_and_guard_resume(self):
        self.init([self.task("one", ["src"])])
        self.claim()
        args = ["--task", "one", "--worker", "dev-one", "--session"]
        self.call("bind", *args, "/root/agent")
        self.assertIn("host reference /root/agent (host only)", self.brief())
        self.assertIn("host · model ? · effort ?", self.brief())
        self.call("bind", *args, "/root/agent", "--model", "example", "--effort", "xhigh")
        self.call("bind", *args, "/root/agent", "--model", "bad\nvalue", code=2)
        self.call("bind", *args, "other", code=2)
        self.assertIn("host · model example · effort xhigh", self.brief())
        self.assertIn("host", self.call("resume", *args, "/root/agent", code=2)["message"])

    def test_tokens_replace_native_snapshot_and_survive_handoff(self):
        self.init([self.task("one", ["src"])])
        self.claim()
        args = ["--task", "one", "--worker", "dev-one", "--session", "host-1"]
        self.call("bind", *args, "--tokens", "-1", code=2)
        self.call("bind", *args, "--tokens", "100")
        self.call("bind", *args, "--tokens", "1100")
        self.assertIn("host-1 (host only) · tokens 1,100", self.brief())
        self.call("release", *args, "--native-stopped", "--tokens", "1200")
        self.call("claim", "--task", "one", "--worker", "next")
        self.assertIn("tokens 1,200 (partial)", self.brief())
        self.call("bind", "--task", "one", "--worker", "next", "--session", "host-2", "--tokens", "42")
        self.assertIn("host-2 (host only) · tokens 1,242", self.brief())

    def test_resume_requires_existing_session(self):
        self.local_tools("codex", "claude")
        self.init([self.task("one", ["src"])], providers=["openai", "anthropic"])
        self.claim(provider="openai")
        self.call("resume", "--task", "one", "--worker", "dev-one", "--session", "unknown", code=2)
        self.assertFalse((self.parent / "called").exists())

    def test_brief_hides_stale_review(self):
        self.prepare_audit()
        self.close_audit({"model": "peer-model", "effort": "high", "tokens": 0})
        self.assertIn("review session native-peer · tokens 0", self.brief())
        self.assertIn("host · model peer-model · effort high", self.brief())
        self.assertIn("review pass", self.brief())
        self.git(self.repo, "commit", "--allow-empty", "-qm", "move")
        summary = self.brief()
        self.assertIn("Audit stale", summary)
        self.assertNotIn("review pass", summary)
        self.assertNotIn("peer-model", summary)

    def test_native_fleet_auto_and_peer_review(self):
        self.local_tools("codex", "opencode")
        detected = self.call("discover")
        self.assertNotIn("mode", detected)
        self.assertTrue(detected["opencode"])
        state = self.init([self.task("one", ["src"])], providers=["openai"])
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

    def test_explicit_cross_vendor_no_cli_invocation(self):
        self.local_tools("claude", "gemini", "codex")
        self.assertNotIn("mode", self.call("discover"))
        state = self.init([self.task("one", ["src"])], providers=["openai", "google", "anthropic"])
        self.assertEqual(state["mode"], "cross_provider")
        self.assertEqual(set(state["providers"]), {"anthropic", "google", "openai"})
        self.assertFalse((self.parent / "called").exists())

    def test_launch_hands_off_one_claim_to_real_process(self):
        self.local_tools("codex", "claude", "gemini", "opencode")
        self.init([self.task(key, [key]) for key in ("api", "docs", "tests", "data")],
                  providers=["openai", "anthropic", "google", "deepseek"], limit=4)
        for tid, vendor, cli, flags in (
                ("api", "openai", "codex", ["exec", "--sandbox", "workspace-write"]),
                ("docs", "anthropic", "claude", ["-p"]), ("tests", "google", "gemini", ["-p"]),
                ("data", "deepseek", "opencode", ["run", "--model", "deepseek/test"])):
            t = self.claim(tid, provider=vendor)
            binary = self.parent / "bin" / cli
            binary.write_text(f"#!{sys.executable}\nimport json, os, sys\n"
                              f"open({tid!r}, 'w').write('output')\n"
                              "print(json.dumps([os.getcwd(), sys.argv[1:]]))\n")
            args = ["launch", "--task", tid, "--provider", vendor]
            if cli == "opencode":
                self.call(*args, "--opencode-model", "other/test", code=2)
                args.extend(["--opencode-model", "deepseek/test"])
            result = self.call(*args)
            path, argv = json.loads(Path(result["log"]).read_text())
            self.assertEqual(path, t["worktree"])
            if cli == "claude":
                self.assertEqual(argv[:2], ["--session-id", result["session"]])
                del argv[:2]
                flags = ["--output-format", "json", "-p"]
            elif cli == "codex":
                flags += ["--json"]
            elif cli == "gemini":
                flags = ["--output-format", "stream-json", "-p"]
            else:
                flags += ["--format", "json"]
            self.assertEqual(argv[:-1], flags)
            self.assertIn(t["goal"], argv[-1])
            self.write(path, tid, "pending")
            self.call(*args, code=2)

    def test_multi_provider_pi_and_opencode_workers(self):
        self.local_tools("pi", "opencode")
        cases = [("a", "deepseek", "pi", "--pi-model"),
                 ("b", "moonshotai", "opencode", "--opencode-model"),
                 ("c", "zhipuai", "pi", "--pi-model"),
                 ("d", "minimax", "opencode", "--opencode-model")]
        self.init([self.task(tid, [tid]) for tid, _, _, _ in cases],
                  providers=[vendor for _, vendor, _, _ in cases], routes=["opencode:minimax/test-model"])
        discovery = self.call("discover")
        self.assertTrue(discovery["pi"])
        self.assertTrue(discovery["opencode"])
        for tid, vendor, cli, flag in cases:
            task = self.claim(tid, provider=vendor)
            binary = self.parent / "bin" / cli
            binary.write_text(f"#!{sys.executable}\nimport sys,json\nfrom pathlib import Path\n"
                              f"Path({tid!r}).write_text('worker')\nprint(json.dumps(sys.argv[1:]))\n")
            if cli == "pi":
                self.pi_message(binary, vendor, "test-model")
            result = self.call("launch", "--task", tid, "--provider", vendor,
                               flag, vendor + "/test-model")
            argv = result["argv"][1:]
            self.assertEqual(result["status"], "passed")
            if cli == "pi":
                self.assertEqual(argv[:7], ["--print", "--session-id", result["session"], "--provider", vendor,
                                            "--model", "test-model"])
            else:
                self.assertEqual(argv[:3], ["run", "--model", vendor + "/test-model"])
            self.git(task["worktree"], "add", ".")
            self.git(task["worktree"], "commit", "-qm", "worker")
            self.call("finish", "--task", tid)

    def test_host_selects_per_task_model_and_effort(self):
        self.local_tools("codex", "claude", "pi", "gemini")
        self.init([self.task(i, [i]) for i in "abcd"],
                  providers=["openai", "anthropic", "deepseek", "google"], limit=4)
        for tid, vendor, cli, effort, switch, value in (
                ("a", "openai", "codex", "high", "-c", 'model_reasoning_effort="high"'),
                ("b", "anthropic", "claude", "medium", "--effort", "medium"),
                ("c", "deepseek", "pi", "low", "--thinking", "low")):
            self.claim(tid, provider=vendor)
            self.worker_output(tid, cli=cli)
            if cli == "pi":
                self.pi_message(self.parent / "bin/pi", vendor, "custom")
            model = ["--pi-model", "deepseek/custom"] if cli == "pi" else ["--model", "custom"]
            result = self.call("launch", "--task", tid, "--provider", vendor, *model, "--effort", effort)
            argv = result["argv"]
            self.assertEqual(result["requested"], {"model": model[-1], "effort": effort})
            self.assertIsNone(result["effective"]["effort"])
            self.assertEqual(result["effective"]["model"], model[-1] if cli == "pi" else None)
            self.assertEqual(argv[argv.index(switch) + 1], value)
            self.assertEqual(argv[argv.index("--model") + 1], "custom")
        self.claim("d", provider="google")
        self.call("launch", "--task", "d", "--provider", "google", "--effort", "high", code=2)
        self.assertNotIn("execution", self.call("status")["tasks"]["d"])

    def test_pi_invalid_provider_or_model_fails_closed(self):
        self.local_tools("pi")
        self.init([self.task("one", ["src"])], routes=["pi:openai/test"], providers=["deepseek", "openai"])
        self.claim(provider="deepseek")
        args = ["launch", "--task", "one", "--provider", "deepseek", "--pi-model"]
        for invalid in ("other/model", "deepseek/", "deepseek/--bad"):
            self.call(*args, invalid, code=2)
        self.assertFalse((self.parent / "called").exists())

    def pi_message(self, binary, provider, model, text="'done'"):
        with binary.open("a") as f:
            f.write(f"import json\nprint(json.dumps(dict(type='message_end', message=dict("
                    f"role='assistant', provider={provider!r}, model={model!r}, "
                    f"content=[dict(type='text',text={text})]))))\n")

    def test_pi_review_flags_read_only(self):
        self.local_tools("pi")
        self.init([self.task("one", ["src"])], routes=["pi:openai/test"], providers=["deepseek", "openai"],
                  check="unit=" + sys.executable + " -c pass")
        task = self.claim(provider="deepseek")
        binary = self.parent / "bin/pi"
        binary.write_text(f"#!{sys.executable}\nfrom pathlib import Path\n"
                          "p=Path('src/a');p.parent.mkdir();p.write_text('new')\n")
        self.pi_message(binary, "deepseek", "test")
        self.call("launch", "--task", "one", "--provider", "deepseek",
                  "--pi-model", "deepseek/test")
        self.git(task["worktree"], "add", ".")
        self.git(task["worktree"], "commit", "-qm", "worker")
        self.call("finish", "--task", "one")
        self.git(self.repo, "merge", "--ff-only", task["branch"])
        binary.write_text(f"#!{sys.executable}\nimport sys,json,subprocess\n"
                          "assert sys.argv[sys.argv.index('--thinking')+1] == 'high'\n"
                          "assert '--no-mcp' in sys.argv and 'read,grep,find,ls' in sys.argv\n"
                          "head=subprocess.check_output(['git','rev-parse','HEAD'],text=True).strip()\n"
                          "report=json.dumps(dict(commit=head,verdict='pass',findings=[],coverage='reviewed'))\n")
        self.pi_message(binary, "openai", "test", "report")
        self.call("close", "--provider", "openai", "--reviewer", "peer",
                  "--pi-model", "openai/test", "--effort", "high", "--check", "unit=" + sys.executable + " -c pass")
        self.call("gate")

    def test_launch_cannot_switch_providers_or_replace_native_workers(self):
        self.local_tools("codex", "gemini")
        self.init([self.task("one", ["src"])], providers=["openai", "google"])
        self.claim(provider="openai")
        self.call("launch", "--task", "one", "--provider", "google", code=2)
        self.assertFalse((self.parent / "called").exists())

    def test_path_and_transport_names_never_grant_access(self):
        self.local_tools("codex", "pi", "opencode")
        for providers in ([], ["pi"], ["opencode"], ["openai=other"], ["openai", "openai"]):
            self.init([self.task("one", ["src"])], providers=providers, code=2)
        self.assertFalse((self.parent / "called").exists())

    def test_vendor_aliases_preserve_route_without_inventing_diversity(self):
        state = self.init([self.task("one", ["src"])],
                          providers=["openai", "openai-codex", "company=openai"])
        self.assertEqual(state["mode"], "native")
        self.assertEqual(set(state["vendors"].values()), {"openai"})
        self.claim(provider="company", code=2)
        self.assertFalse(self.claim(provider="openai")["external"])

    def test_alias_cannot_satisfy_cross_vendor_review(self):
        self.local_tools("codex", "pi", "gemini")
        self.init([self.task("one", ["src"])], providers=["openai", "company=openai", "google"])
        t = self.claim(provider="openai")
        self.worker_output("src/a", commit=True)
        self.call("launch", "--task", "one", "--provider", "openai")
        self.call("finish", "--task", "one")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        error = self.call("close", "--provider", "company", "--pi-model", "company/test",
                          "--reviewer", "peer", "--check", f"unit={sys.executable} -c pass", code=2)
        self.assertIn("at least two providers", error["message"])

    def test_native_review_rejects_unapplied_overrides(self):
        self.prepare_audit()
        error = self.call("close", "--review", "unused.json", "--effort", "high",
                          "--check", f"unit={sys.executable} -c 'raise SystemExit(0)'", code=2)
        self.assertIn("native options", error["message"])

    def test_agy_worker_resume_preserves_conversation(self):
        self.local_tools("agy", "codex")
        self.assertIn("agy", self.call("discover")["tools"])
        self.init([self.task("one", ["src"])], providers=["agy", "openai"])
        self.assertEqual(self.call("status")["vendors"]["agy"], "google")
        self.claim(provider="agy")
        sid = "12345678-1234-1234-1234-123456789abc"
        binary = self.parent / "bin/agy"
        init = json.dumps(dict(event="init", conversation_id=sid))
        binary.write_text(f"#!{sys.executable}\nprint({init!r})\n")
        launch = ["launch", "--task", "one", "--provider", "agy"]
        self.call(*launch, "--model", "Claude", code=2)
        first = self.call(*launch, "--model", "Gemini Neon High", "--effort", "high", code=1)
        self.assertEqual(first["session"], sid)
        self.assertIn(sid + " (observed)", self.brief())
        event = json.dumps(dict(event="result", result=dict(status="SUCCESS", conversation_id=sid)))
        binary.write_text(f"#!{sys.executable}\nopen('src','w').write('done')\nprint({event!r})\n")
        second = self.call("resume", "--task", "one", "--worker", "dev-one", "--session", sid)
        self.assertEqual(second["argv"][-3:], ["--conversation", sid, "-p"])
        self.assertEqual(second["requested"], first["requested"])
        self.assertEqual(second["resume_status"], "confirmed")

    def test_agy_independent_review(self):
        self.local_tools("agy", "codex")
        self.init([self.task("one", ["src"])], providers=["openai", "agy"])
        task = self.claim(provider="openai")
        self.worker_output("src/a", commit=True)
        self.call("launch", "--task", "one", "--provider", "openai")
        self.call("finish", "--task", "one")
        self.git(self.repo, "merge", "--ff-only", task["branch"])
        head = self.git(self.repo, "rev-parse", "HEAD")
        review = dict(commit=head, verdict="pass", findings=[], coverage="src")
        sid = "12345678-1234-1234-1234-123456789abc"
        args = ["close", "--provider", "agy", "--model", "Gemini Neon High", "--reviewer", "peer",
                "--check", f"unit={sys.executable} -c pass"]
        for status, code in (("ERROR", 2), ("SUCCESS", 0)):
            result = dict(status=status, response=json.dumps(review), conversation_id=sid,
                          usage=dict(input_tokens=10, output_tokens=2, total_tokens=17))
            output = json.dumps(dict(event="result", result=result))
            (self.parent / "bin/agy").write_text(f"#!{sys.executable}\nprint({output!r})\n")
            self.call(*args, code=code)
        self.assertEqual(self.call("gate")["commit"], head)
        self.assertIn(sid, self.brief())
        self.assertIn("review session " + sid + " · tokens 17", self.brief())
        self.assertIn("✨ Google", self.brief())
        self.assertIn("requested model Gemini Neon High · effort default", self.brief())

    def test_discovery_only_resolves_installed_paths(self):
        self.local_tools("codex", "claude", "gemini", "pi", "opencode", "deepseek")
        info = self.call("discover")
        self.assertEqual(set(info["tools"]), {"openai", "anthropic", "google"})
        for path in [*info["tools"].values(), info["pi"], info["opencode"]]:
            self.assertTrue(Path(path).is_absolute())
        self.assertFalse((self.parent / "called").exists())

    def test_resume_partial_then_handoff_same_tree_and_budget(self):
        self.local_tools("codex", "claude")
        self.init([self.task("one", ["src"])], providers=["openai", "anthropic"])
        first = self.claim(provider="openai")
        sid = "12345678-1234-1234-1234-123456789abc"
        binary = self.parent / "bin/codex"
        binary.write_text(f"""#!{sys.executable}
import sys,json
from pathlib import Path
p=Path("src")
if 'resume' in sys.argv:
    assert sys.argv[-2]=={sid!r} and p.read_text()=='start'
    p.write_text("continued")
else:
    print(json.dumps(dict(type="thread.started",thread_id={sid!r})))
    p.write_text("start")
sys.exit(1)
""")
        launch = ["launch", "--task", "one", "--provider", "openai"]
        self.assertEqual(self.call(*launch, code=1)["session"], sid)
        self.assertEqual(self.call(*launch, code=1)["resume_status"], "unverified")
        self.write(first["worktree"], "cache/private", "local only")
        self.call("release", "--task", "one", "--worker", "dev-one", "--handoff", "Finish the last line")
        current = self.call("claim", "--task", "one", "--provider", "anthropic", "--worker", "next")
        self.assertNotEqual(current["worktree"], first["worktree"])
        self.assertFalse((Path(current["worktree"]) / "cache/private").exists())
        self.assertTrue((Path(first["worktree"]) / "cache/private").exists())
        (self.parent / "bin/claude").write_text(f"""#!{sys.executable}
import sys
from pathlib import Path
assert {sid!r} not in str(sys.argv) and 'Finish the last line' in sys.argv[-1]
assert Path('src').read_text()=='continued'
Path('src').write_text('done')
""")
        self.call("launch", "--task", "one", "--provider", "anthropic", "--worker", "next")
        self.git(current["worktree"], "add", "src")
        self.git(current["worktree"], "commit", "-qm", "completed")
        self.call("finish", "--task", "one", "--worker", "next")
        task = self.call("status")["tasks"]["one"]
        old = task["releases"][0]
        self.assertEqual([r["resume_status"] for r in [*old["attempts"], old["execution"], task["execution"]]],
                         ["fresh", "unverified", "fresh"])

    def test_same_vendor_rotation_rejects_every_stale_request(self):
        self.local_tools("claude", "codex")
        self.init([self.task("one", ["src"])], providers=["openai", "anthropic"])
        t = self.claim(provider="anthropic")
        self.write(t["worktree"], "src", "keep")
        self.call("release", "--task", "one", "--worker", "dev-one", "--quarantine")
        other = self.call("claim", "--task", "one", "--provider", "anthropic", "--worker", "new")
        self.assertNotEqual(other["worktree"], t["worktree"])
        self.assertEqual((Path(t["worktree"]) / "src").read_text(), "keep")
        for action in ("release", "recover", "finish", "launch"):
            flags = ["--provider", "anthropic"] if action == "launch" else []
            error = self.call(action, "--task", "one", "--worker", "dev-one", *flags, code=2)
            self.assertIn("Stale assignment", error["message"])

    def test_claude_retry_limit_and_fresh_session(self):
        self.local_tools("claude", "codex")
        self.init([self.task("one", ["src"])], providers=["openai", "anthropic"])
        self.claim(provider="anthropic")
        binary = self.parent / "bin/claude"
        binary.write_text("#!/bin/sh\nexit 1\n")
        cmd = ["launch", "--task", "one", "--provider", "anthropic", "--model", "example", "--effort", "high"]
        first = self.call(*cmd, code=1)
        binary.write_text(f"#!{sys.executable}\nimport sys,json\n"
                          "print(json.dumps(dict(type='result', session_id=sys.argv[sys.argv.index('--resume')+1])))\nraise SystemExit(1)\n")
        retry = ["resume", "--task", "one", "--worker", "dev-one", "--session"]
        self.assertIn(" ".join(retry + [first["session"]]), self.brief())
        self.call(*retry, "wrong", code=2)
        second = self.call(*retry, first["session"], code=1)
        self.assertEqual(first["requested"], second["requested"])
        self.assertEqual(first["session"], second["session"])
        self.assertIn("--resume", second["argv"])
        self.assertEqual(second["resume_status"], "confirmed")
        third = self.call(*cmd, "--fresh", "session expired", code=1)
        self.assertNotEqual(third["session"], first["session"])
        self.assertFalse(third["resume_requested"])
        self.call(*cmd, code=1)
        self.assertIn("exhausted", self.call(*cmd, code=2)["message"])

    def test_resume_gemini_pi_and_opencode_sessions(self):
        self.local_tools("gemini", "pi", "opencode")
        self.init([self.task(i, [i]) for i in "abc"], providers=["google", "deepseek", "minimax"])
        sid = "12345678-1234-1234-1234-123456789abc"
        cases = (("a", "google", "gemini", [], {"type":"init", "session_id":sid}, "--resume"),
                 ("b", "deepseek", "pi", ["--pi-model", "deepseek/test"], {}, "--session"),
                 ("c", "minimax", "opencode", ["--opencode-model", "minimax/test"],
                  {"type":"step_start", "sessionID":"ses_abc123"}, "--session"))
        for tid, provider, tool, flags, event, switch in cases:
            self.claim(tid, provider=provider)
            binary = self.parent / "bin" / tool
            binary.write_text(f"#!{sys.executable}\nprint({json.dumps(event)!r})\nraise SystemExit(1)\n")
            args = ["launch", "--task", tid, "--provider", provider, *flags]
            first = self.call(*args, code=1)
            self.worker_output(tid, cli=tool)
            if tool == "pi":
                self.pi_message(binary, provider, "test")
            if tool == "pi":
                event = {"type": "session", "id": first["session"]}
            with binary.open("a") as output:
                output.write(f"print({json.dumps(event)!r})\n")
            second = self.call("resume", "--task", tid, "--worker", "dev-" + tid, "--session", first["session"])
            self.assertEqual(second["resume_status"], "confirmed")
            self.assertEqual(second["argv"][second["argv"].index(switch) + 1], first["session"])

    def test_failed_partial_work_requires_scope_and_real_progress(self):
        self.local_tools("codex", "gemini")
        self.init([self.task("one", ["src"])], providers=["openai", "google"])
        task = self.claim(provider="openai")
        cli = self.parent / "bin/codex"
        cli.write_text("#!/bin/sh\necho partial > src\nexit 1\n")
        args = ["launch", "--task", "one", "--provider", "openai"]
        self.call(*args, code=1)
        bad = self.write(task["worktree"], "outside", "preserve")
        self.call(*args, code=2)
        self.call("release", "--task", "one", "--worker", "dev-one", "--handoff", "continue", code=2)
        bad.unlink()
        cli.write_text("#!/bin/sh\nexit 0\n")
        self.assertEqual(self.call(*args, code=1)["status"], "no_output")
        self.call("finish", "--task", "one", code=2)

    def test_status_keeps_per_attempt_usage_and_session_identity(self):
        self.local_tools("codex", "gemini")
        self.init([self.task(i, [i]) for i in ("one", "two")], providers=["openai", "google"])
        sid = "12345678-1234-1234-1234-123456789abc"
        binary = self.parent / "bin/codex"
        for tid in ("one", "two"):
            self.claim(tid, provider="openai")
            cmd = ["launch", "--task", tid, "--provider", "openai"]
            binary.write_text(f"#!{sys.executable}\nimport json\n"
                              f"print(json.dumps(dict(type='thread.started',thread_id={sid!r})))\nraise SystemExit(1)\n")
            self.call(*cmd, code=1)
            observed = sid if tid == "one" else sid[:-1] + "d"
            binary.write_text(f"#!{sys.executable}\nimport json\n"
                              f"print(json.dumps(dict(type='thread.started',thread_id={observed!r})))\n"
                              "print(json.dumps(dict(type='turn.completed',usage=dict(input_tokens=20,"
                              "cached_input_tokens=15,output_tokens=3))))\n"
                              f"open({tid!r},'w').write('done')\n")
            result = self.call(*cmd, code=0 if tid == "one" else 1)
            self.assertEqual(result["session"], sid)
            self.assertEqual(result["observed_session"], observed)
            self.assertEqual(result["resume_status"], "confirmed" if tid == "one" else "mismatch")
        self.call("finish", "--task", "two", code=2)
        state = self.call("status")
        for task in state["tasks"].values():
            self.assertIsNone(task["attempts"][0]["usage"])
            self.assertEqual(task["execution"]["usage"],
                             dict(input_tokens=20, cached_input_tokens=15, output_tokens=3))
        self.assertNotIn("reported_usage", state)
        self.assertEqual(self.brief().count("tokens 23 (partial)"), 2)
        self.assertEqual(self.call("status"), state)

    def test_acceptance_rejection_allows_correction_or_quarantine(self):
        self.local_tools("codex", "gemini")
        self.init([self.task(i, [i]) for i in ("one", "two")], providers=["openai", "google"])
        for tid in ("one", "two"):
            task = self.claim(tid, provider="openai")
            self.worker_output("outside", commit=True)
            cmd = ["launch", "--task", tid, "--provider", "openai"]
            self.call(*cmd)
            self.call("finish", "--task", tid, code=2)
            self.assertEqual(self.call("status")["tasks"][tid]["acceptance"], "rejected")
            if tid == "two":
                self.call("release", "--task", tid, "--worker", "dev-two", "--quarantine")
                self.assertTrue((Path(task["worktree"]) / "outside").exists())
            else:
                (self.parent / "bin/codex").write_text("#!/bin/sh\ngit rm -q outside\necho fixed > one\ngit add one\ngit commit -qm fix\n")
                self.call(*cmd)
                self.assertEqual(self.call("finish", "--task", tid)["acceptance"], "accepted")

    def test_verification_only_preserves_output_and_requires_real_gate(self):
        self.local_tools("codex", "gemini")
        check = f"unit={sys.executable} -c 'raise SystemExit(1)'"
        self.init([self.task("one", ["src"])], providers=["openai", "google"], check=check)
        task = self.claim(provider="openai")
        cmd = ["launch", "--task", "one", "--provider", "openai"]
        binary = self.parent / "bin/codex"
        binary.write_text("#!/bin/sh\necho done > src\nexit 1\n")
        self.call(*cmd, code=1)
        binary.write_text("#!/bin/sh\nexit 0\n")
        p = Path(task["worktree"]) / "src"
        p.write_text("other")
        self.call(*cmd, "--verify-only", code=2)
        p.write_text("done\n")
        self.call(*cmd, "--verify-only")
        self.git(task["worktree"], "add", "src")
        self.git(task["worktree"], "commit", "-qm", "done")
        self.call("finish", "--task", "one")
        self.git(self.repo, "merge", "--ff-only", task["branch"])
        self.call("close", "--check", check, "--provider", "google", "--reviewer", "peer", code=1)
        self.call("gate", code=1)

    def test_replacement_has_own_budget_and_task_cap(self):
        self.local_tools("codex", "claude")
        self.init([self.task("one", ["src"])], providers=["openai", "anthropic"])
        for vendor, tool in (("openai","codex"), ("anthropic","claude")):
            (self.parent / "bin" / tool).write_text("#!/bin/sh\nexit 1\n")
            self.call("claim", "--task", "one", "--provider", vendor, "--worker", tool)
            cmd = ["launch", "--task", "one", "--worker", tool, "--provider", vendor]
            self.call(*cmd, code=1)
            self.call(*cmd, "--fresh", "missing session", code=1)
            if tool == "claude":
                self.call(*cmd, code=2)
            self.call("release", "--task", "one", "--worker", tool)
        self.claim(provider="openai", code=2)

    def test_session_continuity_uses_separate_turns(self):
        self.local_tools("codex")
        (self.parent / "bin/codex").write_text(f"""#!{sys.executable}
import json,sys
from pathlib import Path
p=Path(__file__).parent/'memory'
print(json.dumps(dict(type='thread.started',thread_id='12345678-1234-1234-1234-123456789abc')))
if 'resume' in sys.argv:
    answer=p.read_text()
    assert answer not in sys.argv[-1]
    print(json.dumps(dict(type='item.completed',item=dict(type='agent_message',text=answer))))
else:
    p.write_text(sys.argv[-1].split()[-1])
""")
        cmd = [sys.executable, str(Path(__file__).with_name("smoke_fleet.py")), "--live",
               "--worker", "openai", "--continuity"]
        self.assertIn("recall passed", subprocess.check_output(cmd, text=True))

    def test_release_failed_worker_then_reassign(self):
        self.local_tools("codex", "claude")
        self.init([self.task("one", ["src"])], providers=["openai", "anthropic"], limit=1)
        t = self.claim(provider="openai")
        (self.parent / "bin/codex").write_text("#!/bin/sh\nexit 7\n")
        self.call("launch", "--task", "one", "--provider", "openai", code=1)
        released = self.call("release", "--task", "one", "--worker", "dev-one")
        self.assertEqual(released["releases"][0]["execution"]["exit_code"], 7)
        self.call("launch", "--task", "one", "--provider", "openai", code=2)
        self.assertEqual(self.call("status")["available_slots"], 1)
        self.claim(provider="anthropic", code=2)
        args = ["claim", "--task", "one", "--worker", "backup", "--provider"]
        self.call(*args, "google", code=2)
        b = self.call(*args, "anthropic")
        self.assertNotEqual(t["worktree"], b["worktree"])
        self.assertTrue(Path(t["worktree"]).exists())
        self.call("release", "--task", "one", "--worker", "dev-one", code=2)
        self.worker_output("src/a", commit=True, cli="claude")
        self.call("launch", "--task", "one", "--provider", "anthropic", "--worker", "backup")
        self.call("finish", "--task", "one", "--worker", "backup")

    def test_release_requires_stopped_clean_unchanged_assignment(self):
        import fcntl
        self.init([self.task("one", ["src"])])
        t = self.claim()
        cmd = ["release", "--task", "one", "--worker", "dev-one"]
        self.call(*cmd, code=2)
        cmd.append("--native-stopped")
        with (self.repo / ".git/engineering-governance/fleets/demo/worker-one").open("a") as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            self.call(*cmd, code=2)
        for name in ("cache/ignored", "partial"):
            path = self.write(t["worktree"], name, "keep")
            self.call(*cmd, code=2)
            self.assertTrue(path.exists())
            path.unlink()
        self.commit_task(t, "src/a")
        self.call(*cmd, code=2)
        self.assertEqual(self.call("status")["tasks"]["one"]["status"], "claimed")

    def test_pi_model_mismatch_blocks_finish(self):
        self.local_tools("pi")
        self.init([self.task("one", ["src"])], providers=["openai", "deepseek"], routes=["pi:openai/test"])
        self.claim(provider="deepseek")
        self.worker_output("src/a", cli="pi")
        self.pi_message(self.parent / "bin/pi", "deepseek", "other")
        run = self.call("launch", "--task", "one", "--provider", "deepseek",
                        "--pi-model", "deepseek/expected", code=1)
        self.assertEqual(run["status"], "unconfirmed_model")
        self.assertEqual(run["effective"]["model"], "deepseek/other")
        self.call("finish", "--task", "one", code=2)

    def test_smoke_requires_opt_in_and_runs_against_stubs(self):
        self.local_tools("codex", "claude")
        (self.parent / "bin/codex").write_text("#!/bin/sh\necho 42 >answer.txt\n")
        (self.parent / "bin/claude").write_text(
            f"#!{sys.executable}\nimport json,subprocess\n"
            "head=subprocess.check_output(['git','rev-parse','HEAD'],text=True).strip()\n"
            "print(json.dumps(dict(commit=head,verdict='pass',findings=[],coverage='read file')))\n")
        cmd = [sys.executable, str(Path(__file__).with_name("smoke_fleet.py")),
               "--worker", "openai", "--reviewer", "anthropic"]
        self.assertEqual(subprocess.run(cmd, capture_output=True).returncode, 2)
        run = subprocess.run([*cmd, "--live"], capture_output=True, text=True, timeout=30)
        self.assertEqual(run.returncode, 0, run.stderr)

    def test_explicit_authorization_limits_discovery(self):
        self.local_tools("codex", "gemini")
        state = self.init([self.task("one", ["src"])], providers=["google"])
        self.assertEqual(state["mode"], "native")
        self.claim(provider="openai", code=2)

    def test_no_local_cli_keeps_host_native(self):
        self.local_tools()
        state = self.init([self.task("one", ["src"])], providers=["native"])
        self.assertEqual(state["providers"], ["native"])
        self.assertEqual(state["mode"], "native")

    def test_reject_execution_metadata(self):
        for key in ("agent", "model", "profile", "effort"):
            self.init([self.task("one", ["src"], **{key: "example"})], code=2)

    def test_provider_scope_before_worktree_creation(self):
        tasks = [self.task("one", ["src"])]
        self.init(tasks, providers=["alpha", "alpha"], code=2)
        self.local_tools("pi")
        self.init(tasks, providers=("alpha", "beta"), routes=["pi:alpha/test"])
        self.claim(provider="other", code=2)
        self.assertEqual(self.claim(provider="beta")["provider"], "beta")

    def test_native_gate_rejects_same_session_and_unknown_reviewer(self):
        self.prepare_audit()
        self.close_audit({"provider": "alpha", "session":"dev-one"}, code=2)
        self.close_audit({"provider": "other"}, code=2)
        self.call("gate", code=1)
        self.close_audit({"provider": "alpha"})
        self.call("gate")

    def test_bad_review_revokes_previous_pass(self):
        self.prepare_audit()
        self.close_audit()
        self.close_audit({"coverage": "", "verdict": "fail"}, code=2)
        self.call("gate", code=1)

    def test_noop_worker_cannot_claim_later_commit(self):
        self.local_tools("codex", "claude")
        self.init([self.task("one", ["src"])], providers=["openai", "anthropic"])
        t = self.claim(provider="openai")
        (self.parent / "bin/codex").write_text("#!/bin/sh\nexit 0\n")
        self.call("launch", "--task", "one", "--provider", "openai", code=1)
        self.commit_task(t, "src/a")
        self.call("finish", "--task", "one", code=2)

    def test_worker_snapshot_rejects_replaced_content_without_staging(self):
        self.local_tools("codex", "claude")
        self.init([self.task("one", ["src"])], providers=["openai", "anthropic"])
        t = self.claim(provider="openai")
        self.worker_output("src/a")
        self.call("launch", "--task", "one", "--provider", "openai")
        self.assertEqual(self.git(t["worktree"], "diff", "--cached", "--name-only"), "")
        self.commit_task(t, "src/a", "replacement\n")
        self.call("finish", "--task", "one", code=2)

    def test_worker_commit_matches_receipt(self):
        self.local_tools("codex", "claude")
        self.init([self.task("one", ["src"])], providers=["openai", "anthropic"])
        t = self.claim(provider="openai")
        self.worker_output("src/a", commit=True)
        run = self.call("launch", "--task", "one", "--provider", "openai")
        result = self.call("finish", "--task", "one")
        self.assertEqual(result["commit"], run["head"])
        self.assertEqual(run["tree"], self.git(t["worktree"], "rev-parse", "HEAD^{tree}"))

    def worker_output(self, name, commit=False, cli="codex"):
        script = (f"#!{sys.executable}\nfrom pathlib import Path\np=Path({name!r})\n"
                  "p.parent.mkdir(exist_ok=True)\np.write_text('new\\n')\n")
        if commit:
            script += "import subprocess\nsubprocess.check_call(['git','add','.'])\nsubprocess.check_call(['git','commit','-qm','worker'])\n"
        (self.parent / "bin" / cli).write_text(script)

    def test_external_failure_blocks_host_commit(self):
        self.local_tools("codex", "claude")
        self.init([self.task("one", ["src"])], providers=["openai", "anthropic"])
        t = self.claim(provider="anthropic")
        (self.parent / "bin/claude").write_text("#!/bin/sh\nexit 7\n")
        subprocess.run([sys.executable, str(SCRIPT), "--repo", str(self.repo), "--fleet", "demo",
                        "launch", "--task", "one", "--provider", "anthropic", "--worker", "dev-one"], capture_output=True)
        self.commit_task(t, "src/a")
        self.call("finish", "--task", "one", code=2)

    def test_external_review_cannot_be_supplied_by_file(self):
        self.local_tools("codex", "claude")
        self.init([self.task("one", ["src"])], providers=["openai", "anthropic"])
        t = self.claim(provider="openai")
        self.worker_output("src/api")
        self.call("launch", "--task", "one", "--provider", "openai")
        self.commit_task(t, "src/api")
        self.call("finish", "--task", "one")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        self.close_audit({"provider":"anthropic"}, command=sys.executable+" -c pass", code=2)
        self.call("gate", code=1)

    def test_native_host_with_only_local_subagents_bridges_to_external_cli(self):
        # The host can delegate to its own vendor and run commands. No host CLI or GitHub CLI.
        self.local_tools("claude")
        self.assertEqual(set(self.call("discover")["tools"]), {"anthropic"})
        plan = dict(version=1, fleet="demo", tasks=[self.task("one", ["api"]), self.task("two", ["tests"])])
        file = self.write(self.parent, "plan.json", json.dumps(plan))
        check = f"unit={sys.executable} -c 'import sys, pathlib; assert all(pathlib.Path(p).is_file() for p in sys.argv[1:])' api tests"
        self.call("init", "--plan", str(file), "--base", self.base, "--integration-ref", "integration",
                  "--native-provider", "openai", "--provider", "openai", "--provider", "anthropic", "--check", check)
        local = self.claim(provider="openai")
        self.assertFalse(local["external"])
        self.commit_task(local, "api")
        self.call("finish", "--task", "one", "--session", "host-1")
        remote = self.claim("two", provider="anthropic")
        self.assertTrue(remote["external"])
        self.assertNotEqual(local["worktree"], remote["worktree"])
        self.worker_output("tests", commit=True, cli="claude")
        self.call("launch", "--task", "two", "--provider", "anthropic")
        self.call("finish", "--task", "two")
        for task in (local, remote):
            self.git(self.repo, "merge", "--no-edit", task["branch"])
        head = self.git(self.repo, "rev-parse", "HEAD")
        self.close_audit({"provider": "openai"}, command=check[5:], code=2)
        self.call("gate", code=1)
        answer = dict(commit=head, verdict="pass", findings=[], coverage="api and tests")
        binary = self.parent / "bin/claude"
        binary.write_text(f"#!{sys.executable}\nprint({json.dumps(answer)!r})\n")
        self.call("close", "--reviewer", "peer", "--provider", "anthropic", "--check", check)
        self.assertEqual(self.call("gate")["commit"], head)

    def test_only_external_cli_reserved_for_independent_review(self):
        self.local_tools("claude")
        plan = self.write(self.parent, "plan.json", json.dumps(dict(
            version=1, fleet="demo", tasks=[self.task("one", ["src"])])))
        check = f"unit={sys.executable} -c pass"
        self.call("init", "--plan", str(plan), "--base", self.base, "--integration-ref", "integration",
                  "--native-provider", "openai", "--provider", "openai", "--provider", "anthropic", "--check", check)
        self.assertIn("Reserve", self.claim(provider="anthropic", code=2)["message"])
        self.assertEqual(self.call("status")["tasks"]["one"]["status"], "pending")
        local = self.claim(provider="openai")
        head = self.commit_task(local, "src")
        self.call("finish", "--task", "one", "--session", "dev-session")
        self.git(self.repo, "merge", "--ff-only", local["branch"])
        answer = dict(commit=head, verdict="pass", findings=[], coverage="src")
        (self.parent / "bin/claude").write_text(f"#!{sys.executable}\nprint({json.dumps(answer)!r})\n")
        self.call("close", "--provider", "anthropic", "--reviewer", "peer", "--check", check)
        self.assertEqual(self.call("gate")["commit"], head)

    def test_reviewer_preflight_checks_authorization_model_and_live_path(self):
        self.local_tools("pi")
        tasks = [self.task("one", ["src"])]
        vendors = ["openai", "deepseek"]
        for routes in ([], ["anthropic"], ["pi:other/test"], ["pi:deepseek/"], ["opencode:deepseek/test"]):
            self.init(tasks, providers=vendors, routes=routes, code=2)
        self.init(tasks, providers=vendors, routes=["pi:deepseek/provider:model"])
        (self.parent / "bin/pi").unlink()
        self.claim(provider="openai", code=2)
        self.assertFalse((self.parent / "called").exists())

    def test_launch_rechecks_handoff_before_starting_new_vendor(self):
        self.local_tools("codex", "claude")
        self.init([self.task("one", ["src"])], providers=["openai", "anthropic"])
        self.claim(provider="openai")
        (self.parent / "bin/codex").write_text("#!/bin/sh\necho draft > src\nexit 1\n")
        self.call("launch", "--task", "one", "--provider", "openai", code=1)
        self.call("release", "--task", "one", "--worker", "dev-one", "--handoff", "continue")
        task = self.call("claim", "--task", "one", "--worker", "new", "--provider", "anthropic")
        path = self.write(task["worktree"], "src", "changed")
        cmd = ["launch", "--task", "one", "--worker", "new", "--provider", "anthropic"]
        self.assertIn("Handoff changed", self.call(*cmd, code=2)["message"])
        self.assertFalse((self.parent / "called").exists())
        self.assertNotIn("execution", self.call("status")["tasks"]["one"])
        path.write_text("draft\n")
        (self.parent / "bin/claude").write_text("#!/bin/sh\necho done >> src\n")
        self.assertEqual(self.call(*cmd)["checkpoint"], task["handoff_tree"])

    def test_verify_only_never_promotes_modified_baseline(self):
        self.local_tools("codex", "claude")
        self.init([self.task(i, [i]) for i in ("one", "two")], providers=["openai", "anthropic"])
        cli = self.parent / "bin/codex"
        for tid, exit_code in (("one", 0), ("two", 1)):
            task = self.claim(tid, provider="openai")
            cmd = ["launch", "--task", tid, "--provider", "openai"]
            cli.write_text(f"#!/bin/sh\necho draft > {tid}\nexit 1\n")
            base = self.call(*cmd, code=1)["tree"]
            cli.write_text(f"#!/bin/sh\necho changed > {tid}\nexit {exit_code}\n")
            run = self.call(*cmd, "--verify-only", code=1)
            self.assertEqual(run["status"], "verification_modified_tree")
            self.assertEqual(run["checkpoint"], base)
            cli.write_text("#!/bin/sh\nexit 0\n")
            self.call(*cmd, "--verify-only", code=2)
            self.call("finish", "--task", tid, code=2)
            self.call("release", "--task", tid, "--worker", "dev-"+tid, "--handoff", "continue", code=2)
            self.write(task["worktree"], tid, "draft\n")
            self.assertEqual(self.call(*cmd, "--verify-only")["tree"], base)

    def test_external_feedback_is_bounded_scoped_and_bound_to_sha(self):
        head = self.prepare_audit()
        self.close_audit()
        def feedback(tid, path):
            file = self.write(self.parent, "fix.json", json.dumps(dict(
                version=1, fleet="demo", tasks=[self.task(tid, [path])])))
            return ["repair", "--plan", str(file)]
        self.call(*feedback("fix", "other"), "--commit", head, "--reason", "review", code=2)
        for args in ([], ["--reason", "review"], ["--commit", head, "--reason", " "],
                     ["--commit", self.base, "--reason", "old check"]):
            self.call(*feedback("fix", "src"), *args, code=2)
        self.call("gate")
        for tid in ("first", "second"):
            self.call(*feedback(tid, "src"), "--commit", head, "--reason", "owner review")
            self.call("gate", code=1)
            task = self.claim(tid)
            head = self.commit_task(task, "src/a.txt", tid)
            self.call("finish", "--task", tid)
            self.git(self.repo, "merge", "--ff-only", task["branch"])
            self.call("gate", code=1)
            self.close_audit()
        self.call(*feedback("third", "src"), "--commit", head, "--reason", "review", code=2)

    def test_gate_without_remote_ci_or_hosting_tools(self):
        self.local_tools()
        head = self.prepare_audit()
        self.close_audit()
        self.assertEqual(self.call("gate")["commit"], head)
        self.assertEqual(self.git(self.repo, "remote"), "")
        self.assertNotIn("delivery", self.call("status"))
        self.close_audit({"verdict": "fail"}, code=1)
        self.call("gate", code=1)

    def test_recovered_tree_can_be_verified_but_not_replaced(self):
        self.local_tools("codex", "gemini")
        self.init([self.task("one", ["src"])], providers=["openai", "google"])
        task = self.claim(provider="openai")
        sid = "12345678-1234-1234-1234-123456789abc"
        binary = self.parent / "bin/codex"
        binary.write_text(f"#!{sys.executable}\nprint({json.dumps(dict(type='thread.started', thread_id=sid))!r})\n"
                          "open('src','w').write('done')\nraise SystemExit(1)\n")
        cmd = ["launch", "--task", "one", "--provider", "openai"]
        self.call(*cmd, code=1)
        self.simulate_crash()
        self.assertIn(sid + " (observed)", self.brief())
        self.assertFalse(self.call("status")["tasks"]["one"]["execution"]["session"])
        run = self.call("recover", "--task", "one")
        self.assertEqual((run["session"], run["tree_source"]), (sid, "recovery"))
        self.call("finish", "--task", "one", code=2)
        self.write(task["worktree"], "src", "other")
        self.call(*cmd, "--verify-only", code=2)
        self.write(task["worktree"], "src", "done")
        binary.write_text(f"#!{sys.executable}\nimport sys\nassert 'resume' in sys.argv and {sid!r} in sys.argv\n")
        retry = ["resume", "--task", "one", "--worker", "dev-one", "--session", sid]
        self.assertEqual(self.call(*retry, "--verify-only")["tree"], run["tree"])
        self.assertNotIn(" resume --task", self.brief())
        self.call(*retry, code=2)
        self.commit_task(task, "src", "done")
        self.call("finish", "--task", "one")

    def simulate_crash(self):
        path = self.repo / ".git/engineering-governance/fleets/demo/state.json"
        state = json.loads(path.read_text())
        run = state["tasks"]["one"]["execution"]
        run.update(status="running", session=None, observed_session=None)
        run.pop("tree", None)
        path.write_text(json.dumps(state))

    def test_unsafe_recovery_keeps_quarantine_available(self):
        self.local_tools("codex", "gemini")
        self.init([self.task("one", ["src"])], providers=["openai", "google"])
        task = self.claim(provider="openai")
        (self.parent / "bin/codex").write_text("#!/bin/sh\nexit 1\n")
        cmd = ["launch", "--task", "one", "--provider", "openai"]
        self.call(*cmd, code=1)
        self.simulate_crash()
        path = self.write(task["worktree"], "outside", "keep")
        run = self.call("recover", "--task", "one")
        self.assertNotIn("tree", run)
        self.assertIn("snapshot_error", run)
        self.call(*cmd, "--verify-only", code=2)
        self.call("release", "--task", "one", "--worker", "dev-one", "--quarantine")
        self.assertEqual(path.read_text(), "keep")

    def test_native_review_blocks_prior_worker_and_session_after_handoff(self):
        self.init([self.task("one", ["src"])], check=f"unit={sys.executable} -c 'raise SystemExit(0)'")
        old = self.call("claim", "--task", "one", "--worker", "old")
        self.write(old["worktree"], "src", "draft")
        self.call("release", "--task", "one", "--worker", "old", "--native-stopped", "--handoff", "finish",
                  "--session", "old/session")
        task = self.claim()
        self.commit_task(task, "src")
        self.call("finish", "--task", "one", "--session", "new/session")
        self.git(self.repo, "merge", "--ff-only", task["branch"])
        for session in ("old", "old/session", "new/session", "dev-one"):
            self.close_audit({"session": session}, code=2)
            self.call("gate", code=1)
        self.close_audit()
        self.call("gate")

    def test_worker_timeout_recovery_and_retry(self):
        self.local_tools("codex", "claude")
        self.init([self.task("one", ["src"])], providers=["openai", "anthropic"])
        t = self.claim(provider="openai")
        binary = self.parent / "bin/codex"
        binary.write_text(f"#!{sys.executable}\nimport time\ntime.sleep(30)\n")
        args = ["launch", "--task", "one", "--provider", "openai"]
        result = self.call(*args, "--timeout", "1", code=1)
        self.assertEqual(result["status"], "timed_out")
        statefile = self.repo / ".git/engineering-governance/fleets/demo/state.json"
        state = json.loads(statefile.read_text())
        state["tasks"]["one"]["execution"]["status"] = "running"
        statefile.write_text(json.dumps(state))
        self.assertEqual(self.call("recover", "--task", "one")["status"], "interrupted")
        self.worker_output("src/a")
        self.assertEqual(self.call(*args)["exit_code"], 0)
        self.commit_task(t, "src/a")
        self.call("finish", "--task", "one")

    def test_external_review_rejects_failure_and_timeout_after_pass(self):
        self.local_tools("codex", "gemini")
        self.init([self.task("one", ["src"])], providers=["openai", "google"])
        t = self.claim(provider="openai")
        self.worker_output("src/a")
        self.call("launch", "--task", "one", "--provider", "openai")
        head = self.commit_task(t, "src/a")
        self.call("finish", "--task", "one")
        self.git(self.repo, "merge", "--ff-only", t["branch"])
        cli = self.parent / "bin/gemini"
        args = ["close", "--provider", "google", "--reviewer", "peer", "--check",
                "unit=" + sys.executable + " -c pass"]
        good = "import json\nprint(json.dumps(dict(commit=" + repr(head) + ",verdict='pass',coverage='tested',findings=[])))"
        cli.write_text(f"#!{sys.executable}\n" + good)
        self.call(*args)
        self.call("gate")
        for body in ("import time;time.sleep(30)", "print('bad')", good+"\nraise SystemExit(7)",
                     good.replace(head, self.base)):
            cli.write_text(f"#!{sys.executable}\n" + body)
            self.call(*args, "--timeout", "1", code=2)
            self.assertEqual(self.call("gate", code=1)["audit_status"], "fail")

    def test_host_push_then_external_ci_repair_on_same_branch(self):
        from concurrent.futures import ThreadPoolExecutor
        bare = self.parent / "remote.git"
        self.git(self.repo, "init", "--bare", str(bare))
        self.git(self.repo, "remote", "add", "origin", str(bare))
        self.git(self.repo, "push", "origin", self.base + ":refs/heads/main")
        self.local_tools("claude", "codex", "gemini", "gh")
        folder = self.parent / "bin"
        def publish(head):
            self.assertEqual(self.call("gate")["commit"], head)
            self.git(self.repo, "push", "origin", head + ":refs/heads/integration")
            self.assertEqual(self.git(bare, "rev-parse", "refs/heads/integration"), head)
        cmd = "unit=" + sys.executable + " -B -m unittest discover -s tests"
        self.init([self.task("api", ["orders.py"]), self.task("tests", ["tests"])], providers=["openai", "google", "anthropic"], check=cmd)
        def worker(name, vendor, cli, filename, body):
            task = self.claim(name, provider=vendor)
            (folder / cli).write_text(f"#!{sys.executable}\nfrom pathlib import Path\n"
                f"p=Path({filename!r});p.parent.mkdir(exist_ok=True);p.write_text({body!r})\n")
            flags = ["--model", "example", "--effort", "high"]
            if name == "api":
                binary = folder / cli
                finish = binary.read_text()
                binary.write_text("#!/bin/sh\necho partial >orders.py\nexit 1\n")
                first = self.call("launch", "--task", name, "--provider", vendor, *flags, code=1)
                binary.write_text(finish + f"import sys\nassert '--resume' in sys.argv and {first['session']!r} in sys.argv\n")
            result = self.call("launch", "--task", name, "--provider", vendor, *flags)
            self.assertIn("example", result["argv"])
            self.assertIn("high", " ".join(result["argv"]))
            self.git(task["worktree"], "add", ".")
            self.git(task["worktree"], "commit", "-qm", name)
            return self.call("finish", "--task", name)["commit"]
        api = "def page(ids, cursor): return [i for i in ids if i > cursor][:2]\n"
        tests = ("import unittest\nfrom orders import page\nclass Test(unittest.TestCase):\n"
                 " def test_page(self): self.assertEqual(page([1,2,3],1),[2,3])\n")
        with ThreadPoolExecutor(2) as pool:
            a = pool.submit(worker, "api", "anthropic", "claude", "orders.py", api)
            b = pool.submit(worker, "tests", "openai", "codex", "tests/test_page.py", tests)
            commits = [a.result(), b.result()]
        for sha in commits:
            self.git(self.repo, "merge", "--no-edit", sha)
        (folder / "gemini").write_text(f"""#!{sys.executable}
import json,subprocess,sys
from pathlib import Path
diff=Path(sys.argv[-1].split()[1]).read_text()
assert 'def page' in diff and 'test_page' in diff
head=subprocess.check_output(['git','rev-parse','HEAD'],text=True).strip()
print(json.dumps(dict(commit=head,verdict='pass',coverage='cursor boundary',findings=[])))
""")
        self.call("gate", code=1)
        def verify():
            audit = self.call("close", "--reviewer", "peer", "--provider", "google", "--check", cmd)
            self.assertEqual(audit["source"]["exit_code"], 0)
            self.assertNotEqual(audit["peer_snapshot"]["worktree"], audit["worktree"])
            self.assertTrue(audit["peer_snapshot"]["cleaned"])
            self.assertIn("Ran 1 test", Path(audit["checks"]["unit"]["log"]).with_suffix(".err").read_text())
            return self.call("gate")["commit"]
        old = verify()
        publish(old)
        plan = self.write(self.parent, "repair.json", json.dumps({"version": 1, "fleet": "demo",
                          "tasks": [self.task("fix", ["orders.py"])]}))
        updated = self.call("repair", "--plan", str(plan), "--commit", old, "--reason", "CI boundary failure")
        self.assertEqual(updated["audit_history"][-1]["external_feedback"], "CI boundary failure")
        self.call("gate", code=1)
        fix = worker("fix", "anthropic", "claude", "orders.py", api + "# boundary checked\n")
        self.git(self.repo, "merge", "--ff-only", fix)
        self.call("gate", code=1)
        self.assertNotEqual(old, verify())
        publish(fix)
        state = self.call("status")
        self.assertEqual(state["audit"]["checks"]["unit"]["status"], "passed")
        self.assertEqual(state["tasks"]["api"]["execution"]["resume_status"], "unverified")
        self.assertFalse((self.parent / "called").exists())

    def test_eight_candidates_use_only_host_selected_slots(self):
        self.local_tools("codex", "claude")
        vendors = ("openai", "anthropic", "google", "deepseek", "kimi", "glm", "minimax", "other")
        state = self.init([self.task(i, [i]) for i in "abcd"], providers=vendors)
        self.assertEqual(state["max_workers"], 3)
        for tid, vendor in zip("cab", vendors):
            self.claim(tid, provider=vendor)
        self.claim("d", provider="kimi", code=2)
        status = self.call("status")
        self.assertEqual(status["available_slots"], 0)
        self.assertTrue(status["tasks"]["d"]["ready"])
        self.assertFalse((Path(state["workspace"]) / "d").exists())

    def test_competing_claims_cannot_share_last_slot(self):
        state = self.init([self.task(i, [i]) for i in "ab"], limit=1)
        workers = [subprocess.Popen([sys.executable, str(SCRIPT), "--repo", str(self.repo),
                                    "--fleet", "demo", "claim", "--task", i, "--worker", i],
                                   stdout=subprocess.PIPE, text=True) for i in "ab"]
        outputs = [worker.communicate(timeout=15)[0] for worker in workers]
        self.assertEqual(sorted(w.returncode for w in workers), [0, 2], outputs)
        self.assertIn("Worker limit reached", "".join(outputs))
        self.assertEqual(len(list(Path(state["workspace"]).iterdir())), 1)

    def test_custom_capacity_released_on_finish(self):
        tasks = [self.task(i, [i]) for i in "ab"]
        for limit in (0, -1):
            self.init(tasks, limit=limit, code=2)
        self.init(tasks, limit=1)
        a = self.claim("a")
        self.claim("b", code=2)
        self.commit_task(a, "a")
        self.call("finish", "--task", "a")
        self.assertEqual(self.call("status")["available_slots"], 1)
        self.claim("b")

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
                "provider": "alpha", "session": "native-peer",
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
        self.assertEqual(result["technical"], "pass")
        self.assertEqual(result["peer_review"], "pass")
        self.assertEqual(result["approval"], "required")
        self.call("approve", "--task", "one", "--record", "owner", "--commit", result["commit"])
        self.call("gate", code=3)
        self.call("approve", "--record", "integration owner", "--commit", result["commit"])
        self.call("gate")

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
