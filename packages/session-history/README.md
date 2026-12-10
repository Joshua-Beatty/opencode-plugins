# opencode-session-history

OpenCode 2 plugin that gives agents three tools: `session_search` finds past
sessions from every directory, `session_read` returns a session's transcript,
and `session_open` shows a session to the user, either in place of the one on
screen or in a new kitty tab.

## Tools

### `session_search`

| Input      | Required | Notes                                                        |
| ---------- | -------- | ------------------------------------------------------------ |
| `query`    | no       | Words to find. Omit to list recent sessions.                 |
| `limit`    | no       | Most results. Defaults to the `limit` option, at most 200.   |
| `content`  | no       | Also search message text. Defaults to the `content` option.  |
| `archived` | no       | Include archived sessions. Defaults to `false`.              |

Root sessions only. Every word must appear, case ignored, in the title, the
working directory, or the text of the session's messages. Sessions that match
on title and directory alone, as in `/all-sessions`, come first; the rest
follow with a snippet of the matching message. Both groups are newest first.
Each result has the session id, title, directory and last-active time, and the
calling session is marked.

Message text means what the user typed and what the assistant wrote, in the
session and its subagents. Tool input, tool output and reasoning are not
searched.

### How message text is searched

The session API only searches titles, so message text is read from OpenCode's
SQLite database (`~/.local/share/opencode/opencode.db`), opened read-only
through the `sqlite3` CLI. One search is one pass over every message and takes
one to three seconds. The CLI is used rather than the service's built-in
SQLite because that would block every session for the length of the scan.

The database layout is internal to OpenCode and can change in any release. If
the query fails, `session_search` falls back to titles and directories and says
so in its result. `session_read` has no fallback and fails with the database
error.

### `session_read`

| Input       | Required | Notes                                                       |
| ----------- | -------- | ----------------------------------------------------------- |
| `sessionID` | yes      | Id from `session_search`.                                   |
| `start`     | no       | Message number to start at, from 1. Defaults to 1.          |
| `limit`     | no       | Most messages. Defaults to as many as fit in about 24,000 characters, at most 400. |
| `tools`     | no       | Include tool calls. Defaults to `true`.                     |

Returns numbered messages in order: what the user typed, what the assistant
wrote, and each tool call as one line with the tool name and the start of its
input. Tool output and reasoning are left out, and one message is cut at 4,000
characters. A compaction shows as a summary of the messages before it. When
more messages follow, the result names the `start` that continues.

It reads the whole session, including messages from before a compaction, from
the same database as the message search above. Nothing is opened or changed.

### `session_open`

| Input       | Required | Notes                                                       |
| ----------- | -------- | ----------------------------------------------------------- |
| `sessionID` | yes      | Id from `session_search`.                                   |
| `target`    | no       | `current` (default) replaces the session on screen; `tab` opens a new kitty tab. |
| `focus`     | no       | For `tab`: switch to the new tab. Defaults to the `focus` option. |

With `current`, the calling session is not closed or changed. It keeps running
in the background and can be reopened from the session picker.

## How it opens a session

Plugins run in the OpenCode background service, which has no screen. The
package therefore has two parts, both loaded from the one `opencode.json` entry:

- `index.ts`, the server part, registers the tools.
- `tui.ts`, the terminal part, runs in every terminal client.

For `current`, the tool emits the RPC event `rpc.session-history.open` (defined
in `rpc.ts`) with the target session and the root of the calling session. Every
client receives it. The one whose screen shows the calling session, or one of
its subagents, navigates to the target and calls the `ack` method. If no client
acks within `ackTimeoutMs`, nothing is showing the calling session, and the
tool opens a kitty tab instead and says so in its result.

For `tab`:

```
kitten @ --to <socket> launch --type=tab --tab-title=<title> --cwd=<directory> --hold -- \
  $SHELL -ilc 'exec "$1" --session "$2"' $SHELL opencode <session id>
```

The kitty handling matches `opencode-new-session`: sockets are discovered on
each call (the `socket` option, then `$KITTY_LISTEN_ON`, then the newest
`/tmp/kitty-socket-*`), and opencode starts through a login + interactive shell
so PATH and mise are in place.

## Requirements

`target: "tab"` needs kitty remote control in `~/.config/kitty/kitty.conf`:

```conf
allow_remote_control socket-only
listen_on unix:/tmp/kitty-socket-{kitty_pid}
```

## Install

```sh
opencode plugin add 'github:Joshua-Beatty/opencode-plugins#main::path:packages/session-history'
```

## Options

Object form in `~/.config/opencode/opencode.json`: `{ "package": "<spec>", "options": { … } }`.

| Option         | Default              | Purpose                                                  |
| -------------- | -------------------- | -------------------------------------------------------- |
| `limit`        | `20`                 | Search results when the agent does not say.              |
| `content`      | `true`               | Search message text when the agent does not say.         |
| `database`     | OpenCode's data dir  | Path to `opencode.db`.                                   |
| `sqliteBin`    | `sqlite3` on PATH    | `sqlite3` binary, 3.38 or newer.                         |
| `ackTimeoutMs` | `3000`               | How long to wait for a client to confirm it switched.    |
| `focus`        | `true`               | Whether a new tab takes focus when the agent does not say. |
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
