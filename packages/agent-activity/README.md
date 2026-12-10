# Agent Activity for OpenCode

An [OpenCode](https://opencode.ai) plugin that adds a live **Agents** panel to the session sidebar, so you can watch
background subagents (explore, librarian, oracle, …) without polling `background_output()`.

```
▾ Agents  2 running · 1 done · 1 failed
⠹ explore    Find auth patterns…     12s
  ↳ grep jwt.verify
⠹ librarian  JWT security docs…       8s
✓ oracle     Architecture review   1m04s
✗ explore    Find error handlers      3s
```

- **Status at a glance**: running (spinner), waiting on permission (◆), succeeded (✓), failed (✗), interrupted (■)
- **Live progress**: the current step of each running agent (in-flight tool call or latest line of text) plus elapsed time
- **Click a row** to expand it: partial output while running, final output when done, or the error if it failed,
  plus an `open session →` link
- **Click the header** to collapse the panel
- **`/agents`** (or *Show agent activity* in the command palette) lists every subagent and jumps to the one you pick

Requires OpenCode v2.

## Install

### From GitHub (recommended)

```sh
opencode plugin add 'github:Joshua-Beatty/opencode-plugins#main::path:packages/agent-activity'
```

Restart the TUI. `#main` follows the branch; replace it with a tag or a full commit hash to pin.

Update or remove it later with:

```sh
opencode plugin update 'github:Joshua-Beatty/opencode-plugins#main::path:packages/agent-activity'
opencode plugin remove 'github:Joshua-Beatty/opencode-plugins#main::path:packages/agent-activity'
```

### Terminal-only (works against remote servers)

`opencode plugin add` registers the plugin with the OpenCode server. If you connect the TUI to a remote server, or you
just want a local copy, install it as a CLI-only plugin instead:

```sh
git clone https://github.com/Joshua-Beatty/opencode-plugins.git
cd opencode-plugins/packages/agent-activity

# macOS / Linux
./scripts/install.sh

# Windows (PowerShell)
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

This copies the compiled plugin to `~/.config/opencode/cli-plugins/agent-activity` and adds it to the `plugins` list in
`~/.config/opencode/cli.json`. Restart the TUI afterwards.

Use only one install method at a time, or the panel will appear twice.

## Options

Pass options with the object form of the plugin entry. For a GitHub install, edit `~/.config/opencode/opencode.json`:

```json
{
  "plugins": [
    {
      "package": "github:Joshua-Beatty/opencode-plugins#main::path:packages/agent-activity",
      "options": { "icons": "emoji", "maxItems": 8 }
    }
  ]
}
```

For a terminal-only install, use the same shape in `cli.json` with the local path as `package`.

| Option          | Default   | Description                                         |
| --------------- | --------- | --------------------------------------------------- |
| `icons`         | `"glyph"` | `"emoji"` shows 🟡 ✅ ❌ instead of glyphs          |
| `maxItems`      | `8`       | Most recent agents shown; older ones via `/agents`  |
| `outputLines`   | `8`       | Output lines shown when a row is expanded           |
| `showSteps`     | `true`    | Show the current step under running rows            |
| `hideWhenEmpty` | `true`    | Hide the panel when the session has no subagents    |

## Develop

From the repository root:

```sh
npm install --legacy-peer-deps
npm run typecheck
npm run compile   # src/ -> dist/
```

`dist/` is committed because OpenTUI only compiles Solid JSX for files outside `node_modules`, so installed packages
must ship pre-compiled JavaScript. Run `npm run compile` and commit `dist/` after changing anything in `src/`.

## License

MIT
