"""Validate a host-provided GitHub snapshot against the current gate. No network writes."""
import re
import time

import fleet


def ci_status(checks):
    if not checks:
        return "pending"
    states = [c.get("conclusion") or c.get("state") or c.get("status") for c in checks]
    if any(s in ("FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE")
           for s in states):
        return "failed"
    return "passed" if "SUCCESS" in states and all(s in ("SUCCESS", "NEUTRAL", "SKIPPED")
                                                    for s in states) else "pending"


def snapshot_fresh(state, head, pr, checks):
    """Host evidence must be recent and cannot rewind a previously observed check."""
    now = time.time_ns() // 1_000_000
    observed = pr.get("observedAt")
    history = state.setdefault("snapshots", {})
    prior = history.get(head, {})
    if type(observed) is not int or not now - 300_000 <= observed <= now:
        return False
    fleet.need(observed > prior.get("at", 0), "Stale GitHub snapshot")
    versions = {}
    for check in checks:
        key, run, updated = (check.get(k) for k in ("name", "id", "updatedAt"))
        if not (isinstance(key, str) and key and key not in versions and run and
                type(updated) is int and 0 < updated <= observed):
            return False
        version = [updated, str(run), check.get("runAttempt", 1), ci_status([check])]
        old = prior.get("checks", {}).get(key)
        if old:
            fleet.need(updated > old[0] or version == old, "Older or conflicting check evidence")
            if old[1] == version[1]:
                fleet.need(type(version[2]) is int and version[2] >= old[2], "Older check attempt")
        fleet.need(type(version[2]) is int and version[2] > 0, "Invalid check attempt")
        versions[key] = version
    fleet.need(prior.get("checks", {}).keys() <= versions.keys(), "Missing previously observed checks")
    history[head] = {"at": observed, "checks": versions}
    return True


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
        if state.get("delivery", {}).get("status") == "passed":
            state["delivery"]["status"] = "stale"
            fleet.save(directory, state)
        pr = fleet.read_json(args.snapshot)
        fleet.need(isinstance(pr, dict) and pr.get("baseRefOid") == state["base"],
                   "Missing or changed PR base SHA; revalidate on the current target branch")
        fleet.need(pr.get("state") == "OPEN" and pr.get("isCrossRepository") is False
                   and pr.get("baseRefName") == args.base_branch and pr.get("headRefName") == branch
                   and pr.get("headRefOid") == head and re.fullmatch(
                       r"https://github\.com/" + re.escape(args.github) + r"/pull/\d+",
                       str(pr.get("url")), re.I)
                   and fleet.commit(state["repo"], state["integration_ref"]) == head,
                   "PR repository, branches, state or commit mismatch")
        identity = {"url": pr["url"], "base": args.base_branch}
        fleet.need(state.setdefault("pr", identity) == identity, "Fleet already bound to another PR")
        checks = pr.get("statusCheckRollup")
        fleet.need(isinstance(checks, list) and all(isinstance(c, dict) for c in checks), "Missing CI data")
        fresh = snapshot_fresh(state, head, pr, checks)
        ci = ci_status(checks)
        if not fresh:
            ci = "unverified"
        decision = pr.get("reviewDecision")
        status = "failed" if fresh and (ci == "failed" or decision == "CHANGES_REQUESTED") else (
            "pending" if ci != "passed" or decision not in ("APPROVED", "") else "passed")
        receipt = {"url": pr["url"], "commit": head, "base": args.base_branch,
                   "base_sha": state["base"], "ci": ci,
                   "review": decision, "status": status, "source": "host"}
        if fresh or state.get("delivery", {}).get("status") != "failed":
            state["delivery"] = receipt
            fleet.save(directory, state)
        return receipt
