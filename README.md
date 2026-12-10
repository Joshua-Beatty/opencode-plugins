# opencode-plugins

Plugins for [OpenCode](https://opencode.ai) 2. Each one is its own package under `packages/` and is installed on its
own, straight from this repository.

| Plugin | What it does | Configured in |
| --- | --- | --- |
| [agent-activity](packages/agent-activity) | Live **Agents** panel in the session sidebar: subagent status, current step and output. | `opencode.json` |
| [pr-watch](packages/pr-watch) | `pr_watch` tools that watch a GitHub PR through `gh` and wake the session when CI finishes, someone comments, or the PR closes. | `opencode.json` |
| [new-session](packages/new-session) | `new_session` tool: start a session in another directory with a prompt and open it in a new kitty tab. | `opencode.json` |
| [session-history](packages/session-history) | `session_search`, `session_read` and `session_open`: find, read and open past sessions from any directory. | `opencode.json` |
| [all-sessions](packages/all-sessions) | `/all-sessions`: a session picker across every directory. | `cli.json` |
| [agentblobs](packages/agentblobs) | Reports each terminal's session state to the AgentBlobs HUD. | `cli.json` |

## Install

A plugin is addressed as this repository plus the path of its folder:

```
github:Joshua-Beatty/opencode-plugins#main::path:packages/<name>
```

Plugins with a server part are added with the CLI, which writes them to `~/.config/opencode/opencode.json`:

```sh
opencode plugin add 'github:Joshua-Beatty/opencode-plugins#main::path:packages/pr-watch'
```

The TUI-only plugins (`all-sessions`, `agentblobs`) go in the `plugins` array of `~/.config/opencode/cli.json`:

```json
{
  "plugins": ["github:Joshua-Beatty/opencode-plugins#main::path:packages/all-sessions"]
}
```

`#main` follows the branch: OpenCode checks for a newer commit on startup and every 24 hours, and
`opencode plugin update` checks right away. Replace `main` with a tag or a full commit hash to pin.

Each plugin's README lists its options and requirements.

## Develop

```sh
npm install --legacy-peer-deps
npm run typecheck             # every package, or: npm run typecheck -- pr-watch
npm run compile               # src/ -> dist/ for every package, or: npm run compile -- pr-watch
```

Sources are in `packages/<name>/src`. `dist/` is committed because OpenTUI only compiles Solid JSX for files outside
`node_modules`, so installed packages must ship pre-compiled JavaScript.

### Changing a plugin

1. Edit the files in `packages/<name>/src`.
2. Run `npm run typecheck -- <name>` and `npm run compile -- <name>`.
3. Commit the `src/` and `dist/` changes together and push to `main`.
4. Run `opencode plugin update` to install the new commit now. Without it, OpenCode picks the commit up on its next
   startup or within 24 hours.

### Trying a change before pushing

1. In `~/.config/opencode/opencode.json` (or `cli.json` for `all-sessions` and `agentblobs`), replace the plugin's
   GitHub address with the absolute path of `packages/<name>`. Keep any `options` as they are.
2. Run `npm run compile -- <name>` after each edit. OpenCode loads `dist/`, not `src/`, and reloads the plugin when
   the files change.
3. When you are done, put the GitHub address back, then follow the steps above to publish the change.

The root `package.json` deliberately has no `workspaces` field and no `prepare` or `build` script: either one makes a
Git install run a full dependency install of this repository first.

## License

MIT
