#!/usr/bin/env python3
"""Validate native task contracts and delivery evidence. Publishing belongs to the host."""
import argparse
import fcntl
import hashlib
import shlex
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time

import verify

ID = re.compile(r"[a-z0-9][a-z0-9-]{0,47}\Z")
FINISHED = {"completed", "review_required"}


def need(condition, message):
    if not condition:
        raise ValueError(message)


def identifier(value):
    need(isinstance(value, str) and ID.fullmatch(value), "Invalid fleet/task/agent identifier")
    return value


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def names(value, field):
    need(isinstance(value, list) and all(isinstance(x, str) and x.strip() for x in value)
         and len(set(value)) == len(value), f"Invalid {field}")
    return value


def scope_path(path):
    # Exact files or directory prefixes, not globs (case-fold conservatively).
    need(isinstance(path, str) and path and not path.startswith("/")
         and not any(c in path for c in "\\:*?[]\x00\n\r")
         and all(p not in ("", ".", "..", ".git") for p in path.split("/")),
         "Paths must be literal repository-relative files or directory prefixes")
    return path


def inside(path, prefix, conservative=False):
    if conservative:
        path, prefix = path.casefold(), prefix.casefold()
    return path == prefix or path.startswith(prefix + "/")


def validate_plan(plan):
    need(isinstance(plan, dict) and type(plan.get("version")) is int and plan["version"] == 1
         and not set(plan) - {"version", "fleet", "tasks", "integration_checks"}, "Invalid fleet plan")
    fleet = identifier(plan.get("fleet"))
    raw = plan.get("tasks")
    need(isinstance(raw, list) and 0 < len(raw) <= 100, "Plan must contain 1–100 tasks")
    tasks = {}
    for t in raw:
        need(isinstance(t, dict) and not set(t) - {
            "id", "goal", "paths", "depends_on", "contracts", "checks"}, "Invalid task")
        tid = identifier(t.get("id"))
        need(tid not in tasks, f"Duplicate task {tid}")
        need(isinstance(t.get("goal"), str) and t["goal"].strip(), f"Missing goal for {tid}")
        paths = [scope_path(p) for p in names(t.get("paths"), "paths")]
        need(paths, f"Missing path scope for {tid}")
        tasks[tid] = {"id": tid, "goal": t["goal"], "paths": paths,
                      "depends_on": names(t.get("depends_on", []), "depends_on"),
                      "contracts": names(t.get("contracts", []), "contracts"),
                      "checks": names(t.get("checks", []), "checks")}
    # Compute ancestor sets once; a bounded DAG traversal prevents repeated exponential work.
    prior, visiting = {}, set()
    def visit(tid):
        need(tid in tasks, f"Unknown dependency {tid}")
        need(tid not in visiting, "Cyclic task dependencies")
        if tid not in prior:
            visiting.add(tid)
            prior[tid] = set()
            for dep in tasks[tid]["depends_on"]:
                prior[tid].add(dep)
                prior[tid].update(visit(dep))
            visiting.remove(tid)
        return prior[tid]
    for tid in tasks:
        visit(tid)
    conflicts = []
    for i, (a, ta) in enumerate(tasks.items()):
        for b, tb in list(tasks.items())[i + 1:]:
            if a in prior[b] or b in prior[a]:
                continue
            overlap = [(p, q) for p in ta["paths"] for q in tb["paths"]
                       if inside(p, q, True) or inside(q, p, True)]
            contracts = sorted(set(ta["contracts"]) & set(tb["contracts"]))
            if overlap or contracts:
                conflicts.append({"tasks": [a, b], "paths": overlap, "contracts": contracts})
    need(not conflicts, "Unordered task scope conflicts: " + json.dumps(conflicts))
    return {"version": 1, "fleet": fleet, "tasks": tasks,
            "integration_checks": names(plan.get("integration_checks", []), "integration_checks")}


def command(root, *args, env=None):
    return verify.require(verify.git(str(root), *args, env=env), "Git operation failed: " + args[0])


def commit(root, ref):
    return verify.resolve_commit(str(root), ref)


def is_ancestor(root, a, b):
    result = verify.git(str(root), "merge-base", "--is-ancestor", a, b)
    need(result.returncode in (0, 1), "Could not check commit ancestry")
    return result.returncode == 0


def repo_paths(repo, fleet):
    root = Path(os.fsdecode(command(repo, "rev-parse", "--show-toplevel").rstrip(b"\n"))).resolve()
    common = Path(os.fsdecode(command(root, "rev-parse", "--path-format=absolute",
                                    "--git-common-dir").rstrip(b"\n"))).resolve()
    return root, common / "engineering-governance" / "fleets" / identifier(fleet)


@contextmanager
def locked(directory, name="lock", wait=10):
    # Kernel releases the lease after the last holder (including a test process) exits.
    directory.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + wait
    with (directory / name).open("a") as handle:
        while True:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError as exc:
                if time.monotonic() >= deadline:
                    raise ValueError("Fleet lease still held") from exc
                time.sleep(0.05)
        yield handle.fileno()


def save(directory, state):
    state["updated_at"] = datetime.now(timezone.utc).isoformat()
    # Atomic replacement: readers see either the old or new complete JSON.
    fd, name = tempfile.mkstemp(prefix="state-", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(name, directory / "state.json")
    finally:
        if os.path.exists(name):
            os.unlink(name)


def load(directory):
    need((directory / "state.json").is_file(), "Fleet not initialized")
    state = read_json(directory / "state.json")
    need(state.get("version") == 9, "Start a new fleet with a fresh ID")
    return state


def task_of(state, task):
    need(task in state["tasks"], f"Unknown task {task}")
    return state["tasks"][task]


def check_commands(values):
    checks = {}
    for value in values:
        name, sep, raw = value.partition("=")
        argv = shlex.split(raw)
        need(sep and name.strip() and name not in checks and argv
             and all(arg and "\0" not in arg for arg in argv),
             "Checks must be unique NAME=ARGV entries")
        checks[name] = argv
    return checks


def check_digest(checks):
    return hashlib.sha256(json.dumps(checks, sort_keys=True).encode()).hexdigest()


def init(root, directory, args):
    import fleet_cli
    plan = validate_plan(read_json(args.plan))
    need(args.max_workers > 0, "Worker limit must be positive")
    need(args.provider, "Explicit authorized providers required")
    vendors = {}
    for spec in args.provider:
        route, sep, vendor = spec.partition("=")
        need(route not in vendors and route not in ("pi", "opencode") and vendor not in ("pi", "opencode"),
             "Invalid or duplicate provider")
        vendors[identifier(route)] = fleet_cli.vendor(route, identifier(vendor) if sep else None)
    providers = list(vendors)
    mode = "cross_provider" if len(set(vendors.values())) > 1 else "native"
    native = args.native_provider
    need(native is None or native in providers, "Native provider outside approved set")
    if mode == "native":
        native = native or providers[0]
    need(plan["fleet"] == args.fleet, "Plan fleet does not match --fleet")
    routes = {}
    if mode == "cross_provider":
        routes = fleet_cli.review_routes(providers, args.review_route)
    else:
        need(not args.review_route, "Use a native peer session for one vendor")
    base = commit(root, args.base)
    checks = check_commands(args.check)
    policy, _ = verify.read_policy(str(root), base)
    required = set(plan["integration_checks"] + policy.get("required_checks", []))
    need(checks and required <= checks.keys(), "Pin all required checks at init")
    integration_ref = args.integration_ref if args.integration_ref.startswith("refs/heads/") else "refs/heads/" + args.integration_ref
    need(not integration_ref.startswith("refs/heads/fleet/"), "Use a separate integration branch")
    command(root, "show-ref", "--verify", integration_ref)
    integration = commit(root, integration_ref)
    need(is_ancestor(root, base, integration), "Integration must descend from base")
    with locked(directory):
        need(not (directory / "state.json").exists(), "Fleet already initialized")
        state = {"mode": mode, "review_routes": routes, "vendors": vendors, "native_provider": native, "providers": providers,
                 "check_digest": check_digest(checks), "check_names": sorted(checks),
                 "version": 9, "fleet": args.fleet, "max_workers": args.max_workers, "repo": str(root),
                 "base": base, "integration_ref": integration_ref,
                 "workspace": str(root.parent / (root.name + "-fleet-worktrees") / args.fleet),
                 "integration_checks": plan["integration_checks"],
                 "tasks": {k: {**v, "status": "pending"} for k, v in plan["tasks"].items()}}
        save(directory, state)
    return state


def needs_owner(task):
    return task["status"] == "review_required" and task.get("approval", {}).get("commit") != task["commit"]


def blocked_by(state, task, integration):
    blocked = []
    for dep in task["depends_on"]:
        predecessor = state["tasks"][dep]
        if needs_owner(predecessor):
            blocked.append({"task": dep, "reason": "owner_review"})
        elif predecessor["status"] not in FINISHED:
            blocked.append({"task": dep, "reason": "not_finished"})
        elif not is_ancestor(state["repo"], predecessor["commit"], integration):
            blocked.append({"task": dep, "reason": "not_integrated"})
    return blocked


def available_slots(state):
    return state["max_workers"] - sum(t["status"] == "claimed" for t in state["tasks"].values())


def status(directory):
    state = load(directory)
    integration = commit(state["repo"], state["integration_ref"])
    need(is_ancestor(state["repo"], state["base"], integration), "Integration ref moved outside base")
    for task in state["tasks"].values():
        if task["status"] == "pending":
            task["blocked_by"] = blocked_by(state, task, integration)
            task["ready"] = not task["blocked_by"]
    audit = state.get("audit")
    if audit and audit["commit"] != integration:
        audit["previous_status"], audit["status"] = audit["status"], "stale"
    state["available_slots"] = available_slots(state)
    state["integration_head"] = integration
    return state


def token_label(records):
    """Sum reported counts once per attempt. Missing evidence is never zero."""
    total = 0
    known = False
    partial = False
    for record in records:
        usage = record.get("usage") or {}
        count = record.get("tokens")
        if count is None and usage:
            count = usage.get("total_tokens")
            if count is None:
                parts = [usage[k] for k in ("input_tokens", "output_tokens") if k in usage]
                partial |= len(parts) < 2
                count = sum(parts) if parts else None
        partial |= count is None or record.get("status") == "running"
        if count is not None:
            total += count
            known = True
    return f"{total:,}" + (" (partial)" if partial else "") if known else "?"


def task_tokens(task, current):
    for owner in [*task.get("releases", []), task]:
        if owner.get("external") is False:
            yield owner.get("host_settings", {})
        yield from owner.get("attempts", [])
        run = current if owner is task else owner.get("execution")
        if run:
            yield run


def brief(state):
    """Read-only terminal summary. Native session activity is visible to the host."""
    labels = {"openai": "🟢 OpenAI", "anthropic": "🟠 Anthropic", "google": "✨ Google",
              "deepseek": "🐋 DeepSeek", "moonshotai": "🌙 Moonshot / Kimi",
              "zhipuai": "🔷 Zhipu / GLM", "minimax": "🟣 MiniMax", "bedrock": "☁️ Bedrock"}

    def label(route):
        if not isinstance(route, str) or route not in state["vendors"]:
            return "—"
        vendor = state["vendors"].get(route, route)
        return labels.get(vendor, "🤖 " + vendor)

    def settings(record):
        if "host_settings" in record:
            host = record["host_settings"]
            return f"host · model {host.get('model', '?')} · effort {host.get('effort', '?')}"
        requested, effective = record.get("requested", {}), record.get("effective", {})
        return (f"requested model {requested.get('model') or 'default'} · effort {requested.get('effort') or 'default'}"
                f" · observed model {effective.get('model') or '?'} · effort {effective.get('effort') or '?'}")

    lines = [f"Fleet {state['fleet']} · {state['integration_head'][:12]}"]
    for tid, task in state["tasks"].items():
        run = task.get("execution", {})
        phase = task["status"]
        if phase == "pending":
            blockers = ", ".join(b["task"] + "/" + b["reason"] for b in task["blocked_by"])
            phase = "blocked by " + blockers if blockers else "ready"
        elif phase == "claimed":
            phase = run.get("status", "assigned")
            if phase == "passed":
                phase = "rejected" if task.get("acceptance") == "rejected" else "awaiting finish"
        elif not needs_owner(task):
            phase = "accepted " + task["commit"][:12]
        tool = run.get("tool") or ("native" if task.get("external") is False else None)
        vendor = label(task.get("provider")) + (f" / {tool}" if tool else "")
        lines.append(f"{tid} · {task['goal']} · {phase}")
        lines.append(f"  {vendor} · {task.get('worker', '—')} · {', '.join(task['paths'])}")
        if run:
            lines.append(f"  {settings(run)} · attempt {attempts(task)} · {run['resume_status']}")
            if phase == "running":
                import fleet_cli
                run = run.copy()
                fleet_cli.record_session(run)
            sid = run.get("session")
            source = "observed" if run.get("observed_session") == sid and sid else "requested"
            session = f"{sid} ({source})" if sid else "unknown"
            lines.append(f"  session {session} · tokens {token_label(task_tokens(task, run))}")
            if task["status"] == "claimed":
                command = [sys.executable, str(Path(__file__).resolve()), "--repo", state["repo"],
                           "--fleet", state["fleet"]]
                target = ["--task", tid, "--worker", task["worker"]]
                if phase == "running":
                    lines.append("  only after confirmed stop: " + shlex.join(command + ["recover"] + target))
                elif phase != "awaiting finish" and sid and run["resume_status"] != "mismatch" and attempts(task) < 4:
                    lines.append("  " + shlex.join(command + ["resume"] + target + ["--session", sid]))
        elif task.get("external") is False:
            lines.append("  " + settings({"host_settings": task.get("host_settings", {})}))
            lines.append("  host reference " + task.get("native_session", "unknown") + " (host only)"
                         + " · tokens " + token_label(task_tokens(task, run)))
        else:
            lines.append("  session — · tokens " + token_label(task_tokens(task, run)))
    audit = state.get("audit", {})
    review = audit.get("review") if isinstance(audit.get("review"), dict) else {}
    if audit.get("status") == "stale":
        audit = {"status": "stale", "technical": "stale", "peer_review": "stale"}
        review = {}
    source = audit.get("source", {})
    lines.append(f"Audit {audit.get('status', 'not_run')} · checks {audit.get('technical', 'not_run')}"
                 f" · review {audit.get('peer_review', 'not_run')} {label(source.get('provider') or review.get('provider'))}")
    if source:
        lines.append("  " + settings(source))
        lines.append("  review session " + (source.get("session") or "unknown")
                     + " · tokens " + token_label([source.get("host_settings", source)]))
    return "\n".join("".join(c if c.isprintable() else " " for c in line) for line in lines)


def attempts(t):
    return sum(len(r.get("attempts", [])) + int("execution" in r) for r in [*t.get("releases", []), t])


def claim(directory, args):
    """Reserve only the task selected by the native host."""
    with locked(directory):
        state = load(directory)
        t = task_of(state, args.task)
        need(t["status"] == "pending", "Task already claimed")
        need(attempts(t) < 4, "Task attempt budget exhausted")
        if state["mode"] == "native":
            args.provider = args.provider or state["native_provider"]
            need(args.provider == state["native_provider"], "Use the native route for this vendor")
        need(args.provider in state["providers"], "Provider outside authorized fleet")
        if state["mode"] == "cross_provider":
            import fleet_cli
            peers = fleet_cli.review_routes(state["providers"], state["review_routes"], recheck=True)
            authors = {state["vendors"][x["provider"]] for x in state["tasks"].values() if "provider" in x}
            authors.add(state["vendors"][args.provider])
            if not any(x is not t and x["status"] == "pending" for x in state["tasks"].values()):
                need(any(authors - {state["vendors"][p]} for p in peers.values()),
                     "Reserve a different vendor for review before assigning the last task")
        need(all(r["worker"] != args.worker for r in t.get("releases", [])), "Use a fresh worker ID")
        need(all(x.get("worker") != args.worker or x["provider"] == args.provider
                 for x in state["tasks"].values()), "Worker belongs to another provider")
        root = state["repo"]
        head = commit(root, state["integration_ref"])
        need(is_ancestor(root, state["base"], head), "Integration ref moved outside base")
        blockers = blocked_by(state, t, head)
        need(not blockers, "Task blocked: " + json.dumps(blockers))
        need(available_slots(state) > 0, "Worker limit reached. Finish a claimed task first.")
        workspace = Path(state["workspace"])
        need(not workspace.is_symlink() and not workspace.parent.is_symlink(), "Worktree parent is a symlink")
        transfer = t.get("handoff") and state["vendors"][t["releases"][-1]["provider"]] != state["vendors"][args.provider]
        if t.get("handoff"):
            need(scoped_tree(t) == t["handoff_tree"], "Handoff snapshot changed")
        if not t.get("handoff") or transfer:
            suffix = f".r{len(t['releases'])}" if t.get("releases") else ""
            path = workspace / (args.task + suffix)
            need(not path.exists() and not path.is_symlink(), "Worktree path already exists")
            branch = f"fleet/{state['fleet']}/{args.task}{suffix}"
            if transfer:
                head = t["base"]
            command(root, "worktree", "add", "-b", branch, str(path), head)
            if transfer:
                command(path, "read-tree", "-m", "-u", head, t["handoff_tree"])
            t.update(branch=branch, worktree=str(path), base=head)
        t.update(external=args.provider != state["native_provider"], worker=identifier(args.worker),
                 provider=args.provider, status="claimed")
        save(directory, state)
        return t


def assignment(state, args):
    t = task_of(state, args.task)
    need(t["status"] == "claimed" and t["worker"] == args.worker, "Stale assignment")
    if getattr(args, "session", None) is not None:
        session = args.session.strip()
        need(not t["external"] and session and session.isprintable() and session == t.get("native_session", session),
             "Expected a consistent native session")
        t["native_session"] = session
    if getattr(args, "tokens", None) is not None:
        need(not t["external"] and t.get("native_session"), "Require bound native session for usage")
        t.setdefault("host_settings", {}).update(host_settings(None, None, args.tokens))
    return t


def host_settings(model, effort, tokens=None):
    values = {}
    if tokens is not None:
        need(type(tokens) is int and tokens >= 0, "Invalid host token count")
        values["tokens"] = tokens
    for key, value in (("model", model), ("effort", effort)):
        if value is not None:
            need(isinstance(value, str) and value.strip() and value.isprintable() and len(value) <= 128,
                 "Invalid host " + key)
            values[key] = value.strip()
    return values


def bind(directory, args):
    with locked(directory):
        state = load(directory)
        t = assignment(state, args)
        t.setdefault("host_settings", {}).update(host_settings(args.model, args.effort))
        save(directory, state)
        return {"task": args.task, "worker": args.worker, "native_session": t["native_session"],
                "host_settings": t["host_settings"]}


def inspect_worktree(t):
    path = t["worktree"]
    need(not Path(path).is_symlink() and command(path, "symbolic-ref", "--short", "HEAD").decode().strip()
         == t["branch"], "Task branch changed")
    code, report = verify.run(argparse.Namespace(repo=path, base=t["base"], head=None, worktree=True, protect=[]))
    need(not report["index_visibility_flags"] and not report["unmerged_paths"], "Inspect hidden or conflicted paths")
    return code, report


def check_progress(t, correcting=False):
    code, report = inspect_worktree(t)
    outside = [p for p in report["changed_paths"] if not any(inside(p, s) for s in t["paths"])]
    need(correcting or not outside, "Task changed paths outside its contract: " + json.dumps(outside))
    return code, report


def scoped_tree(t):
    import fleet_cli
    check_progress(t)
    tree = fleet_cli.capture_output(t)["tree"]
    changed = command(t["worktree"], "diff", "--name-only", "-z", "--no-renames", t["base"], tree)
    need(all(any(inside(os.fsdecode(p), root) for root in t["paths"]) for p in changed.split(b"\0") if p),
         "Snapshot outside task scope")
    return tree


def release(directory, args):
    """Retire a stopped assignment without discarding any work."""
    with locked(directory, "worker-" + identifier(args.task), wait=0), locked(directory):
        state = load(directory)
        t = assignment(state, args)
        need(t["external"] or args.native_stopped, "Confirm native session stopped")
        need(t.get("execution", {}).get("status") != "running" and
             (args.quarantine or t.get("execution", {}).get("status") != "passed" or t.get("acceptance") == "rejected"),
             "Recover interrupted execution or finish successful work")
        if args.handoff is not None:
            need(args.handoff.strip() and len(args.handoff) <= 2000, "Supply a concise handoff")
            snapshot = scoped_tree(t)
            run = t.get("execution", {})
            need(not run.get("verification_only") or snapshot == run["checkpoint"],
                 "Restore the verification baseline or quarantine before handoff")
        elif not args.quarantine:
            check_clean(t, t["base"])
        keys = ("worker", "native_session", "host_settings", "provider", "external", "branch", "worktree", "base", "execution", "attempts", "handoff", "handoff_tree", "acceptance")
        record = {k: t.pop(k) for k in keys if k in t}
        record["disposition"] = "handoff" if args.handoff else "quarantine" if args.quarantine else "clean"
        t.setdefault("releases", []).append(record)
        if args.handoff:
            t.update(handoff=args.handoff, handoff_tree=snapshot, **{k: record[k] for k in ("branch", "worktree", "base")})
        t["status"] = "pending"
        save(directory, state)
        return t


def recover(directory, args):
    name = "worker-" + identifier(args.task) if args.task else "lock"
    with locked(directory, name, wait=0):
        if not args.task:
            state = load(directory)
            audit = state.get("audit", {})
            need(audit.get("status") == "running", "No interrupted audit")
            audit["status"] = "interrupted"
            save(directory, state)
            return audit
        with locked(directory):
            state = load(directory)
            t = assignment(state, args)
            run = t.get("execution", {})
            need(run.get("status") == "running", "No interrupted worker")
            import fleet_cli
            run.update(status="interrupted", exit_code=None)
            fleet_cli.record_session(run)
            run.pop("tree", None)
            try:
                run["tree"] = scoped_tree(t)
                run["tree_source"] = "recovery"
            except (ValueError, OSError) as exc:
                run["snapshot_error"] = str(exc)
            save(directory, state)
            return run


def check_evidence(required, evidence_file):
    supplied = read_json(evidence_file) if evidence_file else {}
    need(isinstance(supplied, dict) and not set(supplied) - set(required),
         "Evidence must map declared check names to nonempty descriptions")
    need(all(isinstance(v, str) and v.strip() for v in supplied.values()), "Invalid evidence description")
    return [{"name": n, "status": "asserted_pass" if n in supplied else "not_run",
             "evidence": supplied.get(n)} for n in required]


def finish(directory, args):
    with locked(directory, "worker-" + identifier(args.task), wait=0), locked(directory):
        state = load(directory)
        t = assignment(state, args)
        try:
            accept_output(t, args)
        except (ValueError, OSError):
            t["acceptance"] = "rejected"
            save(directory, state)
            raise
        t["acceptance"] = "accepted"
        save(directory, state)
        return t


def accept_output(t, args):
    if t["external"]:
        run = t.get("execution", {})
        need(run.get("status") == "passed" and run.get("exit_code") == 0
             and run.get("provider") == t["provider"], "Require successful external execution")
    code, report = check_progress(t)
    need(not command(t["worktree"], "status", "--porcelain=v1", "-z", "--untracked-files=all"),
         "Task worktree has uncommitted changes")
    need(report["tracked_diff_check_passed"] and report["changed_paths"], "Require a clean, nonempty task diff")
    if t["external"]:
        head = report["head"]
        tree = command(t["worktree"], "rev-parse", head + "^{tree}").decode().strip()
        origin = head
        if run.get("uncommitted"):
            origin = command(t["worktree"], "show", "-s", "--format=%P", head).decode().strip()
        need(tree == run.get("tree") and origin == run.get("head"),
             "Finished commit differs from the worker output")
    evidence = check_evidence(t["checks"], args.evidence)
    need(all(c["status"] == "asserted_pass" for c in evidence), "Required checks lack evidence")
    t.update(status="review_required" if code == 3 else "completed",
             commit=report["head"], verification=report, evidence=evidence)


def approve(directory, args):
    with locked(directory):
        state = load(directory)
        if not args.task:
            need(args.commit == commit(state["repo"], state["integration_ref"]) and args.record.strip(),
                 "Require external approval of current integration SHA")
            state["owner"] = {"commit": args.commit, "record": args.record}
            save(directory, state)
            return state["owner"]
        t = task_of(state, args.task)
        need(needs_owner(t) and args.commit == t["commit"] and args.record.strip(),
             "Record owner approval for the exact protected commit")
        t["approval"] = {"commit": args.commit, "record": args.record}
        save(directory, state)
        return t


def cleanup_task(state, t):
    need(t["status"] in FINISHED, "Only finished tasks can be cleaned")
    need(not t.get("cleaned"), "Task already cleaned")
    check_clean(t, t["commit"])
    command(state["repo"], "worktree", "remove", t["worktree"])
    t["cleaned"] = True


def check_clean(t, expected):
    path = t["worktree"]
    need(commit(path, "HEAD") == expected, "Worktree commit changed")
    inspect_worktree(t)
    need(not command(path, "status", "--porcelain=v1", "-z",
                     "--untracked-files=all", "--ignored=matching"),
         "Worktree contains dirty, untracked or ignored files; clean manually")


def cleanup(directory, args):
    with locked(directory):
        state = load(directory)
        if not args.all:
            t = task_of(state, args.task)
            cleanup_task(state, t)
            save(directory, state)
            return t
        cleaned, blocked = [], []
        for tid, t in state["tasks"].items():
            if t["status"] not in FINISHED or t.get("cleaned"):
                continue
            try:
                cleanup_task(state, t)
            except (ValueError, OSError) as exc:
                blocked.append({"task": tid, "reason": str(exc)})
                continue
            save(directory, state)
            cleaned.append(tid)
        return {"cleaned": cleaned, "blocked": blocked}


def inspect_integration(state, head):
    root = state["repo"]
    need(is_ancestor(root, state["base"], head), "Integration ref moved outside base")
    missing = [tid for tid, t in state["tasks"].items() if t["status"] not in FINISHED
               or not is_ancestor(root, t["commit"], head)]
    code, report = verify.run(argparse.Namespace(repo=root, base=state["base"], head=head,
                                                  worktree=False, protect=[]))
    outside = [p for p in report["changed_paths"] if not any(
        inside(p, s) for t in state["tasks"].values() for s in t["paths"])]
    required = list(dict.fromkeys(state["check_names"] +
                                 [c["name"] for c in report["required_checks"]]))
    changed = set(report["changed_paths"])
    cancelled = [tid for tid, t in state["tasks"].items() if t["status"] in FINISHED
                 and changed.isdisjoint(t["verification"]["changed_paths"])]
    failed = missing or outside or not changed or not report["tracked_diff_check_passed"]
    protected = cancelled or code == 3 or any(t["status"] == "review_required" for t in state["tasks"].values())
    review = protected and (state.get("owner", {}).get("commit") != head or
                            any(needs_owner(t) for t in state["tasks"].values()))
    return {"status": "fail" if failed else "review_required" if review else "ready",
            "approval": "required" if review else "approved" if protected else "not_required",
            "missing_tasks": missing, "outside_scope": outside, "cancelled_tasks": cancelled,
            "verification": report, "required": required}


def developers(state):
    return {identity for t in state["tasks"].values() for r in [t, *t.get("releases", [])]
            for identity in (r["worker"], r.get("native_session")) if identity}


def check_peer(state, reviewer, provider):
    need(provider in state["providers"], "Reviewer outside authorized fleet")
    need(state["mode"] == "native" or any(
        state["vendors"][t["provider"]] != state["vendors"][provider] for t in state["tasks"].values()),
         "Require work and review spanning at least two providers")
    need(reviewer not in developers(state), "Developer cannot review own changes")


def review_passes(state, review, head):
    need(isinstance(review, dict) and set(review) == {"commit", "reviewer", "provider", "verdict", "findings", "coverage"}
         and review["commit"] == head and review["verdict"] in ("pass", "fail")
         and isinstance(review["coverage"], str) and review["coverage"].strip(),
         "Require native review and coverage assessment for the current commit")
    identifier(review["reviewer"])
    check_peer(state, review["reviewer"], review["provider"])
    names(review["findings"], "findings")
    return review["verdict"] == "pass" and not review["findings"]


def gate(directory, args):
    state = status(directory)
    result = inspect_integration(state, state["integration_head"])
    audit = state.get("audit", {})
    result["audit_status"] = audit.get("status", "missing")
    checks = audit.get("checks", {})
    result["evidence"] = [{"name": n, "status": "not_run" if n not in checks else
                           "stale" if result["audit_status"] == "stale" else
                           "passed" if checks[n]["exit_code"] == 0 else "failed"}
                          for n in result["required"]]
    result["commit"] = state["integration_head"]
    result["technical"] = audit.get("technical", "not_run")
    result["peer_review"] = audit.get("peer_review", "not_run")
    if result["audit_status"] == "stale":
        result["technical"] = result["peer_review"] = "stale"
    if result["status"] != "fail":
        source = audit.get("source", {})
        verified = (source.get("type") == "cli" and source.get("exit_code") == 0
                    and source.get("provider") == audit.get("review", {}).get("provider")
                    and source.get("reviewer") == audit.get("review", {}).get("reviewer")
                    if state["mode"] == "cross_provider" else
                    source.get("type") == "native_assertion" and source.get("session")
                    and source["session"] not in developers(state))
        ok = (verified and result["audit_status"] == "pass"
              and audit.get("check_digest") == state["check_digest"]
              and checks and set(state["check_names"]) == checks.keys() and set(result["required"]) <= checks.keys()
              and all(c["exit_code"] == 0 for c in checks.values())
              and audit.get("unchanged") is True and audit["commit"] == state["integration_head"]
              and review_passes(state, audit.get("review"), state["integration_head"]))
        if ok:
            result["status"] = "review_required" if result["approval"] == "required" else "pass"
        elif audit or result["status"] == "ready":
            result["status"] = "fail"
    if commit(state["repo"], state["integration_ref"]) != state["integration_head"]:
        result["status"] = "fail"
    return result


def execution_options(parser):
    parser.add_argument("--timeout", type=int, default=900)
    parser.add_argument("--model")
    parser.add_argument("--effort", choices=("low", "medium", "high"))
    transport = parser.add_mutually_exclusive_group()
    transport.add_argument("--opencode-model")
    transport.add_argument("--pi-model")


def main():
    import fleet_cli
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--repo", default=".")
    p.add_argument("--fleet")
    sub = p.add_subparsers(dest="action", required=True)
    sub.add_parser("discover")

    def worker_parser(name):
        parser = sub.add_parser(name)
        parser.add_argument("--task", required=True)
        parser.add_argument("--worker", required=True)
        if name in ("bind", "finish", "release"):
            parser.add_argument("--tokens", type=int, help="Cumulative host-reported tokens for this assignment")
        if name in ("finish", "release"):
            parser.add_argument("--session", help="Native developer session reference")
        return parser

    a = worker_parser("release")
    a.add_argument("--native-stopped", action="store_true")
    choice = a.add_mutually_exclusive_group()
    choice.add_argument("--handoff", metavar="SUMMARY")
    choice.add_argument("--quarantine", action="store_true")
    a = sub.add_parser("recover")
    a.add_argument("--worker")
    a.add_argument("--task")
    a = sub.add_parser("init")
    a.add_argument("--plan", required=True)
    a.add_argument("--base", required=True)
    a.add_argument("--integration-ref", required=True)
    a.add_argument("--check", action="append", required=True, metavar="NAME=ARGV")
    a.add_argument("--provider", action="append", help="Authorized backend ID or ID=vendor, repeat for each")
    a.add_argument("--native-provider")
    a.add_argument("--review-route", action="append", help="Eligible reviewer ID or pi:ID/MODEL or opencode:ID/MODEL")
    a.add_argument("--max-workers", type=int, default=3, help="Concurrent task reservations (default 3)")
    sub.add_parser("status").add_argument("--brief", action="store_true", help="Show tasks and worker progress")
    a = worker_parser("claim")
    a.add_argument("--provider")
    a = worker_parser("bind")
    a.add_argument("--session", required=True)
    a.add_argument("--model", help="Model reported by the native host")
    a.add_argument("--effort", help="Reasoning effort reported by the native host")
    a = worker_parser("resume")
    a.add_argument("--session", dest="resume_id", required=True)
    a.add_argument("--timeout", type=int, default=900)
    a.add_argument("--verify-only", action="store_true")
    a = worker_parser("launch")
    a.add_argument("--fresh", metavar="SUMMARY")
    a.add_argument("--verify-only", action="store_true")
    a.add_argument("--provider", required=True)
    execution_options(a)
    a = worker_parser("finish")
    a.add_argument("--evidence")
    a = sub.add_parser("approve")
    a.add_argument("--task")
    a.add_argument("--commit", required=True)
    a.add_argument("--record", required=True)
    a = sub.add_parser("cleanup")
    group = a.add_mutually_exclusive_group(required=True)
    group.add_argument("--task")
    group.add_argument("--all", action="store_true")
    sub.add_parser("gate")
    a = sub.add_parser("repair")
    a.add_argument("--commit", help="Audited SHA for external feedback")
    a.add_argument("--reason", help="Host-reported review finding or failed check")
    a.add_argument("--plan", required=True, help="Scoped follow-up tasks")
    a = sub.add_parser("close")
    a.add_argument("--reviewer")
    a.add_argument("--provider")
    a.add_argument("--review", help="Native review JSON for this commit")
    a.add_argument("--check", action="append", default=[], metavar="NAME=ARGV",
                   help="Trusted repository check command; parsed as argv, never shell")
    execution_options(a)
    args = p.parse_args()
    try:
        if args.action == "discover":
            print(json.dumps(fleet_cli.discover(), indent=2))
            return 0
        need(args.fleet, "--fleet is required")
        root, directory = repo_paths(args.repo, args.fleet)
        if args.action == "init":
            result = init(root, directory, args)
        elif args.action == "status":
            result = status(directory)
            if args.brief:
                print(brief(result))
                return 0
        else:
            from fleet_audit import close, repair
            actions = {"bind": bind, "resume": fleet_cli.launch,
                       "release": release, "launch": fleet_cli.launch, "recover": recover, "claim": claim,
                       "finish": finish, "approve": approve, "cleanup": cleanup, "gate": gate,
                       "close": close, "repair": repair}
            result = actions[args.action](directory, args)
        print(json.dumps(result, indent=2))
        if args.action in ("launch", "resume"):
            return 0 if result["status"] == "passed" else 1
        if args.action in ("gate", "close"):
            return {"pass": 0, "fail": 1, "review_required": 3}[result["status"]]
        if args.action == "cleanup" and args.all:
            return 1 if result["blocked"] else 0
        return 0
    except (ValueError, OSError) as exc:
        print(json.dumps({"status": "error", "message": str(exc)}))
        return 2


if __name__ == "__main__":
    sys.modules["fleet"] = sys.modules[__name__]
    sys.exit(main())
