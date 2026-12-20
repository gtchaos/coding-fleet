#!/usr/bin/env python3
"""Local, provider-neutral fleet coordination. Never merges or deletes branches."""
import argparse
import fcntl
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timezone
import json
from functools import lru_cache
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

import verify

ID = re.compile(r"[a-z0-9][a-z0-9-]{0,47}\Z")
FINISHED = {"completed", "review_required"}
PROFILES = {"fast", "balanced", "deep"}
EFFORT_ORDER = ("minimal", "low", "medium", "high", "xhigh", "max")
EFFORTS = set(EFFORT_ORDER)
PROFILE_EFFORT = {"fast": "low", "balanced": "medium", "deep": "high"}
HOSTS = ("codex", "claude", "gemini", "deepseek", "opencode")
BINARIES = {"deepseek": "opencode"}
GEMINI_MODELS = {"fast": "flash", "balanced": "auto", "deep": "pro"}
MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/@+#-]{0,159}\Z")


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


def task_route(task):
    """A profile alone selects an operator route; an agent + profile selects a host-specific one."""
    agent, profile = task.get("agent"), task.get("profile")
    return f"{agent}:{profile}" if agent and profile else profile or agent or "manual"


def model_id(value):
    need(isinstance(value, str) and MODEL_ID.fullmatch(value), "Invalid model identifier")
    return value


def validate_plan(plan):
    need(isinstance(plan, dict) and type(plan.get("version")) is int and plan["version"] == 1
         and not set(plan) - {"version", "fleet", "tasks", "integration_checks"}, "Invalid fleet plan")
    fleet = identifier(plan.get("fleet"))
    raw = plan.get("tasks")
    need(isinstance(raw, list) and 0 < len(raw) <= 100, "Plan must contain 1–100 tasks")
    tasks = {}
    for t in raw:
        need(isinstance(t, dict) and not set(t) - {
            "id", "goal", "paths", "depends_on", "contracts", "checks", "agent", "profile",
            "model", "effort"}, "Invalid task")
        tid = identifier(t.get("id"))
        need(tid not in tasks, f"Duplicate task {tid}")
        need(isinstance(t.get("goal"), str) and t["goal"].strip(), f"Missing goal for {tid}")
        paths = [scope_path(p) for p in names(t.get("paths"), "paths")]
        need(paths, f"Missing path scope for {tid}")
        profile = t.get("profile", "balanced" if "agent" not in t else None)
        need(profile is None or isinstance(profile, str) and profile in PROFILES,
             f"Invalid profile for {tid}; choose fast, balanced or deep")
        agent = identifier(t["agent"]) if "agent" in t else (None if profile else "manual")
        model = model_id(t["model"]) if "model" in t else None
        effort = t.get("effort")
        need(effort is None or isinstance(effort, str) and effort in EFFORTS,
             f"Invalid reasoning effort for {tid}")
        need(not effort or not profile or profile == "fast" or
             EFFORT_ORDER.index(effort) >= EFFORT_ORDER.index(PROFILE_EFFORT[profile]),
             f"Reasoning effort is below the selected {profile} profile")
        tasks[tid] = {"id": tid, "goal": t["goal"], "paths": paths,
                      "depends_on": names(t.get("depends_on", []), "depends_on"),
                      "contracts": names(t.get("contracts", []), "contracts"),
                      "checks": names(t.get("checks", []), "checks"),
                      "agent": agent, "profile": profile, "model": model, "effort": effort}
    # Compute ancestor sets once; a bounded DAG traversal prevents repeated exponential work.
    prior, visiting, order = {}, set(), []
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
            order.append(tid)
        return prior[tid]
    for tid in tasks:
        visit(tid)
    # Topological order prevents a resource edge from reversing an existing dependency.
    last = {}
    for tid in order:
        t = tasks[tid]
        for key in t["contracts"]:
            if key.startswith("resource:"):
                need(key[9:].strip(), "Empty resource contract")
                if key in last and last[key] not in t["depends_on"]:
                    t["depends_on"].append(last[key])
                last[key] = tid
    prior.clear()
    order.clear()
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


def command(root, *args):
    return verify.require(verify.git(str(root), *args), "Git operation failed: " + args[0])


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
    # Kernel releases the lease after the last holder (including a worker) exits.
    directory.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + wait
    with (directory / name).open("a") as handle:
        while True:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError as exc:
                if time.monotonic() >= deadline:
                    raise ValueError("Fleet lease still held: " + name) from exc
                time.sleep(0.05)
        yield handle.fileno()


def owner():
    return {"pid": os.getpid(), "started_at": datetime.now(timezone.utc).isoformat()}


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
    return read_json(directory / "state.json")


def task_of(state, task):
    need(task in state["tasks"], f"Unknown task {task}")
    return state["tasks"][task]


def discover(requested=()):
    """Discover executable availability without reading credentials or contacting providers."""
    return [{"host": host, "binary": path, "installed": bool(path),
             "authentication": "unverified", "availability": "unknown" if path else "missing",
             "effort_control": host in ("codex", "claude"),
             "model_selection": {"codex": "host default or known ID",
                                 "claude": "host default or known ID",
                                 "gemini": "flash/auto/pro aliases or known ID",
                                 "deepseek": "authorized OpenCode DeepSeek catalog",
                                 "opencode": "known model#variant"}[host]}
            for host in (requested or HOSTS)
            for path in [shutil.which(BINARIES.get(host, host))]]


@lru_cache(maxsize=16)
def deepseek_catalog(binary):
    try:
        result = subprocess.run([binary, "models", "deepseek"], stdin=subprocess.DEVNULL,
                                capture_output=True, text=True, timeout=30, check=False)
    except subprocess.TimeoutExpired as exc:
        raise ValueError("DeepSeek catalog timed out") from exc
    need(result.returncode == 0, "DeepSeek catalog unavailable; configure OpenCode first")
    models = sorted({line.strip() for line in result.stdout.splitlines()
                     if line.strip().startswith("deepseek/") and MODEL_ID.fullmatch(line.strip())})
    need(models, "No DeepSeek models found in authorized OpenCode catalog")
    return models


def available_hosts(requested):
    """Explicit host list is consent; discovery alone does not authorize provider calls."""
    if requested:
        hosts = list(dict.fromkeys(requested))
    else:
        hosts = [host for host in HOSTS if host != "deepseek" and shutil.which(host)]
        need(len(hosts) == 1, "Auto host is ambiguous or unavailable; coordinator must select an authorized --host")
    commands = {}
    for host in hosts:
        need(host in HOSTS, "Unsupported auto host; use an explicit operator agent map")
        binary = shutil.which(BINARIES.get(host, host))
        need(binary, f"Authorized CLI not installed: {host}")
        commands[host] = str(Path(binary).absolute())
    return commands


def provider_models(host, binary):
    if host == "deepseek":
        return deepseek_catalog(binary)
    if host == "gemini":
        return list(GEMINI_MODELS.values())
    return []  # catalog unavailable; do not invent concrete model names


def deepseek_model(binary, profile, explicit):
    models = deepseek_catalog(binary)
    if explicit:
        need(explicit in models, "DeepSeek model/variant is not in the discovered catalog")
        return explicit
    hints = ("pro", "reasoner", "r1") if profile == "deep" else ("flash", "chat")
    candidates = [m for m in models if any(h in m.lower().split("/", 1)[1] for h in hints)]
    need(candidates, f"No known DeepSeek model for {profile}; coordinator must select an exact catalog model")
    # Prefer the catalog's model default; never fabricate a variant.
    return next((m for m in candidates if "#" not in m), candidates[0])



def auto_command(task, hosts, planning=False, override_profile=None, override_model=None):
    host = task.get("agent")
    if host in (None, "manual"):
        host = next(iter(hosts))
    need(host in hosts, f"Task host {host} is not authorized; select it explicitly or use --agents")
    previous = task.get("execution", {}).get("selection", {})
    same_host = previous.get("mode") == "auto" and previous.get("host") == host
    old_profile = previous.get("profile") if same_host else None
    profile = override_profile or old_profile or task.get("profile") or "balanced"
    effort = task.get("effort") or PROFILE_EFFORT[profile]
    if override_profile:
        effort = max(effort, PROFILE_EFFORT[profile], key=EFFORT_ORDER.index)
    if same_host and previous.get("requested_effort") in EFFORTS:
        effort = max(effort, previous["requested_effort"], key=EFFORT_ORDER.index)
    previous_model = previous.get("model") if same_host else None
    model = model_id(override_model) if override_model else (
        previous_model if previous_model and previous_model != "host_default" else task.get("model"))
    argv = [hosts[host]]
    applied = None
    note = None
    if host == "codex":
        need(effort in {"minimal", "low", "medium", "high", "xhigh"},
             "Requested reasoning effort is not a Codex option")
        argv += ["exec", "--sandbox", "read-only" if planning else "workspace-write",
                 "--config", f"model_reasoning_effort={effort}"]
        applied = effort
    elif host == "claude":
        need(effort in {"low", "medium", "high", "xhigh", "max"},
             "Requested reasoning effort is not a Claude Code option")
        argv += ["-p", "--effort", effort]
        if planning:
            argv += ["--permission-mode", "plan"]
        applied = effort
    elif host == "gemini":
        need(not task.get("effort"), "Gemini uses model aliases, not an independent reasoning effort flag")
        if override_profile and not override_model:
            model = GEMINI_MODELS[profile]
        model = model or GEMINI_MODELS[profile]
        argv += ["--approval-mode", "plan" if planning else "auto_edit", "--output-format", "text"]
        note = "Gemini model selection controls speed/reasoning; effort is host-managed"
    elif host == "deepseek":
        model = deepseek_model(hosts[host], profile, override_model or (
            None if override_profile else model))
        need(not task.get("effort") or model.endswith("#" + effort),
             "Explicit DeepSeek effort requires a matching catalog model variant")
        argv += ["run"]
        if planning:
            argv += ["--agent", "plan", "--format", "json"]
        note = "DeepSeek via OpenCode; actual effort is model/variant-managed"
    else:  # OpenCode uses model-specific variants; never guess a variant ID.
        argv += ["run"]
        if planning:
            argv += ["--agent", "plan", "--format", "json"]
        if override_profile:
            need(override_model and "#" in override_model,
                 "OpenCode profile escalation needs a newly selected known model variant")
        if model and "#" in model:
            note = "Explicit model variant controls reasoning; host determines its actual effort"
        else:
            need(planning, "OpenCode execution requires a known model#variant selected by the coordinator")
            note = "Planner uses the host-configured model; choose known execution variants in task contracts"
    if model:
        argv += ["--model", model]
    if host == "gemini":
        argv.append("--prompt")
    argv.append("{task_prompt}")
    selection = {"mode": "auto", "host": host, "profile": profile,
                 "model": model or "host_default", "requested_effort": effort,
                 "effort_flag": applied}
    if note:
        selection["note"] = note
    return argv, selection



def parse_agent_json(stdout, host=None):
    if host in {"opencode", "deepseek"}:
        # OpenCode headless JSONL includes tool and reasoning events. Use only the
        # final assistant text event; never parse tool output as a verdict.
        events = [json.loads(line) for line in stdout.splitlines() if line.strip()]
        need(all(isinstance(event, dict) for event in events), "Invalid OpenCode event stream")
        need(not any(event.get("type") == "error" for event in events), "OpenCode reported an error")
        parts = [event.get("part", {}).get("text") for event in events
                 if event.get("type") == "text" and isinstance(event.get("part"), dict)]
        need(parts and isinstance(parts[-1], str), "OpenCode returned no final text")
        stdout = parts[-1]
    return json.loads(stdout)


def plan_tasks(root, args):
    argv = args.argv[1:] if args.argv[:1] == ["--"] else args.argv
    if argv:
        need(not args.host and "{task_prompt}" in argv,
             "Supply a trusted planner command with {task_prompt}, or select --host")
        planning_host = "the explicitly authorized planner host"
    else:
        hosts = available_hosts([args.host] if args.host else None)
        argv, _ = auto_command({"profile": "deep"}, hosts, planning=True)
        planning_host = next(iter(hosts))
    need(not command(root, "status", "--porcelain=v1", "-z", "--untracked-files=all"),
         "Use a clean checkout for automated planning")
    original_head = commit(root, "HEAD")
    original_branch = verify.git(str(root), "symbolic-ref", "-q", "HEAD").stdout
    prompt = ("Inspect this repository in read-only mode and decompose the goal into a minimal DAG. "
              "Return ONLY a JSON object (no Markdown). Schema: "
              '{"version":1,"fleet":"' + args.fleet + '","tasks":[{"id":"lowercase-id",'
              '"goal":"clear acceptance criteria","paths":["literal/repo/path"],'
              '"depends_on":[],"contracts":[],"checks":[],"profile":"balanced"}],'
              '"integration_checks":[]}. '
              "Use exact file or directory prefixes, not globs. Overlapping paths or contracts "
              "must be ordered by dependencies. Prefer few independent tasks. "
              "Choose profile=fast for small mechanical/low-risk changes; balanced for ordinary "
              "implementation; deep for architecture, security, concurrency, data migrations or "
              "complex debugging/review. You may choose an exact model and effort for a task only "
              "from the host-confirmed available and authorized model catalog; use model and effort keys. "
              "If no alternate model is known, deliberately select the current host default for Codex/Claude "
              "and let the profile derive effort. OpenCode execution needs an exact known model#variant. "
              "Planning host: " + planning_host + ". "
              "Include agent only if the goal explicitly authorizes that host. "
              "Do not guess model IDs or CLI flags. Do not edit files, "
              "change Git state, or execute implementation tasks. Goal: " + args.goal)
    candidate = subprocess.run([prompt if x == "{task_prompt}" else x for x in argv],
                               cwd=str(root), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=sys.stderr, text=True, shell=False, check=False)
    need(commit(root, "HEAD") == original_head
         and verify.git(str(root), "symbolic-ref", "-q", "HEAD").stdout == original_branch
         and not command(root, "status", "--porcelain=v1", "-z", "--untracked-files=all"),
         "Planner modified the checkout; inspect its changes manually")
    need(candidate.returncode == 0, "Planner command failed")
    plan = parse_agent_json(candidate.stdout, planning_host)
    checked = validate_plan(plan)
    need(checked["fleet"] == args.fleet, "Planner returned a different fleet")
    if args.output:
        with open(args.output, "x", encoding="utf-8") as f:
            json.dump(plan, f, indent=2)
            f.write("\n")
    return plan


def init(root, directory, args):
    plan = validate_plan(read_json(args.plan))
    need(plan["fleet"] == args.fleet, "Plan fleet does not match --fleet")
    base = commit(root, args.base)
    integration_ref = args.integration_ref if args.integration_ref.startswith("refs/heads/") else "refs/heads/" + args.integration_ref
    need(not integration_ref.startswith("refs/heads/fleet/"), "Use a separate integration branch")
    command(root, "show-ref", "--verify", integration_ref)
    integration = commit(root, integration_ref)
    need(is_ancestor(root, base, integration), "Integration must descend from base")
    with locked(directory):
        need(not (directory / "state.json").exists(), "Fleet already initialized")
        state = {"version": 1, "fleet": args.fleet, "repo": str(root),
                 "base": base, "integration_ref": integration_ref,
                 "workspace": str(root.parent / (root.name + "-fleet-worktrees") / args.fleet),
                 "integration_checks": plan["integration_checks"],
                 "tasks": {k: {**v, "status": "pending"} for k, v in plan["tasks"].items()}}
        save(directory, state)
    return state


def blocked_by(state, task, integration):
    blocked = []
    for dep in task["depends_on"]:
        predecessor = state["tasks"][dep]
        if predecessor["status"] not in FINISHED:
            blocked.append({"task": dep, "reason": "not_finished"})
        elif not is_ancestor(state["repo"], predecessor["commit"], integration):
            blocked.append({"task": dep, "reason": "not_integrated"})
    return blocked


def status(directory):
    state = load(directory)
    integration = commit(state["repo"], state["integration_ref"])
    need(is_ancestor(state["repo"], state["base"], integration), "Integration ref moved outside base")
    for task in state["tasks"].values():
        task["route"] = task_route(task)
        if task["status"] == "pending":
            task["blocked_by"] = blocked_by(state, task, integration)
            task["ready"] = not task["blocked_by"]
    audit = state.get("audit")
    if audit and audit["commit"] != integration and audit["status"] != "running":
        audit["previous_status"], audit["status"] = audit["status"], "stale"
    state["integration_head"] = integration
    return state


def schedule(directory, limit):
    need(1 <= limit <= 100, "Limit must be 1–100")
    with locked(directory):
        state = load(directory)
        root = state["repo"]
        integration = commit(root, state["integration_ref"])
        need(is_ancestor(root, state["base"], integration), "Integration ref moved outside base")
        active = sum(t["status"] in ("running", "creating") for t in state["tasks"].values())
        started = []
        for t in state["tasks"].values():
            if active >= limit:
                break
            if t["status"] != "pending":
                continue
            if blocked_by(state, t, integration):
                continue
            path = Path(state["workspace"]) / t["id"]
            branch = f"fleet/{state['fleet']}/{t['id']}"
            # Refuse collisions, symlinks or existing paths; never forcibly reuse a worktree.
            need(not path.exists() and not path.is_symlink(), f"Worktree path already exists: {path}")
            need(not any(p.is_symlink() for p in [path.parent, path.parent.parent]),
                 "Worktree parent is a symlink")
            path.parent.mkdir(parents=True, exist_ok=True)
            t.update(status="creating", branch=branch, worktree=str(path), base=integration)
            save(directory, state)
            result = verify.git(root, "worktree", "add", "-b", branch, str(path), integration)
            if result.returncode:
                t["creation_error"] = "Git worktree add failed; inspect manually"
                save(directory, state)
                raise ValueError(t["creation_error"])
            t["status"] = "running"
            save(directory, state)
            started.append({**t, "route": task_route(t)})
            active += 1
        return {"started": started, "integration": integration}


def check_evidence(required, evidence_file):
    supplied = read_json(evidence_file) if evidence_file else {}
    need(isinstance(supplied, dict) and not set(supplied) - set(required),
         "Evidence must map declared check names to nonempty descriptions")
    need(all(isinstance(v, str) and v.strip() for v in supplied.values()), "Invalid evidence description")
    return [{"name": n, "status": "asserted_pass" if n in supplied else "not_run",
             "evidence": supplied.get(n)} for n in required]


def inspect_task(t):
    path = t["worktree"]
    branch = command(path, "symbolic-ref", "--short", "HEAD").decode().strip()
    need(branch == t["branch"], "Task worktree is on an unexpected branch")
    need(not command(path, "status", "--porcelain=v1", "-z", "--untracked-files=all"),
         "Task worktree has uncommitted changes")
    code, report = verify.run(argparse.Namespace(repo=path, base=t["base"], head=None,
                                                  worktree=True, protect=[]))
    need(not report["index_visibility_flags"], "Task index has hidden paths")
    need(report["tracked_diff_check_passed"] and not report["unmerged_paths"], "Task diff check failed")
    need(report["changed_paths"], "Task has no committed change")
    outside = [p for p in report["changed_paths"] if not any(inside(p, s) for s in t["paths"])]
    need(not outside, "Task changed paths outside its contract: " + json.dumps(outside))
    return code, report


def finish(directory, args):
    with locked(directory):
        state = load(directory)
        t = task_of(state, args.task)
        need(t["status"] == "running", "Task is not running")
        execution = t.get("execution", {})
        need(execution.get("status") != "running", "Agent still running")
        need(execution.get("status") in (None, "exited") and execution.get("exit_code", 0) == 0,
             "Agent execution failed or was interrupted; fix or rerun before finishing")
        code, report = inspect_task(t)
        evidence = check_evidence(t["checks"], args.evidence)
        need(all(c["status"] == "asserted_pass" for c in evidence), "Required checks lack evidence")
        t.update(status="review_required" if code == 3 else "completed",
                 commit=report["head"], verification=report, evidence=evidence)
        save(directory, state)
        return t


def run_agent(directory, task, argv, route=None, selection=None):
    with locked(directory, "worker-" + identifier(task), wait=0) as lease:
        return run_worker(directory, task, argv, route, selection, lease)


def run_worker(directory, task, argv, route, selection, lease):
    need(argv and all(isinstance(a, str) and a and "\0" not in a for a in argv),
         "Agent command must be a nonempty argv array")
    with locked(directory):
        state = load(directory)
        t = task_of(state, task)
        need(t["status"] == "running", "Task is not running")
        need(t.get("execution", {}).get("status") != "running", "Agent already running")
        path = t["worktree"]
        need(command(path, "symbolic-ref", "--short", "HEAD").decode().strip() == t["branch"],
             "Task worktree is on an unexpected branch")
        execution_route = route or "manual"
        if selection and selection.get("host"):
            t["developers"] = sorted(set(t.get("developers", [])) | {selection["host"]})
        t["execution"] = {**owner(), "status": "running", "route": execution_route,
                          "selection": selection or {"mode": "manual"}}
        save(directory, state)
        contract = {k: t[k] for k in ("id", "goal", "paths", "contracts", "checks",
                                     "agent", "branch", "base", "worktree")}
        contract.update(profile=t.get("profile"), model=t.get("model"), effort=t.get("effort"),
                        requested_route=task_route(t), selection=selection or {"mode": "manual"})
    # Auto commands use allowlisted installed hosts; explicit maps are operator-owned.
    # No shell, no plan commands, no credential management. Prompt is one argv element.
    prompt = ("Implement this approved task contract. Stay in its path scope, run its checks, "
              "commit the result locally, and report evidence. Do not merge or push.\n"
              + json.dumps(contract, ensure_ascii=True))
    env = dict(os.environ, EG_TASK_CONTRACT=json.dumps(contract))
    resolved = [prompt if a == "{task_prompt}" else a for a in argv]
    outcome = {"status": "interrupted", "exit_code": None, "route": execution_route}
    try:
        completed = subprocess.run(resolved, cwd=path, env=env, stdin=subprocess.DEVNULL,
                                   stdout=sys.stderr, stderr=sys.stderr, shell=False, check=False, pass_fds=(lease,))
        outcome = {"status": "exited", "exit_code": completed.returncode, "route": execution_route}
    except OSError:
        outcome = {"status": "launch_failed", "exit_code": None, "route": execution_route}
    finally:
        with locked(directory):
            state = load(directory)
            outcome["selection"] = selection or {"mode": "manual"}
            target = task_of(state, task)
            target["execution"].update(outcome)
            save(directory, state)
    return {"task": task, **outcome}


def dispatch(directory, args):
    state = load(directory)
    pending = [t for t in state["tasks"].values() if t["status"] == "pending"]
    if not pending:
        return {"executions": []}
    choices = {}
    if args.agents:
        agents = read_json(args.agents)
        need(isinstance(agents, dict) and all(isinstance(v, list) and v and
             all(isinstance(x, str) and x and "\0" not in x for x in v) for v in agents.values()),
             "Agent map must contain nonempty argv arrays")
        missing = sorted({task_route(t) for t in pending if task_route(t) not in agents})
        need(not missing, "Missing operator-defined profile/agent routes: " + ", ".join(missing))
        choices = {t["id"]: (agents[task_route(t)], {"mode": "operator_route"}) for t in pending}
    else:
        hosts = available_hosts(args.host)
        # The coordinator selects models. For unspecified hosts prefer supported
        # controls, then balance the active workload among equally capable hosts.
        load_by_host = {h: 0 for h in hosts}
        for t in state["tasks"].values():
            active = t.get("execution", {}).get("selection", {}).get("host")
            if t["status"] == "running" and active in hosts:
                load_by_host[active] += 1
        for t in pending:
            host = t.get("agent")
            if host in (None, "manual"):
                need(len(hosts) == 1 or not t.get("model"), "Choose a host for an exact model")
                candidates = [h for h in hosts if (h != "opencode" or t.get("model"))
                              and (not t.get("effort") or h in ("codex", "claude"))]
                need(candidates, "No capable host: OpenCode needs a known model#variant")
                effort = t.get("effort")
                if effort in ("minimal", "max"):
                    candidates = [h for h in candidates if h == ("codex" if effort == "minimal" else "claude")]
                need(candidates, "No authorized host supports requested effort")
                def rank(h):
                    if t.get("profile") == "deep":
                        return (h not in ("codex", "claude"), load_by_host[h])
                    if t.get("profile") == "fast":
                        return (h not in ("gemini", "deepseek"), load_by_host[h])
                    return (load_by_host[h],)
                host = min(candidates, key=rank)
            choices[t["id"]] = auto_command({**t, "agent": host}, hosts)
            load_by_host[host] += 1
    batch = schedule(directory, args.limit)["started"]
    if not batch:
        return {"executions": []}
    with ThreadPoolExecutor(max_workers=len(batch)) as workers:
        jobs = []
        for t in batch:
            argv, selection = choices[t["id"]]
            route = t["route"] if args.agents else f"{selection['host']}:{selection['profile']}"
            jobs.append(workers.submit(run_agent, directory, t["id"], argv, route, selection))
        return {"executions": [j.result() for j in jobs]}


def execute_task(directory, args):
    argv = args.argv[1:] if args.argv[:1] == ["--"] else args.argv
    if argv:
        need(not (args.host or args.profile or args.model), "Explicit argv cannot be combined with auto options")
        return run_agent(directory, args.task, argv)
    task = task_of(load(directory), args.task)
    # An authorized coordinator can escalate a failed task explicitly, never auto-retry
    # or silently downgrade. Retry remains an operator/host decision.
    if args.profile:
        previous = task.get("execution", {}).get("selection", {}).get("profile") or task.get("profile") or "balanced"
        order = list(PROFILE_EFFORT)
        need(order.index(args.profile) >= order.index(previous), "Refusing automatic profile downgrade")
    previous_host = task.get("execution", {}).get("selection", {}).get("host")
    hosts = available_hosts([args.host or previous_host] if args.host or previous_host else None)
    argv, selection = auto_command(task, hosts, override_profile=args.profile, override_model=args.model)
    return run_agent(directory, args.task, argv, f"{selection['host']}:{selection['profile']}", selection)


def transition(directory, args):
    with locked(directory):
        state = load(directory)
        t = task_of(state, args.task)
        need(t.get("execution", {}).get("status") != "running", "Agent still running")
        if args.action == "fail":
            need(t["status"] == "running", "Task is not running")
            t.update(status="failed", failure=args.reason)
        else:
            need(t["status"] == "failed", "Task is not failed")
            t["status"] = "running"
            t.pop("failure", None)
        save(directory, state)
        return t


def cleanup_task(state, t):
    need(t["status"] in FINISHED, "Only finished tasks can be cleaned")
    need(not t.get("cleaned"), "Task already cleaned")
    path = t["worktree"]
    need(commit(path, "HEAD") == t["commit"], "Worktree commit changed after finish")
    need(command(path, "symbolic-ref", "--short", "HEAD").decode().strip() == t["branch"],
         "Unexpected task branch")
    need(not command(path, "status", "--porcelain=v1", "-z",
                     "--untracked-files=all", "--ignored=matching"),
         "Worktree contains dirty, untracked or ignored files; clean manually")
    _, report = verify.run(argparse.Namespace(repo=path, base=t["base"], head=None,
                                               worktree=True, protect=[]))
    need(not report["index_visibility_flags"] and not report["unmerged_paths"],
         "Index has hidden or unmerged paths")
    command(state["repo"], "worktree", "remove", path)
    t["cleaned"] = True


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
    required = list(dict.fromkeys(state["integration_checks"] +
                                 [c["name"] for c in report["required_checks"]]))
    changed = set(report["changed_paths"])
    cancelled = [tid for tid, t in state["tasks"].items() if t["status"] in FINISHED
                 and changed.isdisjoint(t["verification"]["changed_paths"])]
    failed = missing or outside or not changed or not report["tracked_diff_check_passed"]
    review = cancelled or code == 3 or any(t["status"] == "review_required" for t in state["tasks"].values())
    return {"status": "fail" if failed else "review_required" if review else "ready",
            "missing_tasks": missing, "outside_scope": outside, "cancelled_tasks": cancelled,
            "verification": report, "required": required}


def gate(directory, args):
    state = status(directory)
    result = inspect_integration(state, state["integration_head"])
    audit = state.get("audit", {})
    result["audit_status"] = audit.get("status", "missing")
    checks = audit.get("roles", {}).get("test", {}).get("checks", {})
    result["evidence"] = [{"name": n, "status": "not_run" if n not in checks else
                           "stale" if result["audit_status"] == "stale" else
                           "passed" if checks[n]["exit_code"] == 0 else "failed"}
                          for n in result["required"]]
    if result["status"] == "ready":
        ok = (result["audit_status"] == "pass" and checks and set(result["required"]) <= checks.keys()
              and all(c["exit_code"] == 0 for c in checks.values())
              and all(audit["roles"].get(r, {}).get("verdict") == "pass" for r in ("review", "test")))
        result["status"] = "pass" if ok else "fail"
    if commit(state["repo"], state["integration_ref"]) != state["integration_head"]:
        result["status"] = "fail"
    return result


def recover(directory):
    with locked(directory, wait=0):
        state = load(directory)
        recovered, inspect = [], []
        for tid, t in state["tasks"].items():
            execution = t.get("execution", {})
            if t["status"] == "creating":
                path = Path(t["worktree"])
                if not path.exists() and not path.is_symlink() and verify.git(
                        state["repo"], "show-ref", "--verify", "--quiet", "refs/heads/" + t["branch"]).returncode == 1:
                    t["status"] = "pending"
                    recovered.append(tid)
                else:
                    inspect.append(tid)
            elif execution.get("status") == "running":
                with locked(directory, "worker-" + tid, wait=0):
                    path = t["worktree"]
                    need(command(path, "symbolic-ref", "--short", "HEAD").decode().strip() == t["branch"]
                         and is_ancestor(path, t["base"], commit(path, "HEAD")), "Inspect unexpected worktree")
                    execution.update(status="interrupted", exit_code=None)
                    t.update(status="failed", failure="Worker interrupted; inspect before retry")
                    recovered.append(tid)
        if state.get("audit", {}).get("status") == "running":
            state["audit"].update(status="interrupted")
            recovered.append("audit")
        save(directory, state)
        return {"recovered": recovered, "inspect": inspect}


def next_action(directory):
    state = status(directory)
    tasks = state["tasks"]
    def action(name, ids=()):
        return {"next_action": name, "tasks": list(ids), "commit": state["integration_head"]}
    for tid, t in tasks.items():
        execution = t.get("execution", {})
        if t["status"] == "creating" or execution.get("status") == "running":
            try:
                with locked(directory, "worker-" + tid if t["status"] == "running" else "lock", wait=0):
                    return action("recover", [tid])
            except ValueError:
                return action("wait", [tid])
        if t["status"] == "failed":
            return action("retry", [tid])
        if t["status"] == "running":
            return action("finish" if execution.get("exit_code") == 0 else "run", [tid])
        if t["status"] == "review_required":
            return action("owner_review", [tid])
        if t["status"] in FINISHED and not is_ancestor(state["repo"], t["commit"], state["integration_head"]):
            return action("integrate", [tid])
    ready = [tid for tid, t in tasks.items() if t.get("ready")]
    if ready:
        return action("dispatch", ready)
    result = gate(directory, None)
    if result["status"] == "pass":
        return action("prepare_pr")
    if result["status"] == "review_required" or result["outside_scope"] or not result["verification"]["changed_paths"]:
        return action("owner_review")
    if result["audit_status"] == "running":
        try:
            with locked(directory, wait=0):
                return action("recover")
        except ValueError:
            return action("wait")
    if result["audit_status"] == "fail":
        return action("repair" if state.get("repair_count", 0) < 2 else "owner_review")
    return action("close")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--repo", default=".")
    p.add_argument("--fleet")
    sub = p.add_subparsers(dest="action", required=True)
    a = sub.add_parser("discover")
    a.add_argument("--host", choices=HOSTS, action="append", help="Authorize catalog lookup for named hosts")
    a = sub.add_parser("plan")
    a.add_argument("--goal", required=True)
    a.add_argument("--output")
    a.add_argument("--host", choices=HOSTS)
    a.add_argument("argv", nargs=argparse.REMAINDER)
    a = sub.add_parser("init")
    a.add_argument("--plan", required=True)
    a.add_argument("--base", required=True)
    a.add_argument("--integration-ref", required=True)
    sub.add_parser("status")
    sub.add_parser("next")
    sub.add_parser("recover")
    a = sub.add_parser("schedule")
    a.add_argument("--limit", type=int, default=4)
    a = sub.add_parser("dispatch")
    a.add_argument("--limit", type=int, default=4)
    mode = a.add_mutually_exclusive_group()
    mode.add_argument("--agents")
    mode.add_argument("--host", choices=HOSTS, action="append")
    a = sub.add_parser("run")
    a.add_argument("--task", required=True)
    a.add_argument("--host", choices=HOSTS)
    a.add_argument("--profile", choices=tuple(PROFILE_EFFORT))
    a.add_argument("--model")
    a.add_argument("argv", nargs=argparse.REMAINDER)
    a = sub.add_parser("finish")
    a.add_argument("--task", required=True)
    a.add_argument("--evidence")
    a = sub.add_parser("cleanup")
    group = a.add_mutually_exclusive_group(required=True)
    group.add_argument("--task")
    group.add_argument("--all", action="store_true")
    a = sub.add_parser("fail")
    a.add_argument("--task", required=True)
    a.add_argument("--reason", required=True)
    a = sub.add_parser("retry")
    a.add_argument("--task", required=True)
    a = sub.add_parser("gate")
    a.add_argument("--evidence")
    a = sub.add_parser("repair")
    a.add_argument("--plan", required=True, help="New scoped tasks to address failed audit")
    a = sub.add_parser("close")
    a.add_argument("--host", choices=HOSTS, action="append", required=True)
    a.add_argument("--reviewer", choices=HOSTS)
    a.add_argument("--tester", choices=HOSTS)
    a.add_argument("--review-model")
    a.add_argument("--test-model")
    a.add_argument("--check", action="append", default=[], metavar="NAME=ARGV",
                   help="Trusted repository check command; parsed as argv, never shell")
    a.add_argument("--timeout", type=int, default=900)
    args = p.parse_args()
    try:
        if args.action == "discover":
            rows = discover(args.host or ())
            if args.host:
                for row in rows:
                    if row["installed"]:
                        row["models"] = provider_models(row["host"], row["binary"])
            print(json.dumps({"hosts": rows}, indent=2))
            return 0
        need(args.fleet, "--fleet is required for fleet operations")
        root, directory = repo_paths(args.repo, args.fleet)
        if args.action == "plan":
            result = plan_tasks(root, args)
        elif args.action == "init":
            result = init(root, directory, args)
        elif args.action == "status":
            result = status(directory)
        elif args.action == "next":
            result = next_action(directory)
        elif args.action == "recover":
            result = recover(directory)
        elif args.action == "schedule":
            result = schedule(directory, args.limit)
        elif args.action == "dispatch":
            result = dispatch(directory, args)
        elif args.action == "run":
            result = execute_task(directory, args)
        elif args.action in ("close", "repair"):
            from fleet_audit import close, repair
            result = (close if args.action == "close" else repair)(directory, args)
        elif args.action in ("fail", "retry"):
            result = transition(directory, args)
        else:
            result = {"finish": finish, "cleanup": cleanup, "gate": gate}[args.action](directory, args)
        print(json.dumps(result, indent=2))
        if args.action in ("gate", "close"):
            return {"pass": 0, "fail": 1, "review_required": 3}[result["status"]]
        if args.action == "cleanup" and args.all:
            return 1 if result["blocked"] else 0
        if args.action == "run":
            return 0 if result["exit_code"] == 0 else 1
        if args.action == "dispatch":
            return 0 if all(r["exit_code"] == 0 for r in result["executions"]) else 1
        return 0
    except (ValueError, OSError) as exc:
        print(json.dumps({"status": "error", "message": str(exc)}))
        return 2


if __name__ == "__main__":
    sys.exit(main())
