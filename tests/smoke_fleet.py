"""Opt-in live smoke test. Uses real credentials and may consume quota."""
import argparse
import json
import shlex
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
            t.call("gate")
            print(t.call("report"))
            if not args.sandbox:
                break
            body = t.write(t.parent, "pr.md", "Opt-in Fleet integration test. Do not merge.")
            for _ in range(30):
                pr = t.call("deliver", "--github", args.sandbox, "--base-branch", "main", "--title",
                            "Fleet smoke test", "--body-file", str(body), code=(0, 1, 3))
                print(pr, flush=True)
                if pr["status"] != "pending":
                    break
                time.sleep(10)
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
