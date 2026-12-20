#!/bin/sh
set -eu

repo_url=https://github.com/gtchaos/engineering-governance-skill.git
install_dir="${HOME}/.engineering-governance"
skill_dir="$install_dir/skills/engineering-governance"

command -v git >/dev/null 2>&1 || { echo "Git is required." >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "Python 3 is required." >&2; exit 1; }

if [ -e "$install_dir" ] || [ -L "$install_dir" ]; then
    [ -d "$install_dir/.git" ] || { echo "Existing path is not a Git checkout: $install_dir" >&2; exit 1; }
    origin=$(git -C "$install_dir" remote get-url origin)
    [ "$origin" = "$repo_url" ] || [ "$origin" = "${repo_url%.git}" ] || {
        echo "Unexpected repository at $install_dir: $origin" >&2; exit 1;
    }
    [ -z "$(git -C "$install_dir" status --porcelain)" ] || {
        echo "Checkout has local changes: $install_dir" >&2; exit 1;
    }
    git -C "$install_dir" pull --ff-only
else
    git clone "$repo_url" "$install_dir"
fi

[ -f "$skill_dir/SKILL.md" ] || { echo "Skill file missing: $skill_dir" >&2; exit 1; }

installed=0
link_skill() {
    target="$1/engineering-governance"
    mkdir -p "$1"
    if [ -L "$target" ] && [ "$(readlink "$target")" = "$skill_dir" ]; then
        echo "Already installed: $target"
    elif [ -e "$target" ] || [ -L "$target" ]; then
        echo "Existing skill left unchanged: $target" >&2
        return 1
    else
        ln -s "$skill_dir" "$target"
        echo "Installed: $target"
    fi
}

failed=0
if command -v codex >/dev/null 2>&1; then
    installed=1
    link_skill "${HOME}/.agents/skills" || failed=1
fi
if command -v claude >/dev/null 2>&1; then
    installed=1
    link_skill "${HOME}/.claude/skills" || failed=1
fi
if command -v gemini >/dev/null 2>&1; then
    installed=1
    link_skill "${HOME}/.gemini/skills" || failed=1
fi
if [ "$installed" -eq 0 ]; then
    echo "No supported Agent CLI found on PATH. Install one and rerun this script." >&2
    exit 1
fi
[ "$failed" -eq 0 ] || exit 1
echo "Restart your Agent session, then ask it to use engineering-governance."
