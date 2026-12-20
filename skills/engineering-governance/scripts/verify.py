#!/usr/bin/env python3
"""Read-only, dependency-free Git change checks; not a full security scanner."""
import argparse
import fnmatch
import json
import os
import subprocess
import sys

PROTECTED = (
    ".github/workflows/**", ".github/actions/**", ".github/CODEOWNERS",
    "CODEOWNERS", "docs/CODEOWNERS", ".gitlab-ci.yml", "Jenkinsfile",
    ".pre-commit-config.yaml", ".gitleaks.toml", ".semgrep.yml",
    "AGENTS.md", "CLAUDE.md", ".claude/settings*.json", ".codex/config.toml",
    ".eslintrc*", "eslint.config.*", "ruff.toml", ".ruff.toml",
    "pyproject.toml", ".golangci.*", "tsconfig*.json",
    "Makefile", "package.json", "go.mod", "Cargo.toml",
)

def git(repo, *args):
    return subprocess.run(["git", "-C", repo, *args], stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, check=False)

def require(result, message):
    if result.returncode:
        raise ValueError(message)
    return result.stdout

def paths(data):
    return {os.fsdecode(p) for p in data.split(b"\0") if p}

def protected(path, patterns):
    # Basename-only patterns apply in all directories; path patterns are root-relative.
    return any(fnmatch.fnmatchcase(path if "/" in pat else path.rsplit("/", 1)[-1], pat)
               for pat in patterns)

def run(args):
    root = os.fsdecode(require(git(args.repo, "rev-parse", "--show-toplevel"),
                               "Not a Git worktree").rstrip(b"\n"))
    base = require(git(root, "rev-parse", "--verify", "--end-of-options",
                       args.base + "^{commit}"), "Invalid base commit").decode().strip()
    scope = [base]
    if not args.worktree:
        head = require(git(root, "rev-parse", "--verify", "--end-of-options",
                           args.head + "^{commit}"), "Invalid head commit").decode().strip()
        scope.append(head)
    opts = ("--no-ext-diff", "--no-textconv", "--no-renames")
    changed = paths(require(git(root, "diff", *opts, "--name-only", "-z", *scope, "--"),
                            "Could not read diff"))
    untracked = set()
    if args.worktree:
        untracked = paths(require(git(root, "ls-files", "--others", "--exclude-standard", "-z"),
                                  "Could not enumerate untracked paths"))
        changed |= untracked
    checked = git(root, "diff", *opts, "--check", *scope, "--")
    if checked.returncode not in (0, 2):
        raise ValueError("Could not run Git diff --check")
    flagged = sorted(p for p in changed if protected(p, PROTECTED + tuple(args.protect)))
    code = 3 if flagged else (1 if checked.returncode else 0)
    return code, {
        "status": {0: "pass", 1: "fail", 3: "review_required"}[code],
        "base": base, "head": "worktree" if args.worktree else head,
        "changed_paths": sorted(changed), "untracked_paths": sorted(untracked),
        "protected_paths": flagged, "tracked_diff_check_passed": checked.returncode == 0,
    }

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", default=".")
    parser.add_argument("--base", required=True, help="Explicit trusted comparison commit")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--head", help="Candidate commit")
    mode.add_argument("--worktree", action="store_true", help="Include local tracked and untracked changes")
    parser.add_argument("--protect", action="append", default=[], metavar="GLOB",
                        help="Add a protected path pattern; repeatable")
    args = parser.parse_args()
    try:
        code, report = run(args)
    except (ValueError, OSError) as exc:
        code, report = 2, {"status": "error", "message": str(exc)}
    print(json.dumps(report, indent=2, ensure_ascii=True))
    return code

if __name__ == "__main__":
    sys.exit(main())
