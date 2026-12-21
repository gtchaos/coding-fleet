"""Opt-in live smoke test. Uses real credentials and may consume quota."""
import argparse
import json
import shlex
import subprocess
from datetime import datetime
import time
import uuid
import sys

from test_fleet import FleetTests


def route(spec, effort):
    tool, sep, model = spec.partition(":")
    flags = ["--effort", effort] if effort else []
    if tool in ("pi", "opencode"):
        if "/" not in model:
            raise ValueError("Use pi:provider/model or opencode:provider/model")
        return model.split("/")[0], ["--" + tool + "-model", model, *flags]
    if tool not in ("openai", "anthropic", "google"):
        raise ValueError("Use openai, anthropic, google, pi or opencode")
    return tool, (["--model", model] if sep else []) + flags


def continuity(args):
    """Only final assistant text counts. Never search echoed input or diagnostics."""
    from test_fleet import SCRIPT
    sys.path.insert(0, str(SCRIPT.parent))
    import fleet
    import fleet_cli

    provider, flags = route(args.worker, args.effort)
    parser = argparse.ArgumentParser()
    fleet.execution_options(parser)
    options = parser.parse_args(flags)
    options.provider, options.fresh = provider, None
    t = FleetTests()
    t.setUp()
    try:
        secret = uuid.uuid4().hex
        prompts = ["Use no tools or files. Remember this code for the next turn and reply only OK. " + secret,
                   "Use no tools or files. Reply only with the code from the previous turn."]
        previous = {}
        for i, prompt in enumerate(prompts):
            receipt = fleet_cli.worker_command(options, previous)
            log = t.parent / f"turn-{i}.log"
            with (t.parent / "lease").open("a") as lease:
                receipt.update(fleet_cli.run(receipt["argv"], t.repo, log, 180, lease.fileno(), prompt))
            fleet_cli.record_session(receipt)
            t.assertEqual(receipt["status"], "passed")
            t.assertTrue(receipt["session"])
            t.assertEqual(t.git(t.repo, "status", "--porcelain", "--ignored"), "")
            previous = receipt
        t.assertTrue(receipt["resume_requested"])
        parts = []
        for e in fleet_cli.events(log):
            kind = e.get("type")
            if kind == "item.completed" and e.get("item", {}).get("type") == "agent_message":
                parts.append(e["item"]["text"])
            elif kind == "result" and isinstance(e.get("result"), str):
                parts.append(e["result"])
            elif kind == "message" and e.get("role") == "assistant":
                parts.append(e["content"])
            elif kind == "text":
                parts.append(e["part"]["text"])
            elif kind == "message_end" and e["message"]["role"] == "assistant":
                parts.extend(c["text"] for c in e["message"]["content"] if c["type"] == "text")
        t.assertTrue("".join(parts).strip() == secret, "Session recall failed")
        print("Session recall passed. ID evidence:", receipt["resume_status"])
    finally:
        t.doCleanups()


def sandbox_delivery(t, repo, branch, head, url):
    """Act as the host for the opt-in disposable GitHub sandbox only."""
    def gh(*args):
        return subprocess.check_output(["gh", *args], cwd=t.repo, text=True, timeout=90).strip()

    t.assertEqual(t.call("gate")["commit"], head)
    t.assertEqual(t.git(t.repo, "ls-remote", "origin", "refs/heads/main").split()[0], t.base)
    t.git(t.repo, "push", "origin", head + ":refs/heads/" + branch)
    if not url:
        url = gh("pr", "create", "--repo", repo, "--base", "main", "--head", branch,
                 "--title", "Fleet smoke test", "--body", "Opt-in integration test. Do not merge.")
    for _ in range(30):
        pr = json.loads(gh("pr", "view", url, "--json",
                        "url,state,baseRefName,headRefName,headRefOid,isCrossRepository,reviewDecision,statusCheckRollup"))
        refs = json.loads(gh("api", f"repos/{repo}/pulls/{url.split('/')[-1]}"))
        t.assertEqual(refs["head"]["sha"], head)
        pr.update(baseRefOid=refs["base"]["sha"], observedAt=time.time_ns() // 1_000_000)
        for c in pr["statusCheckRollup"]:
            # This smoke fixture expects GitHub Actions with unique job names.
            if c.get("completedAt") and c.get("detailsUrl") and c.get("conclusion"):
                c.update(id=c["detailsUrl"], updatedAt=int(datetime.fromisoformat(
                    c["completedAt"].replace("Z", "+00:00")).timestamp() * 1000))
        snapshot = t.write(t.parent, "pr.json", json.dumps(pr))
        receipt = t.call("deliver", "--github", repo, "--base-branch", "main",
                         "--snapshot", str(snapshot), code=(0, 1, 3))
        print(receipt, flush=True)
        if receipt["status"] != "pending":
            return receipt
        time.sleep(10)
    t.fail("No final verified CI result")


def smoke(args):
    author, worker = route(args.worker, args.effort)
    peer, reviewer = route(args.reviewer, args.review_effort)
    t = FleetTests()
    t.setUp()
    try:
        repo = t.repo
        branch = "integration"
        if args.sandbox:
            t.assertRegex(args.sandbox, r"^[\w.-]+/[\w.-]+$")
            branch = "fleet-smoke-" + uuid.uuid4().hex[:12]
            t.git(repo, "remote", "add", "origin", "https://github.com/" + args.sandbox + ".git")
            t.git(repo, "fetch", "origin", "refs/heads/main")
            t.base = t.git(repo, "rev-parse", "FETCH_HEAD")
            t.git(repo, "checkout", "-qb", branch, t.base)
        check = "unit=" + shlex.join([sys.executable, "-c",
                                     "from pathlib import Path; raise SystemExit(Path('answer.txt').read_text().strip()!='42')"])
        plan = t.task("one", ["answer.txt", "verified.txt"])
        plan["goal"] = "Create only answer.txt containing 42 and a newline. Leave it uncommitted."
        state = t.init([plan], providers=[author, peer], check=check, integration=branch)
        t.assertEqual(state["mode"], "cross_provider")
        url = None
        for tid in ("one", "repair"):
            if tid == "repair":
                fix = t.task(tid, ["verified.txt"])
                fix["goal"] = "Add verified.txt containing 42 and a newline. Leave it uncommitted."
                file = t.write(t.parent, "repair.json", json.dumps({"version": 1, "fleet": "demo", "tasks": [fix]}))
                t.call("repair", "--plan", str(file))
            task = t.claim(tid, provider=author)
            run = t.call("launch", "--task", tid, "--provider", author, "--timeout", "180", *worker)
            if run["uncommitted"]:
                t.git(task["worktree"], "add", "--", "answer.txt" if tid == "one" else "verified.txt")
                t.git(task["worktree"], "commit", "-qm", "Smoke test")
            t.call("finish", "--task", tid)
            t.git(repo, "merge", "--ff-only", task["branch"])
            t.call("close", "--provider", peer, "--reviewer", "peer", "--check", check,
                   "--timeout", "180", *reviewer)
            head = t.call("gate")["commit"]
            if not args.sandbox:
                break
            pr = sandbox_delivery(t, args.sandbox, branch, head, url)
            url = pr["url"]
            if tid == "one" and args.exercise_repair:
                t.assertEqual(pr["ci"], "failed")
                continue
            t.assertEqual(pr["status"], "passed")
            break
        print("Fleet live smoke passed")
    finally:
        t.doCleanups()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--live", required=True, action="store_true")
    parser.add_argument("--worker", required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--reviewer")
    mode.add_argument("--continuity", action="store_true")
    for flag in ("--effort", "--review-effort"):
        parser.add_argument(flag, choices=("low", "medium", "high"))
    parser.add_argument("--sandbox", metavar="OWNER/REPO", help="Push a new branch and open a real test PR")
    parser.add_argument("--exercise-repair", action="store_true")
    args = parser.parse_args()
    if args.exercise_repair and not args.sandbox:
        parser.error("--exercise-repair requires --sandbox")
    if args.continuity and args.sandbox:
        parser.error("Continuity checks never publish")
    continuity(args) if args.continuity else smoke(args)
