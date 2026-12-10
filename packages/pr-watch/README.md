# opencode-pr-watch

An [OpenCode 2](https://opencode.ai) plugin that watches a GitHub pull request in the
background and wakes the session when something happens.

The point is to stop the agent from burning tokens polling CI in a loop. The agent
opens a PR, calls `pr_watch`, and **ends its turn**. The plugin polls GitHub with the
`gh` CLI and injects a short prompt back into the same session when:

- every check on the head commit has finished (pass or fail), or
- **anyone** leaves a comment, review, or inline comment while the comment window is
  open — humans and bots alike, no allowlist, or
- the PR is closed/merged.

Notifications are deliberately thin — they say *what happened* and *which `gh` command
to run*, not the logs themselves. The agent fetches details on its own, so a green CI
run costs one short message instead of a full log dump.

## Requirements

- OpenCode `>= 2.0` (the V1 version of this plugin is not compatible)
- [`gh`](https://cli.github.com) on `PATH` and authenticated (`gh auth login`).
  The plugin shells out to `gh`; it never handles a token itself.

## Installation

```sh
opencode plugin add 'github:Joshua-Beatty/opencode-plugins#main::path:packages/pr-watch'
```

To pass options, use the object form in `~/.config/opencode/opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:Joshua-Beatty/opencode-plugins#main::path:packages/pr-watch",
      "options": {
        "pollIntervalMs": 30000,
        "commentWindowMs": 900000
      }
    }
  ]
}
```

To run from a checkout instead, point `package` at the absolute path of
`packages/pr-watch`. A local path must be a directory, not a file.

Verify with `opencode api get /api/plugin` (look for `pr-watch` with status
`active`), or ask the agent to run `pr_watch_list` — it should reply
"Not watching any pull requests."

## Usage

The tools are meant to be called by the agent, not typed by you.

| Tool            | Purpose                                                    |
| --------------- | ---------------------------------------------------------- |
| `pr_watch`      | Subscribe this session to `{ owner, repo, prNumber }`       |
| `pr_unwatch`    | Stop watching a PR                                          |
| `pr_watch_list` | Show what is currently being watched                        |

A typical flow:

1. Agent pushes a branch and opens a PR.
2. Agent calls `pr_watch { owner: "acme", repo: "api", prNumber: 412 }`.
3. Agent ends its turn. You get your terminal back.
4. ~4 minutes later the session wakes on its own:
   `[pr-watch] CI finished on PR #412 (acme/api) at 3c2bc91: FAIL (11 pass, 2 fail, 7 skipping). Failing: lint, test. Investigate yourself: ...`
5. Agent pulls the failing logs, fixes, and pushes. The push resets CI tracking and
   reopens the comment window, so the next run is reported too.
6. A reviewer comments. The session wakes again:
   `[pr-watch] 1 new comment on PR #412 (acme/api) from alice. Read it with ...`

To make the agent reach for this reliably, add a line to your `AGENTS.md`:

```md
After opening or pushing to a pull request, call `pr_watch` with the owner, repo,
and PR number, then end your turn. Do not poll CI in a loop.
```

## Options

| Option                  | Default                                                  | Meaning                                                                |
| ----------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------- |
| `pollIntervalMs`        | `30000`                                                  | How often to poll. Minimum 5000.                                       |
| `commentWindowMs`       | `900000` (15 min)                                        | Width of the rolling comment window. Minimum 60000.                    |
| `maxWatchMs`            | `14400000` (4 h)                                         | Absolute cap on a single watch, so nothing runs forever.               |
| `includeInlineComments` | `true`                                                   | Also poll `pulls/{n}/comments` for inline review comments.             |
| `ignoreSelf`            | `false`                                                  | Skip comments and reviews from the account `gh` is authenticated as.   |
| `maxSubscriptions`      | `10`                                                     | Guard against runaway watches.                                         |

## The comment window

There is no bot allowlist. **Any** new comment, review, or inline comment wakes the
session, as long as the window is open.

The window is `commentWindowMs` wide and **rolling**:

- it opens when `pr_watch` is called,
- it restarts on every push to the PR branch,
- it restarts on every comment that wakes the session.

So an active review thread keeps the watch alive indefinitely, and 15 minutes of
silence closes it. The watch is dropped once CI has been reported for the current head
commit **and** the window has closed — or when `maxWatchMs` is hit, whichever is first.

Comments that already exist when `pr_watch` is called are recorded as seen, so only
genuinely new activity wakes the agent. The `pr_watch` result tells you how many were
ignored.

## When the session is woken

The session is taken over for **exactly three events**, and nothing else:

1. CI finished on the head commit and something failed
2. CI finished on the head commit and nothing failed
3. one or more new comments, reviews, or inline comments

Everything else ends the watch **silently**, with a line on the server log and no
prompt: a PR with no CI checks, a PR that gets merged or closed, the `maxWatchMs` cap,
and five consecutive polling failures. Starting a turn to announce that nothing
happened is worse than not starting one at all.

The tradeoff is deliberate: if the watch dies for one of those reasons, nothing will
resume the session. Since the agent has already ended its turn, that is the same as any
other finished turn — you are at the keyboard. Run `pr_watch_list` if you want to know
whether a watch is still alive.

**No author filtering by default.** Any comment from anyone wakes the session, including
comments from the account `gh` is authenticated as. That account is usually *you*, so
filtering it drops every comment you leave on your own PR. An agent that replies to its
own PR gets woken once about its own comment; `seenIds` dedup stops it there.

Set `ignoreSelf: true` to filter that account out. Your own comments, reviews, and
inline comments (and the agent's, since it posts as you) then never wake the session and
do not extend the comment window. The login comes from `gh api user`; if that lookup
fails, nothing is filtered until it succeeds.

## Behaviour notes

- **CI is reported once per head commit.** A new push clears the flag, so each push
  gets exactly one report.
- **Skipped checks are not failures.** The message includes the full bucket tally
  (`92 pass, 2 fail, 22 skipping`) so "all green" is never misleading.
- **Busy sessions are respected.** Wakes are sent with `delivery: "queue"`, so the
  session inbox holds them until the running turn ends instead of starting a second
  agent loop.
- **Watches are in-memory and do not survive a restart.** This is deliberate; see
  below. Re-run `pr_watch` after restarting the opencode service.
- **Five consecutive polling failures** end the watch, rather than looping forever on a
  deleted repo or an expired token. Logged, not prompted.
- The poll timer is `unref`'d and cleared when the plugin unloads.

## Why state is not persisted

A watch must have exactly **one** poller. Two pollers prompting the same session start
two concurrent agent loops that both append to the same message history; the history
then ends on an assistant message and the provider rejects the next request with
`This model does not support assistant message prefill`. The session is stuck.

Nothing durable identifies a single owner. The OpenCode 2 service loads one plugin
instance per location (directory), and plugin storage is shared by all of them, so any
persisted subscription would be adopted by every instance.

In-memory state makes the owner exact by construction: a watch lives only in the plugin
instance whose `pr_watch` call created it. The cost is losing watches on restart, which
is minor — the agent's turn has already ended and you can call `pr_watch` again.

If you want persistence, it needs a heartbeat lease with atomic compare-and-swap so a
process only adopts a subscription whose owner has demonstrably died. **Do not add a
plain state file back.**

## Cost

Up to three `gh` calls per PR per tick: `pr view` always, `pr checks` only while CI is
still unreported for the head commit, and `pulls/N/comments` only while the comment
window is open. At the default 30s interval that is at most ~360 REST calls/hour
against a 5000/hour limit. Raise `pollIntervalMs` or set `includeInlineComments: false`
if you watch several PRs at once.

## Dev

From the repository root:

```sh
npm install --legacy-peer-deps
npm run typecheck
npm run compile   # src/ -> dist/
```

`dist/` is committed; run `npm run compile` and commit it after changing `src/`.
