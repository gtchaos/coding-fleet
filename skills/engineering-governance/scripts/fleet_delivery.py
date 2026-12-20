"""Publish a gated commit with Git and gh, or validate a host-provided GitHub snapshot."""
import json
import re
import subprocess

import fleet

FIELDS = "url,state,baseRefName,baseRefOid,headRefName,headRefOid,isCrossRepository,reviewDecision,statusCheckRollup"


def ci_status(checks):
    if not checks:
        return "pending"
    states = [c.get("conclusion") or c.get("state") or c.get("status") for c in checks]
    if any(s in ("FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE")
           for s in states):
        return "failed"
    return "passed" if "SUCCESS" in states and all(s in ("SUCCESS", "NEUTRAL", "SKIPPED")
                                                    for s in states) else "pending"


def publish(state, args, head, branch):
    root = state["repo"]
    origin = fleet.command(root, "remote", "get-url", "--push", "--all", "origin").decode().splitlines()
    fleet.need(len(origin) == 1 and re.fullmatch(r"(https://github\.com/|git@github\.com:)" +
               re.escape(args.github) + r"(\.git)?", origin[0], re.I), "Verify the origin push URL")

    def gh(*argv):
        try:
            result = subprocess.run(["gh", "pr", *argv, "--repo", args.github], cwd=root, text=True,
                                    capture_output=True, stdin=subprocess.DEVNULL, timeout=90)
        except subprocess.TimeoutExpired as exc:
            raise ValueError("gh timed out; check remote state before retrying") from exc
        fleet.need(result.returncode == 0, f"gh pr {argv[0]} failed; inspect remote state before retrying")
        return result.stdout.strip()

    prs = json.loads(gh("list", "--state", "open", "--head", branch, "--json", FIELDS))
    matches = [pr for pr in prs if pr["headRefName"] == branch and not pr["isCrossRepository"]]
    fleet.need(len(matches) <= 1 and all(p["baseRefName"] == args.base_branch for p in matches),
               "Conflicting PR for this branch")
    fleet.need(matches or (args.title and args.body_file), "Supply a title and body file for a new PR")
    target = fleet.command(root, "ls-remote", "--exit-code", "--refs", origin[0],
                           "refs/heads/" + args.base_branch).decode().split()
    fleet.need(target == [state["base"], "refs/heads/" + args.base_branch],
               "Target branch moved before push; revalidate on its current base")
    fleet.need(fleet.commit(root, state["integration_ref"]) == head, "Integration moved")
    fleet.command(root, "push", "origin", head + ":" + state["integration_ref"])
    url = matches[0]["url"] if matches else gh("create", "--base", args.base_branch, "--head", branch,
                                             "--title", args.title, "--body-file", args.body_file)
    return json.loads(gh("view", url, "--json", FIELDS))


def deliver(directory, args):
    with fleet.locked(directory):
        state = fleet.load(directory)
        gate = fleet.gate(directory, None)
        fleet.need(gate["status"] == "pass", "Delivery requires a current passing gate")
        head = gate["commit"]
        branch = state["integration_ref"][len("refs/heads/"):]
        fleet.need(re.fullmatch(r"[\w.-]+/[\w.-]+", args.github) and branch != args.base_branch,
                   "Verify repository and target branch")
        fleet.command(state["repo"], "check-ref-format", "--branch", args.base_branch)
        if state.get("delivery"):
            state["delivery"]["status"] = "stale"
            fleet.save(directory, state)
        pr = fleet.read_json(args.snapshot) if args.snapshot else publish(state, args, head, branch)
        fleet.need(isinstance(pr, dict) and pr.get("baseRefOid") == state["base"],
                   "Missing or changed PR base SHA; revalidate on the current target branch")
        fleet.need(pr.get("state") == "OPEN" and pr.get("isCrossRepository") is False
                   and pr.get("baseRefName") == args.base_branch and pr.get("headRefName") == branch
                   and pr.get("headRefOid") == head and re.fullmatch(
                       r"https://github\.com/" + re.escape(args.github) + r"/pull/\d+",
                       str(pr.get("url")), re.I)
                   and fleet.commit(state["repo"], state["integration_ref"]) == head,
                   "PR repository, branches, state or commit mismatch")
        checks = pr.get("statusCheckRollup")
        fleet.need(isinstance(checks, list) and all(isinstance(c, dict) for c in checks), "Missing CI data")
        ci = ci_status(checks)
        decision = pr.get("reviewDecision")
        status = "failed" if ci == "failed" or decision == "CHANGES_REQUESTED" else (
            "pending" if ci != "passed" or decision not in ("APPROVED", "") else "passed")
        receipt = {"url": pr["url"], "commit": head, "base": args.base_branch,
                   "base_sha": state["base"], "ci": ci,
                   "review": decision, "status": status, "source": "host" if args.snapshot else "gh"}
        state["delivery"] = receipt
        fleet.save(directory, state)
        return receipt
