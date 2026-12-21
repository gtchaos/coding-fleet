"""Measure trusted checks and validate native review evidence at one commit."""
import argparse
from pathlib import Path
from contextlib import contextmanager
import tempfile

import fleet
import fleet_cli
import verify


def intact(path, head):
    code, report = verify.run(argparse.Namespace(repo=str(path), base=head, head=None,
                                                  worktree=True, protect=[]))
    return (code == 0 and report["head"] == head and not report["changed_paths"]
            and verify.git(str(path), "symbolic-ref", "-q", "HEAD").returncode == 1
            and not report["index_visibility_flags"]
            and fleet.command(path, "status", "--porcelain=v1", "-z",
                              "--untracked-files=all") == b"")


@contextmanager
def snapshot(root, path, head, record):
    fleet.need(not path.exists() and not path.is_symlink(), "Audit worktree collision")
    fleet.command(root, "worktree", "add", "--detach", str(path), head)
    try:
        yield path
    finally:
        if intact(path, head) and not fleet.command(path, "status", "--porcelain=v1",
                "-z", "--untracked-files=all", "--ignored=matching"):
            fleet.command(root, "worktree", "remove", str(path))
            record["cleaned"] = True


def close(directory, args):
    """Supersede prior evidence before parsing any new result."""
    with fleet.locked(directory) as lease:
        state = fleet.load(directory)
        root = state["repo"]
        head = fleet.commit(root, state["integration_ref"])
        if state.get("audit"):
            if state["audit"]["status"] == "running":
                state["audit"]["status"] = "interrupted"
            state.setdefault("audit_history", []).append(state["audit"])
        audit = {"status": "running", "commit": head}
        state["audit"] = audit
        fleet.save(directory, state)
        try:
            baseline = fleet.inspect_integration(state, head)
            fleet.need(baseline["status"] != "fail",
                       "Require integrated, scoped tasks and a non-empty effective diff")
            checks = fleet.check_commands(args.check)
            missing = set(baseline["required"]) - checks.keys()
            fleet.need(not missing, "Missing trusted check commands: " + ", ".join(sorted(missing)))
            digest = fleet.check_digest(checks)
            fleet.need(digest == state["check_digest"], "Checks differ from pinned init commands")
            workspace = Path(state["workspace"])
            fleet.need(not workspace.is_symlink() and not workspace.parent.is_symlink(),
                       "Audit workspace is a symlink")
            workspace.mkdir(parents=True, exist_ok=True)
            run_dir = Path(tempfile.mkdtemp(prefix="audit-", dir=directory))
            path = workspace / run_dir.name
            audit.update(check_digest=digest, worktree=str(path), cleaned=False, approval=baseline["approval"])
            fleet.save(directory, state)
            with snapshot(root, path, head, audit):
                audit["checks"] = {}
                for i, (name, argv) in enumerate(checks.items()):
                    audit["checks"][name] = fleet_cli.run(argv, path, run_dir / f"check-{i}.log", args.timeout, lease)
                audit["unchanged"] = intact(path, head)
                technical = audit["unchanged"] and all(r["exit_code"] == 0 for r in audit["checks"].values())
                audit["technical"] = "pass" if technical else "fail"
            if technical:
                audit["peer_review"] = "fail"
                fleet.save(directory, state)
                if state["mode"] == "native":
                    passed = fleet_cli.review(state, audit, args, None, run_dir, lease)
                else:
                    peer = workspace / (run_dir.name + "-review")
                    audit["peer_snapshot"] = {"worktree": str(peer), "cleaned": False}
                    fleet.save(directory, state)
                    with snapshot(root, peer, head, audit["peer_snapshot"]):
                        passed = fleet_cli.review(state, audit, args, peer, run_dir, lease)
                        passed = passed and intact(peer, head)
                if passed:
                    audit["peer_review"] = "pass"
            success = (technical and audit["peer_review"] == "pass"
                       and fleet.commit(root, state["integration_ref"]) == head)
            audit["status"] = "pass" if success else "fail"
        except BaseException:
            audit["status"] = "fail"
            raise
        finally:
            fleet.save(directory, state)
        return {**audit, "status": fleet.gate(directory, None)["status"]}


def repair(directory, args):
    """Append bounded follow-up tasks without changing the original base or audit history."""
    raw = fleet.read_json(args.plan)
    with fleet.locked(directory):
        state = fleet.load(directory)
        audit = state.get("audit", {})
        if args.commit is not None or args.reason is not None:
            fleet.need(audit.get("status") == "pass" and args.commit == audit["commit"]
                       and args.reason and 0 < len(args.reason.strip()) <= 2000,
                       "External feedback requires the passing audit SHA and a concise reason")
            audit["external_feedback"] = args.reason.strip()
        else:
            fleet.need(audit.get("status") == "fail", "Require failed audit or external feedback")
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
