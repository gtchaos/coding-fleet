#!/bin/sh
set -eu

repo_url=https://github.com/gtchaos/coding-fleet.git
install_dir="${HOME}/.coding-fleet"
skill_dir="$install_dir/skills/fleet"

command -v git >/dev/null 2>&1 || { echo "Git is required." >&2; exit 1; }
command -v node >/dev/null 2>&1 && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || {
    echo "Node.js 24 or newer is required." >&2
    exit 1
}
entry="$install_dir/bin/fleet.ts"
bin_dir="${FLEET_BIN_DIR:-}"
if [ -z "$bin_dir" ]; then
    bin_dir="$HOME/.local/bin"
    if [ "$(uname -s)" = Darwin ] && [ -d /usr/local/bin ] && [ -w /usr/local/bin ]; then
        bin_dir=/usr/local/bin
    fi
fi
if command -v fleet >/dev/null 2>&1; then
    echo "Existing fleet command left unchanged: $(command -v fleet)" >&2
    exit 1
fi
case "$bin_dir" in /*) ;; *) echo "FLEET_BIN_DIR must be absolute." >&2; exit 1 ;; esac
for target in "$bin_dir/fleet" "$install_dir"; do
    if [ -e "$target" ] || [ -L "$target" ]; then
        echo "Existing path left unchanged: $target" >&2
        exit 1
    fi
done
git clone --branch main "$repo_url" "$install_dir"

[ -f "$skill_dir/SKILL.md" ] || { echo "Skill file missing: $skill_dir" >&2; exit 1; }
[ -s "$skill_dir/references/roles.md" ] || { echo "Fleet role instructions missing" >&2; exit 1; }

[ -x "$entry" ] || { echo "Fleet CLI missing." >&2; exit 1; }
mkdir -p "$bin_dir"
ln -s "$entry" "$bin_dir/fleet"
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
    link_skill "${HOME}/.agents/skills" fleet || failed=1
fi
if command -v claude >/dev/null 2>&1; then
    installed=1
    link_skill "${HOME}/.claude/skills" fleet || failed=1
fi
if command -v gemini >/dev/null 2>&1; then
    installed=1
    link_skill "${HOME}/.gemini/skills" fleet || failed=1
fi
if command -v agy >/dev/null 2>&1; then
    installed=1
    link_skill "${HOME}/.gemini/config/skills" fleet || failed=1
fi
if command -v pi >/dev/null 2>&1; then
    installed=1
    link_skill "${HOME}/.pi/agent/skills" fleet || failed=1
fi
if command -v opencode >/dev/null 2>&1; then
    installed=1
    link_skill "${HOME}/.config/opencode/skills" fleet || failed=1
fi
if [ "$installed" -eq 0 ]; then
    echo "CLI installed. No agent CLI detected."
fi
[ "$failed" -eq 0 ] || { echo "Installation incomplete. Review the installed paths and conflicts above; existing paths were preserved." >&2; exit 1; }
echo "Restart your Agent session, then use the fleet skill or run fleet."
