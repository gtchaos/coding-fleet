"""Independent test and review of a single immutable fleet integration commit."""
from concurrent.futures import ThreadPoolExecutor
import argparse
import json
from pathlib import Path
import shlex
import subprocess
import tempfile

import fleet
import verify


def check_commands(values):
    checks = {}
    for value in values:
        name, sep, raw = value.partition("=")
        argv = shlex.split(raw)
        fleet.need(sep and name.strip() and name not in checks and argv
                   and all(arg and "\0" not in arg for arg in argv),
                   "Checks must be unique NAME=ARGV entries")
        checks[name] = argv
    return checks


def intact(path, head):
    code, report = verify.run(argparse.Namespace(repo=str(path), base=head, head=None,
                                                  worktree=True, protect=[]))
    return (code == 0 and report["head"] == head and not report["changed_paths"]
            and verify.git(str(path), "symbolic-ref", "-q", "HEAD").returncode == 1
            and not report["index_visibility_flags"]
            and fleet.command(path, "status", "--porcelain=v1", "-z",
                              "--untracked-files=all") == b"")


def developer_hosts(state):
    developers = {t.get("execution", {}).get("selection", {}).get("host") or t.get("agent")
                  for t in state["tasks"].values()}
    for task in state["tasks"].values():
        developers.update(task.get("developers", []))
    return developers


def choose_roles(state, hosts, args):
    developers = developer_hosts(state)
    preferred = sorted(hosts, key=lambda host: host in developers)
    reviewer = args.reviewer or preferred[0]
    fleet.need(reviewer not in developers or not set(hosts).difference(developers),
               "Use a non-developer reviewer when available")
    tester = args.tester or next((host for host in preferred if host != reviewer), reviewer)
    fleet.need(reviewer in hosts and tester in hosts, "Audit role host is not authorized")
    # Different providers when the authorized pool permits independent roles.
    fleet.need(len(hosts) == 1 or reviewer != tester, "Select different reviewer and tester hosts")
    return {"review": fleet.auto_command({"agent": reviewer, "profile": "deep",
                                           "model": args.review_model}, hosts, read_only=True),
            "test": fleet.auto_command({"agent": tester, "profile": "balanced",
                                         "model": args.test_model}, hosts, read_only=True)}


def agent_verdict(argv, prompt, path, timeout, host, lease):
    try:
        result = subprocess.run([prompt if a == "{task_prompt}" else a for a in argv],
                                cwd=path, stdin=subprocess.DEVNULL, capture_output=True,
                                text=True, timeout=timeout, check=False, pass_fds=(lease,))
        if result.returncode:
            return {"verdict": "fail", "reason": "Agent exited nonzero", "exit_code": result.returncode}
        response = fleet.parse_agent_json(result.stdout, host)
        if (not isinstance(response, dict) or set(response) != {"verdict", "findings"}
                or response["verdict"] not in ("pass", "fail")
                or not isinstance(response["findings"], list)
                or not all(isinstance(v, str) and v.strip() for v in response["findings"])):
            raise ValueError("Invalid verdict")
        if response["findings"]:
            response["verdict"] = "fail"
        return response
    except (ValueError, OSError, subprocess.TimeoutExpired):
        return {"verdict": "fail", "reason": "Agent failed, timed out or returned invalid JSON"}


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
    """Run trusted argv checks and two independent agents; never merge or push."""
    checks = check_commands(args.check)
    fleet.need(1 <= args.timeout <= 3600, "Timeout must be 1–3600 seconds")
    hosts = fleet.available_hosts(args.host)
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
        # Protected candidates cannot earn a clean pass through model assertions.
        if baseline["status"] == "review_required":
            result = {"status": "review_required", "commit": head,
                      "reason": "Protected or cancelled changes require owner review", "verification": baseline["verification"]}
            if state.get("audit"):
                fleet.need(state["audit"]["status"] != "running", "An earlier audit requires recovery")
                state.setdefault("audit_history", []).append(state["audit"])
            state["audit"] = result
            fleet.save(directory, state)
            return result
        routes = choose_roles(state, hosts, args)
        workspace = Path(state["workspace"])
        fleet.need(not workspace.is_symlink() and not workspace.parent.is_symlink(),
                   "Audit workspace is a symlink")
        workspace.mkdir(parents=True, exist_ok=True)
        run_dir = Path(tempfile.mkdtemp(prefix="audit-", dir=directory))
        name = run_dir.name
        developers = developer_hosts(state)
        reviewer = routes["review"][1]["host"]
        audit = {**fleet.owner(), "independence": "limited" if reviewer in developers or None in developers or "manual" in developers
                 or len(hosts) == 1 else "separate_host", "status": "running", "commit": head, "id": name, "roles": {},
                 "note": "Agent verdicts are advisory; actual checks and trusted CI remain authoritative."}
        if state.get("audit"):
            fleet.need(state["audit"]["status"] != "running", "An earlier audit requires recovery")
            state.setdefault("audit_history", []).append(state["audit"])
        state["audit"] = audit
        fleet.save(directory, state)
        try:
            for role, (_, selection) in routes.items():
                path = workspace / (name + "-" + role)
                fleet.need(not path.exists() and not path.is_symlink(), "Audit worktree collision")
                fleet.command(root, "worktree", "add", "--detach", str(path), head)
                audit["roles"][role] = {"selection": selection, "worktree": str(path)}
                fleet.save(directory, state)

            def run_role(role):
                path = audit["roles"][role]["worktree"]
                argv, selection = routes[role]
                results = test_commands(checks, path, run_dir, args.timeout, lease) if role == "test" else {}
                # The tester evaluates coverage independently of the developer; it receives
                # measured exit codes, not potentially sensitive raw logs.
                if role == "test":
                    instruction = ("Independently assess regression tests and whether the measured checks "
                                   "cover the acceptance criteria. Missing coverage is a finding. "
                                   "Measured check exit codes: " + json.dumps(
                                       {k: v["exit_code"] for k, v in results.items()}))
                else:
                    instruction = ("Independently review the whole diff for defects, excessive code, "
                                   "security, policy bypass, missing tests and broken contracts.")
                prompt = (f"Read-only {role} of commit {head} against base {state['base']}. "
                          f"{instruction} Do not edit, commit, push or merge. "
                          "Return only JSON: {\"verdict\":\"pass\" or \"fail\",\"findings\":[strings]}. "
                          "Task acceptance contracts: " + json.dumps(
                              [{"goal": t["goal"], "paths": t["paths"], "checks": t["checks"]}
                               for t in state["tasks"].values()]))
                verdict = agent_verdict(argv, prompt, path, args.timeout, selection["host"], lease)
                unchanged = intact(path, head)
                return {**verdict, "checks": results, "unchanged": unchanged}

            with ThreadPoolExecutor(max_workers=2) as pool:
                futures = {role: pool.submit(run_role, role) for role in routes}
                for role, future in futures.items():
                    audit["roles"][role].update(future.result())
                    fleet.save(directory, state)
            test = audit["roles"]["test"]
            success = (all(r["verdict"] == "pass" and r["unchanged"] for r in audit["roles"].values())
                       and all(r["exit_code"] == 0 for r in test["checks"].values())
                       and fleet.commit(root, state["integration_ref"]) == head)
            audit["status"] = "pass" if success else "fail"
        except BaseException:
            audit["status"] = "fail"
            raise
        finally:
            # Preserve dirty/ignored artifacts for inspection; never force-remove.
            for info in audit["roles"].values():
                path = info["worktree"]
                try:
                    if (intact(path, head) and not fleet.command(path, "status", "--porcelain=v1",
                            "-z", "--untracked-files=all", "--ignored=matching")):
                        fleet.command(root, "worktree", "remove", path)
                        info["cleaned"] = True
                except (ValueError, OSError):
                    info["cleaned"] = False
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
                                       "checks", "agent", "profile", "model", "effort")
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
        for tid, task in checked["tasks"].items():
            if tid not in existing:
                existing[tid] = {**task, "status": "pending"}
        state["integration_checks"] = checked["integration_checks"]
        state.setdefault("audit_history", []).append(state.pop("audit"))
        state["repair_count"] = state.get("repair_count", 0) + 1
        fleet.save(directory, state)
        return state
