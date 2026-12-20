#!/usr/bin/env python3
"""Read-only Git change checks; not a complete security or CI harness."""
import argparse
import fnmatch
import json
import os
import subprocess
import sys

POLICY_PATH = ".engineering-governance.json"
PROTECTED = (
    ".github/workflows/**", ".github/actions/**", ".github/CODEOWNERS",
    ".github/dependabot.yml", "CODEOWNERS", "docs/CODEOWNERS",
    ".gitlab-ci.yml", "Jenkinsfile", ".pre-commit-config.yaml",
    ".gitleaks.toml", ".semgrep.yml", ".gitignore", ".gitattributes",
    ".gitmodules", POLICY_PATH, "AGENTS.md", "CLAUDE.md",
    ".claude/**", ".codex/**", ".agents/skills/**", ".cursor/rules/**",
    ".mcp.json", "mcp.json", "skills/**",
    ".eslintrc*", "eslint.config.*", "ruff.toml", ".ruff.toml",
    "pyproject.toml", ".golangci.*", "tsconfig*.json",
    "Makefile", "package.json", "go.mod", "Cargo.toml",
)
REVIEW = (
    "tests/**", "test/**", "**/tests/**", "**/test/**",
    "test_*.py", "*_test.go", "*.test.*", "*.spec.*",
    "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "go.sum",
    "Cargo.lock", "uv.lock", "poetry.lock",
)
DIFF_OPTS = ("--no-ext-diff", "--no-textconv", "--no-renames",
             "--no-relative", "--ignore-submodules=none")


def git(repo, *args, env=None):
    # Explicit whitespace baseline; path attributes may still override Git diagnostics.
    return subprocess.run(
        ["git", "--no-optional-locks", "-C", repo,
         "-c", "core.fsmonitor=false",
         "-c", "core.whitespace=blank-at-eol,blank-at-eof,space-before-tab",
         *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False, env=env,
    )


def require(result, message):
    if result.returncode:
        raise ValueError(message)
    return result.stdout


def records(data):
    return [os.fsdecode(p) for p in data.split(b"\0") if p]


def protected(path, patterns):
    # Basename-only patterns apply at any depth. Path patterns are root-relative;
    # Python fnmatch wildcards can cross directory separators.
    return any(fnmatch.fnmatchcase(path if "/" in pat else path.rsplit("/", 1)[-1], pat)
               for pat in patterns)


def string_list(value, field):
    if not isinstance(value, list) or any(
        not isinstance(v, str) or not v.strip() or "\0" in v
        for v in value
    ):
        raise ValueError(f"Policy {field} must be an array of nonempty strings")
    return value


def read_policy(root, base):
    """Read policy ONLY from the trusted base commit, never the candidate."""
    listing = require(git(root, "ls-tree", "-z", base, "--", POLICY_PATH),
                      "Could not locate base policy")
    if not listing:
        return {}, "defaults"
    # A symlink or tree at the policy path is not a valid configuration file.
    if not listing.startswith((b"100644 blob ", b"100755 blob ")):
        raise ValueError("Base policy must be a regular Git file")
    object_id = listing.split(b" ", 2)[2].split(b"\t", 1)[0].decode("ascii")
    size = int(require(git(root, "cat-file", "-s", object_id), "Could not size base policy"))
    if size > 65536:
        raise ValueError("Base policy exceeds 64 KiB")
    raw = require(git(root, "cat-file", "blob", object_id), "Could not read base policy")
    try:
        policy = json.loads(raw)
    except (ValueError, UnicodeError) as exc:
        raise ValueError("Invalid base policy JSON") from exc
    if (not isinstance(policy, dict) or type(policy.get("version")) is not int
            or policy["version"] != 1
            or set(policy) - {"version", "protected_paths", "review_paths", "required_checks"}):
        raise ValueError("Invalid base policy version or fields")
    for field in ("protected_paths", "review_paths", "required_checks"):
        string_list(policy.get(field, []), field)
    if len(set(policy.get("required_checks", []))) != len(policy.get("required_checks", [])):
        raise ValueError("Duplicate required check names")
    return policy, base


def resolve_commit(root, revision):
    return require(git(root, "rev-parse", "--verify", "--end-of-options",
                       revision + "^{commit}"), "Invalid commit: " + revision).decode().strip()


def inspect_diff(root, scope):
    changed = set(records(require(git(root, "diff", *DIFF_OPTS, "--name-only", "-z",
                                      *scope, "--"), "Could not read diff")))
    checked = git(root, "diff", *DIFF_OPTS, "--check", *scope, "--")
    if checked.returncode not in (0, 2):
        raise ValueError("Could not run Git diff --check")
    return changed, checked.returncode == 0


def run(args):
    root_line = require(git(args.repo, "rev-parse", "--show-toplevel"), "Not a Git worktree")
    root = os.fsdecode(root_line[:-1] if root_line.endswith(b"\n") else root_line)
    base = resolve_commit(root, args.base)
    head = resolve_commit(root, "HEAD" if args.worktree else args.head)
    ancestor = git(root, "merge-base", "--is-ancestor", base, head)
    if ancestor.returncode:
        raise ValueError("Base must be an ancestor of the candidate; use a trusted merge base")
    policy, source = read_policy(root, base)
    scopes = {"committed": [base, head]}
    if args.worktree:
        # Keep each transition separate so a later reversal cannot hide staged changes.
        scopes.update({"staged": ["--cached", head], "unstaged": []})
    changes, checks = {}, []
    changed = set()
    for name, scope in scopes.items():
        found, passed = inspect_diff(root, scope)
        changes[name] = sorted(found)
        changed |= found
        checks.append({"name": f"git_diff_check:{name}",
                       "status": "passed" if passed else "failed"})
    untracked, hidden, unmerged = set(), {}, set()
    if args.worktree:
        untracked = set(records(require(git(root, "ls-files", "--others",
                                             "--exclude-standard", "-z"),
                                       "Could not enumerate untracked paths")))
        for entry in records(require(git(root, "ls-files", "-v", "-z"),
                                     "Could not inspect index flags")):
            flag, path = entry[0], entry[2:]
            if flag.islower() or flag == "S":
                hidden[path] = flag
        for entry in records(require(git(root, "ls-files", "--unmerged", "-z"),
                                     "Could not inspect unmerged entries")):
            unmerged.add(entry.split("\t", 1)[1])
        changed |= untracked | unmerged
    checks.append({"name": "index_visibility", "status":
                   ("not_run" if not args.worktree else "review_required" if hidden else "passed")})
    checks.append({"name": "unmerged_index", "status":
                   ("not_run" if not args.worktree else "failed" if unmerged else "passed")})
    flagged = sorted(p for p in changed if protected(
        p, PROTECTED + tuple(policy.get("protected_paths", [])) + tuple(args.protect)))
    review = sorted(p for p in changed if protected(
        p, REVIEW + tuple(policy.get("review_paths", []))))
    checks.append({"name": "protected_paths", "status": "review_required" if flagged else "passed"})
    whitespace_ok = all(c["status"] == "passed" for c in checks if c["name"].startswith("git_diff_check:"))
    code = 3 if flagged or hidden else (1 if not whitespace_ok or unmerged else 0)
    # Configured checks describe required evidence, but this read-only checker never executes them.
    required = [{"name": name, "status": "not_run", "reason": "run via trusted repository tooling"}
                for name in policy.get("required_checks", [])]
    return code, {
        "schema_version": 1,
        "status": {0: "pass", 1: "fail", 3: "review_required"}[code],
        "base": base, "head": head, "scope": "worktree" if args.worktree else "committed",
        "policy_source": source,
        "changed_paths": sorted(changed), "changes_by_scope": changes,
        "untracked_paths": sorted(untracked), "protected_paths": flagged,
        "review_paths": review, "index_visibility_flags": hidden,
        "unmerged_paths": sorted(unmerged),
        "tracked_diff_check_passed": whitespace_ok,
        "checks": checks, "required_checks": required,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", default=".")
    parser.add_argument("--base", required=True, help="Explicit trusted ancestor commit")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--head", help="Candidate commit")
    mode.add_argument("--worktree", action="store_true", help="Include local tracked and untracked changes")
    parser.add_argument("--protect", action="append", default=[], metavar="GLOB",
                        help="Add a protected path pattern; repeatable")
    args = parser.parse_args()
    try:
        code, report = run(args)
    except (ValueError, OSError) as exc:
        code, report = 2, {"schema_version": 1, "status": "error", "message": str(exc)}
    print(json.dumps(report, indent=2, ensure_ascii=True))
    return code


if __name__ == "__main__":
    sys.exit(main())
