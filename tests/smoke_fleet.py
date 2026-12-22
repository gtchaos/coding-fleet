"""Opt-in live smoke test. Uses real credentials and may consume quota."""
import argparse
import json
import shlex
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
    if tool not in ("openai", "anthropic", "google", "agy"):
        raise ValueError("Use openai, anthropic, google, agy:MODEL, pi or opencode")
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
            if provider == "agy":
                t.assertTrue(fleet_cli.agy_result(log))
            t.assertEqual(receipt["status"], "passed")
            t.assertTrue(receipt["session"])
            t.assertEqual(t.git(t.repo, "status", "--porcelain", "--ignored"), "")
            previous = receipt
        t.assertTrue(receipt["resume_requested"])
        parts = [fleet_cli.agy_result(log)["response"]] if provider == "agy" else []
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
        check = "unit=" + shlex.join([sys.executable, "-c",
                                     "from pathlib import Path; raise SystemExit(Path('answer.txt').read_text().strip()!='42')"])
        plan = t.task("one", ["answer.txt"])
        plan["goal"] = "Create only answer.txt containing 42 and a newline. Leave it uncommitted."
        route_id = args.reviewer if args.reviewer.startswith(("pi:", "opencode:")) else peer
        state = t.init([plan], providers=[author, peer], check=check, routes=[route_id])
        t.assertEqual(state["mode"], "cross_provider")
        task = t.claim(provider=author)
        run = t.call("launch", "--task", "one", "--provider", author, "--timeout", "180", *worker)
        if run["uncommitted"]:
            t.git(task["worktree"], "add", "--", "answer.txt")
            t.git(task["worktree"], "commit", "-qm", "Smoke test")
        t.call("finish", "--task", "one")
        t.git(repo, "merge", "--ff-only", task["branch"])
        t.call("close", "--provider", peer, "--reviewer", "peer", "--check", check, "--timeout", "180", *reviewer)
        t.call("gate")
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
    args = parser.parse_args()
    continuity(args) if args.continuity else smoke(args)
