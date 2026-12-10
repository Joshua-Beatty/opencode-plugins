#!/usr/bin/env bash
# Installs the plugin as a CLI-only plugin: copies the sources into a clean directory
# (no node_modules, so the host's solid-js/OpenTUI are used) and registers it in cli.json.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
target="$config_dir/cli-plugins/agent-activity"
cli_json="$config_dir/cli.json"

mkdir -p "$target"
rm -f "$target"/*.ts "$target"/*.tsx
cp "$root/dist/tui.js" "$root/dist/activity.js" "$target/"
cat > "$target/package.json" <<'EOF'
{
  "name": "opencode-agent-activity",
  "version": "0.1.0",
  "type": "module",
  "exports": {
    "./tui": "./tui.js"
  }
}
EOF

runtime="$(command -v node || command -v bun || true)"
if [ -z "$runtime" ]; then
  echo "Installed to $target"
  echo "Node or Bun not found; add \"$target\" to the \"plugins\" array in $cli_json manually."
  exit 0
fi

"$runtime" -e '
const fs = require("fs")
const [file, entry] = process.argv.slice(1)
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {}
config.$schema ??= "https://opencode.ai/v2/cli.json"
config.plugins ??= []
const present = config.plugins.some((p) => (typeof p === "string" ? p : p.package) === entry)
if (!present) config.plugins.push(entry)
fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n")
' "$cli_json" "$target"

echo "Installed to $target"
echo "Registered in $cli_json"
