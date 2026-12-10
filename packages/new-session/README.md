# opencode-new-session

OpenCode 2 plugin that adds a `new_session` tool. The agent gives it a working
directory and a prompt; the plugin starts a new session there on the same model
as the calling session and opens it in a new kitty tab.

## Tool

| Input       | Required | Notes                                                        |
| ----------- | -------- | ------------------------------------------------------------ |
| `directory` | yes      | Absolute path (or `~/...`). Must exist.                      |
| `prompt`    | yes      | First message of the new session. Must be self-contained.    |
| `title`     | no       | Tab title. Defaults to the first 40 characters of the prompt. |
| `model`     | no       | `provider/model` or `provider/model#variant`. Defaults to the calling session's model. Unknown models are rejected with a list of valid ones. |
| `focus`     | no       | Switch to the new tab. Defaults to the `focus` option.       |

The new session is independent: nothing is reported back to the session that
launched it. The tool result includes the new session ID.

## How it launches

1. The session is created through the service API in `directory`, on the calling
   session's model (or the `model` option). A brand-new session started with a
   bare `opencode --prompt` carries no model, and the server's fallback can be
   one that is not available.
2. A tab is opened on that session with the prompt prefilled:

```
kitten @ --to <socket> launch --type=tab --tab-title=<title> --cwd=<directory> \
  --dont-take-focus --hold -- \
  $SHELL -ilc 'exec "$1" --session "$2" --prompt "$3"' $SHELL opencode <session id> <prompt>
```

3. Once the TUI has drawn, the plugin presses Enter in that window
   (`kitten @ send-key`) and checks through the API that a message landed,
   retrying up to three times.

The TUI has to be the one that submits. A prompt sent through the service API
does run, but the attached TUI is never told about it and stays blank until the
session is reopened. That path is kept only as a last resort, and the tool
result says so when it is used.

- **Login + interactive shell.** `kitten @ launch` execs its command directly
  with kitty's GUI environment. Running opencode through `$SHELL -ilc` loads
  `~/.zprofile` and `~/.zshrc` first, so PATH and mise are in place before
  opencode starts.
- **The prompt is its own argument** the whole way down, never part of a command
  string, so quotes, backticks, `$` and newlines arrive unchanged.
- **Socket discovery.** Plugins run in the OpenCode background service, whose
  `KITTY_LISTEN_ON` goes stale when kitty restarts. Sockets are looked up on
  each call: the `socket` option, then `$KITTY_LISTEN_ON`, then the newest
  `/tmp/kitty-socket-*`. Dead sockets are skipped.

## Requirements

`~/.config/kitty/kitty.conf`:

```conf
allow_remote_control socket-only
listen_on unix:/tmp/kitty-socket-{kitty_pid}
```

The shell must accept `-ilc` with positional parameters (zsh, bash). fish does not.

## Install

```sh
opencode plugin add 'github:Joshua-Beatty/opencode-plugins#main::path:packages/new-session'
```

To pass options, use the object form in `~/.config/opencode/opencode.json`:

```json
{
  "plugins": [
    { "package": "github:Joshua-Beatty/opencode-plugins#main::path:packages/new-session", "options": {} }
  ]
}
```

## Options

| Option         | Default              | Purpose                                                  |
| -------------- | -------------------- | -------------------------------------------------------- |
| `model`        | calling session's    | `provider/model` or `provider/model#variant`.            |
| `attachTimeoutMs` | `20000`           | How long to wait for the TUI to draw before the fallback. |
| `focus`        | `false`              | Whether new tabs take focus when the agent does not say. |
| `hold`         | `true`               | Keep the tab open after opencode exits.                  |
| `socket`       | discovered           | Explicit kitty address, e.g. `unix:/tmp/kitty-socket-1`. |
| `socketPrefix` | `/tmp/kitty-socket-` | Where to look for sockets when the env one is dead.      |
| `kittenBin`    | `kitten` on PATH     | Absolute path to `kitten`.                               |
| `shell`        | `$SHELL`, `/bin/zsh` | Shell used to start opencode.                            |
| `opencodeBin`  | `opencode`           | Command the shell runs.                                  |

## Dev

From the repository root:

```sh
npm install --legacy-peer-deps
npm run typecheck
npm run compile   # src/ -> dist/
```

`dist/` is committed; run `npm run compile` and commit it after changing `src/`.
