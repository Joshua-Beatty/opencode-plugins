# opencode-all-sessions

OpenCode 2 CLI plugin that adds `/all-sessions`: a session picker that lists
root sessions from every directory, not only the one this terminal was started
in. It is a table under day headings: working directory first, then the
session title, then how long ago it was updated.

Selecting a session opens it. A session carries its own location, so the
client moves to that session's working directory along with it.

Search matches the directory and the title; every word typed must appear in
one or the other. Up/down (or ctrl+p/ctrl+n), page up/down, home and end move
the selection, enter or a click opens, esc closes. The current session is
marked with a dot.

The command is also in the palette as "Switch session (all directories)", with
the ID `all-sessions.open` for a keybind in `cli.json`.

The table is a custom dialog in `src/tui.tsx`. The built-in select dialog cuts
option titles at about 60 characters, which leaves no room for a directory
column beside the title.

## Install

A TUI-only plugin, so it goes in `~/.config/opencode/cli.json`, not
`opencode.json`:

```json
"plugins": [
  "github:Joshua-Beatty/opencode-plugins#main::path:packages/all-sessions"
]
```

Running terminal clients pick up `cli.json` changes without a restart.

Options (object form: `{ "package": "<spec>", "options": { … } }`):

| option | default | meaning |
| --- | --- | --- |
| `limit` | all | Most sessions to load, newest first |
| `archived` | `false` | Include archived sessions |

## Dev

From the repository root:

```sh
npm install --legacy-peer-deps
npm run typecheck
npm run compile   # src/ -> dist/
```

`dist/` is committed; run `npm run compile` and commit it after changing `src/`.
