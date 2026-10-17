# opencode-agent-activity

OpenCode CLI plugin that adds a live **Agents** panel to the session sidebar, showing every subagent
(child session) spawned from the current session.

```
▾ Agents  2 running · 1 done · 1 failed
⠹ explore    Find auth patterns…     12s
  ↳ grep jwt.verify
⠹ librarian  JWT security docs…       8s
✓ oracle     Architecture review   1m04s
✗ explore    Find error handlers      3s
```

- **Status**: running (spinner), waiting on permission (◆), succeeded (✓), failed (✗), interrupted (■)
- **Current step**: in-flight tool call or latest text for running agents
- **Click a row** to expand: live partial output, final output, or the error, plus an `open session →` link
- **Click the header** to collapse the panel
- `/agents` (or palette: *Show agent activity*) lists all subagents and jumps to the selected one

## Install

```powershell
npm run install-plugin
```

This copies `src/` to `~/.config/opencode/cli-plugins/agent-activity` and adds it to `cli.json`. Re-run after
editing the sources, then restart the TUI.

## Options

Use the object form in `cli.json`:

```json
{
  "plugins": [
    {
      "package": "C:/Users/you/.config/opencode/cli-plugins/agent-activity",
      "options": { "icons": "emoji", "maxItems": 8, "outputLines": 8, "showSteps": true, "hideWhenEmpty": true }
    }
  ]
}
```

| Option          | Default   | Description                                         |
| --------------- | --------- | --------------------------------------------------- |
| `icons`         | `"glyph"` | `"emoji"` uses 🟡 ✅ ❌ like the original mockup    |
| `maxItems`      | `8`       | Most recent agents shown; older ones via `/agents`  |
| `outputLines`   | `8`       | Output lines shown when a row is expanded           |
| `showSteps`     | `true`    | Show the current step under running rows            |
| `hideWhenEmpty` | `true`    | Hide the panel when the session has no subagents    |

## Develop

```powershell
npm install
npm run typecheck
```
