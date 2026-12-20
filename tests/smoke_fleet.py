"""Opt-in live smoke test. Uses real credentials and may consume quota."""
import argparse
import shlex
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
        state = t.init([plan], providers=[author, peer], check=check)
        t.assertEqual(state["mode"], "cross_provider")
        task = t.claim(provider=author)
        run = t.call("launch", "--task", "one", "--provider", author, "--timeout", "180", *worker)
        if run["uncommitted"]:
            t.git(task["worktree"], "add", "--", "answer.txt")
            t.git(task["worktree"], "commit", "-qm", "Smoke test")
        t.call("finish", "--task", "one")
        t.git(repo, "merge", "--ff-only", task["branch"])
        audit = t.call("close", "--provider", peer, "--reviewer", "peer", "--check", check,
                       "--timeout", "180", *reviewer)
        t.call("gate")
        for record in (run, audit["source"]):
            print(record["provider"], record["requested"], record["effective"])
        print("Fleet live smoke passed")
    finally:
        t.doCleanups()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--live", required=True, action="store_true")
    parser.add_argument("--worker", required=True)
    parser.add_argument("--reviewer", required=True)
    for flag in ("--effort", "--review-effort"):
        parser.add_argument(flag, choices=("low", "medium", "high"))
    smoke(parser.parse_args())
