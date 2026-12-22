#!/bin/sh
set -eu

repo_url=https://github.com/gtchaos/engineering-governance-skill.git
install_dir="${HOME}/.engineering-governance"
skill_dir="$install_dir/skills/engineering-governance"

command -v git >/dev/null 2>&1 || { echo "Git is required." >&2; exit 1; }
command -v node >/dev/null 2>&1 && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || {
    echo "Node.js 20 or newer is required." >&2
    exit 1
}
bin_dir="${FLEET_BIN_DIR:-$HOME/.local/bin}"
entry="$skill_dir/scripts/fleet.mjs"
case "$bin_dir" in /*) ;; *) echo "FLEET_BIN_DIR must be absolute." >&2; exit 1 ;; esac
if [ -e "$bin_dir/fleet" ] || [ -L "$bin_dir/fleet" ]; then
    [ -L "$bin_dir/fleet" ] && [ "$(readlink "$bin_dir/fleet")" = "$entry" ] || {
        echo "Existing $bin_dir/fleet left unchanged. Choose another FLEET_BIN_DIR." >&2
        exit 1
    }
fi

if [ -e "$install_dir" ] || [ -L "$install_dir" ]; then
    [ -d "$install_dir/.git" ] || { echo "Existing path is not a Git checkout: $install_dir" >&2; exit 1; }
    origin=$(git -C "$install_dir" config --get remote.origin.url)
    [ "$origin" = "$repo_url" ] || [ "$origin" = "${repo_url%.git}" ] || {
        echo "Unexpected repository at $install_dir: $origin" >&2; exit 1;
    }
    [ -z "$(git -C "$install_dir" status --porcelain)" ] || {
        echo "Checkout has local changes: $install_dir" >&2; exit 1;
    }
    branch=$(git -C "$install_dir" symbolic-ref --quiet --short HEAD) || {
        echo "Checkout is detached: $install_dir" >&2; exit 1;
    }
    [ "$branch" = main ] || { echo "Checkout must be on main, found: $branch" >&2; exit 1; }
    git -C "$install_dir" fetch origin refs/heads/main
    git -C "$install_dir" merge --ff-only FETCH_HEAD
else
    git clone --branch main "$repo_url" "$install_dir"
fi

[ -f "$skill_dir/SKILL.md" ] && [ -f "$install_dir/skills/fleet/SKILL.md" ] || { echo "Skill file missing: $skill_dir" >&2; exit 1; }

[ -x "$entry" ] || { echo "Fleet CLI missing." >&2; exit 1; }
mkdir -p "$bin_dir"
if [ ! -L "$bin_dir/fleet" ]; then ln -s "$entry" "$bin_dir/fleet"; fi
echo "Installed $bin_dir/fleet"
if [ "$(command -v fleet || true)" != "$bin_dir/fleet" ]; then
    echo "To use fleet by name, put $bin_dir first on PATH."
fi
installed=0
link_skill() {
    target="$1/$2"
    source="$install_dir/skills/$2"
    mkdir -p "$1"
    if [ -L "$target" ] && [ "$(readlink "$target")" = "$source" ]; then
        echo "Already installed: $target"
    elif [ -e "$target" ] || [ -L "$target" ]; then
        echo "Existing skill left unchanged: $target" >&2
        return 1
    else
        ln -s "$source" "$target"
        echo "Installed: $target"
    fi
}

failed=0
if command -v codex >/dev/null 2>&1; then
    installed=1
    link_skill "${HOME}/.agents/skills" engineering-governance || failed=1
    link_skill "${HOME}/.agents/skills" fleet || failed=1
fi
if command -v claude >/dev/null 2>&1; then
    installed=1
    link_skill "${HOME}/.claude/skills" engineering-governance || failed=1
    link_skill "${HOME}/.claude/skills" fleet || failed=1
fi
if command -v gemini >/dev/null 2>&1; then
    installed=1
    link_skill "${HOME}/.gemini/skills" engineering-governance || failed=1
    link_skill "${HOME}/.gemini/skills" fleet || failed=1
fi
if command -v agy >/dev/null 2>&1; then
    installed=1
    link_skill "${HOME}/.gemini/config/skills" engineering-governance || failed=1
    link_skill "${HOME}/.gemini/config/skills" fleet || failed=1
fi
if command -v pi >/dev/null 2>&1; then
    installed=1
    link_skill "${HOME}/.pi/agent/skills" engineering-governance || failed=1
    link_skill "${HOME}/.pi/agent/skills" fleet || failed=1
fi
if command -v opencode >/dev/null 2>&1; then
    installed=1
    link_skill "${HOME}/.config/opencode/skills" engineering-governance || failed=1
    link_skill "${HOME}/.config/opencode/skills" fleet || failed=1
fi
if [ "$installed" -eq 0 ]; then
    echo "CLI installed. Rerun after installing your agent to enable host integration."
fi
[ "$failed" -eq 0 ] || { echo "Installation incomplete. Review the installed paths and conflicts above; existing paths were preserved." >&2; exit 1; }
echo "Restart your Agent session, then ask it to use engineering-governance."
