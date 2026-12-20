"""Measure trusted checks and validate native review evidence at one commit."""
import argparse
from pathlib import Path
import subprocess
import tempfile

import fleet
import verify


def intact(path, head):
    code, report = verify.run(argparse.Namespace(repo=str(path), base=head, head=None,
                                                  worktree=True, protect=[]))
    return (code == 0 and report["head"] == head and not report["changed_paths"]
            and verify.git(str(path), "symbolic-ref", "-q", "HEAD").returncode == 1
            and not report["index_visibility_flags"]
            and fleet.command(path, "status", "--porcelain=v1", "-z",
                              "--untracked-files=all") == b"")


def test_commands(checks, path, run_dir, timeout, lease):
    outcomes = {}
    for i, (name, argv) in enumerate(checks.items()):
        log = run_dir / f"check-{i}.log"
        with log.open("xb") as output:
            try:
                result = subprocess.run(argv, cwd=path, stdin=subprocess.DEVNULL,
                                        stdout=output, stderr=subprocess.STDOUT,
                                        timeout=timeout, check=False, pass_fds=(lease,))
                code = result.returncode
            except (OSError, subprocess.TimeoutExpired):
                code = None
        outcomes[name] = {"exit_code": code, "log": str(log)}
    return outcomes


def close(directory, args):
    checks = fleet.check_commands(args.check)
    fleet.need(1 <= args.timeout <= 3600, "Timeout must be 1–3600 seconds")
    with fleet.locked(directory) as lease:
        state = fleet.load(directory)
        root = state["repo"]
        head = fleet.commit(root, state["integration_ref"])
        baseline = fleet.inspect_integration(state, head)
        fleet.need(baseline["status"] != "fail",
                   "Require integrated, scoped tasks and a non-empty effective diff")
        required = set(baseline["required"])
        fleet.need(required <= set(checks), "Missing trusted check commands: " +
                   ", ".join(sorted(required - set(checks))))
        fleet.need(checks, "At least one trusted check command is required for fleet closure")
        digest = fleet.check_digest(checks)
        fleet.need(digest == state["check_digest"], "Checks differ from pinned init commands")
        if state.get("audit"):
            if state["audit"]["status"] == "running":
                state["audit"]["status"] = "interrupted"
            state.setdefault("audit_history", []).append(state["audit"])
        if baseline["status"] == "review_required":
            state["audit"] = {"status": "review_required", "commit": head}
            fleet.save(directory, state)
            return state["audit"]
        review = fleet.read_json(args.review)
        passed = fleet.review_passes(state, review, head)
        workspace = Path(state["workspace"])
        fleet.need(not workspace.is_symlink() and not workspace.parent.is_symlink(),
                   "Audit workspace is a symlink")
        workspace.mkdir(parents=True, exist_ok=True)
        run_dir = Path(tempfile.mkdtemp(prefix="audit-", dir=directory))
        path = workspace / run_dir.name
        fleet.need(not path.exists() and not path.is_symlink(), "Audit worktree collision")
        audit = {"check_digest": digest, "status": "running", "commit": head,
                 "review": review, "worktree": str(path), "cleaned": False}
        state["audit"] = audit
        fleet.save(directory, state)
        try:
            fleet.command(root, "worktree", "add", "--detach", str(path), head)
            audit["checks"] = test_commands(checks, path, run_dir, args.timeout, lease)
            audit["unchanged"] = intact(path, head)
            success = (passed and audit["unchanged"]
                       and all(r["exit_code"] == 0 for r in audit["checks"].values())
                       and fleet.commit(root, state["integration_ref"]) == head)
            audit["status"] = "pass" if success else "fail"
            if audit["unchanged"] and not fleet.command(path, "status", "--porcelain=v1",
                    "-z", "--untracked-files=all", "--ignored=matching"):
                fleet.command(root, "worktree", "remove", str(path))
                audit["cleaned"] = True
        except BaseException:
            audit["status"] = "fail"
            raise
        finally:
            fleet.save(directory, state)
        final = fleet.gate(directory, None)
        if final["status"] != audit["status"]:
            audit["status"] = "fail"
            fleet.save(directory, state)
        return audit


def repair(directory, args):
    """Append bounded follow-up tasks without changing the original base or audit history."""
    raw = fleet.read_json(args.plan)
    with fleet.locked(directory):
        state = fleet.load(directory)
        audit = state.get("audit", {})
        fleet.need(audit.get("status") == "fail", "Repair requires a failed close audit")
        fleet.need(state.get("repair_count", 0) < 2, "Repair limit reached; request human decision")
        fleet.need(fleet.commit(state["repo"], state["integration_ref"]) == audit["commit"],
                   "Integration changed since audit; inspect before repairing")
        existing = state["tasks"]
        fleet.need(isinstance(raw, dict) and type(raw.get("version")) is int and raw["version"] == 1
                   and raw.get("fleet") == state["fleet"] and isinstance(raw.get("tasks"), list)
                   and bool(raw["tasks"]) and not set(raw) - {"version", "fleet", "tasks", "integration_checks"},
                   "Invalid repair plan")
        combined = [{k: t[k] for k in ("id", "goal", "paths", "depends_on", "contracts",
                                       "checks")
                     if t.get(k) is not None} for t in existing.values()]
        original_scopes = [path for t in existing.values() for path in t["paths"]]
        for task in raw["tasks"]:
            fleet.need(isinstance(task, dict), "Invalid repair task")
            paths = fleet.names(task.get("paths"), "paths")
            fleet.need(all(any(fleet.inside(fleet.scope_path(p), scope) for scope in original_scopes)
                           for p in paths), "Repair may not expand the authorized scope")
            deps = fleet.names(task.get("depends_on", []), "depends_on")
            combined.append({**task, "depends_on": list(dict.fromkeys([*existing, *deps]))})
        checked = fleet.validate_plan({"version": 1, "fleet": state["fleet"], "tasks": combined,
             "integration_checks": list(dict.fromkeys(state["integration_checks"] +
                  fleet.names(raw.get("integration_checks", []), "integration_checks")))})
        fleet.need(set(checked["integration_checks"]) <= set(state["check_names"]),
                   "Repair requires new checks; authorize a new fleet")
        for tid, task in checked["tasks"].items():
            if tid not in existing:
                existing[tid] = {**task, "status": "pending"}
        state["integration_checks"] = checked["integration_checks"]
        state.setdefault("audit_history", []).append(state.pop("audit"))
        state["repair_count"] = state.get("repair_count", 0) + 1
        fleet.save(directory, state)
        return state
