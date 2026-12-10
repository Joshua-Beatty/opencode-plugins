# opencode-agentblobs

OpenCode 2 CLI plugin that reports each running opencode terminal to the
AgentBlobs HUD and tells it how to jump back to the terminal.

## Why a CLI plugin

OpenCode 2 runs one shared background service (`opencode serve --service`) and
a thin terminal client per terminal. A server plugin would see the service's
pid and environment, not the terminal's, so this is a CLI plugin: it runs inside
each terminal client, where `process.pid`, `TERM_PROGRAM`, `KITTY_WINDOW_ID`,
etc. belong to that terminal.

## Install

A TUI-only plugin, so it goes in `~/.config/opencode/cli.json`, not
`opencode.json`:

```json
"plugins": [
  "github:Joshua-Beatty/opencode-plugins#main::path:packages/agentblobs"
]
```

Running terminal clients pick up `cli.json` changes without a restart.

Options (object form: `{ "package": "<spec>", "options": { … } }`):

| option | default | meaning |
| --- | --- | --- |
| `label` | `"title"` | Label under the blob: the session title, or `"directory"` for the cwd basename |
| `debounceMs` | `75` | Collapse bursts of events into one write |
| `kittyBin` | auto | Absolute path to the `kitty` binary if auto-detection fails |

## What it writes

One record per open session tab, per the AgentBlobs app's session schema:

- `~/.agentblobs/sessions/opencode-<pid>-<sessionID>.json` for each tab
- `~/.agentblobs/sessions/opencode-<pid>.json` when no session is open

Extra fields: `host` (`vscode`, `kitty`, or the `TERM_PROGRAM` value) and
`active` (this client is currently showing the session). `<pid>` is the
terminal client's pid.

Each record only counts its own root session and that root's subagents; the
service broadcasts events for every session on the machine. Navigation and tab
changes are client-local and emit no server event, so they're polled every
500 ms (writes are deduplicated).

Open tabs are shared by every client on the same project, so one session can
be a tab in several terminals. It's reported by each client that is showing
it, otherwise by the lowest live pid that has it as a tab.

## Jumping to a tab

A tab's `focus` is:

```
/bin/sh -c '<write $1 to $2>; shift 2; exec "$@"' agentblobs-focus <sessionID> \
  ~/.agentblobs/select/opencode-<pid> <terminal focus argv…>
```

It drops the session ID into `~/.agentblobs/select/opencode-<pid>` and then
runs the terminal-level focus below. The plugin watches that directory and
calls `ui.tabs.focus(sessionID)` (or navigates to the session when tabs are
disabled). The session ID and paths are positional args, never interpolated
into the script.

State precedence: `waiting` (a form/question is pending) > `permission` >
`error` > `working` > `done`. On the home screen it is `starting`.

`working` includes background work after the root's turn has ended: running
subagent sessions (from `session.active()`, with unknown sessions' parents
looked up so they attribute to the right tab) and running shells whose
`metadata.sessionID` belongs to the tab (from `shell.list()`). Both are
re-read every 2 s and on execution/shell events; the detail line then shows
`Background: <command>` or `Subagent: <title>`.

## Focus detection

Decided once at startup from the environment:

1. `TERM_PROGRAM=vscode` → asks the vscode-terminal-deeplinks extension over
   its socket (`whoami` with our pid; the extension walks the process tree),
   producing `["open", "vscode://…/open?window=…&terminal=…"]`. Falls back to
   `["open", "-b", "com.microsoft.VSCode"]` if the extension isn't running.
2. `KITTY_WINDOW_ID` → `[<kitty>, "@", "--to", <socket>, "focus-window",
   "--match", "id:<window>"]`. Socket comes from `KITTY_LISTEN_ON`, else
   `/tmp/kitty-socket-$KITTY_PID`, else the only `/tmp/kitty-socket-*`.
   `focus-window` switches to the containing tab and raises kitty.
3. Known `TERM_PROGRAM` (iTerm, Terminal, Ghostty, WezTerm, Warp, Hyper) →
   `["open", "-a", <app>]`.

VS Code is checked before kitty because a VS Code launched from a kitty shell
inherits `KITTY_WINDOW_ID`.

Known limit: inside tmux, `KITTY_WINDOW_ID` is whatever window the tmux server
was started from, so the focus may land on the wrong kitty window.

## Cleanup

Records for closed tabs are deleted on the next tick. All of this client's
records are deleted when the plugin unloads or the client exits. On SIGKILL
the file lingers until the app notices the pid is gone (it checks every 2s).

## Dev

From the repository root:

```sh
npm install --legacy-peer-deps
npm run typecheck
npm run compile   # src/ -> dist/
```

`dist/` is committed; run `npm run compile` and commit it after changing `src/`.
