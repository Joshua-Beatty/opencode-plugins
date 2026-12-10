import { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { SessionHistory } from "./rpc.js"

const execFileAsync = promisify(execFile)

// ---------------------------------------------------------------------------
// session-history
//
// Three tools for agents:
//
//   session_search  finds past sessions from every directory by title,
//                   working directory and what was said in them.
//   session_read    returns a session's transcript, a page at a time.
//   session_open    shows one of them to the user, either in place of the
//                   session that called the tool or in a new kitty tab.
//
// Replacing the current session is a screen change, and plugins run in the
// background service, not in a terminal client. So the tool emits an RPC event
// and the TUI part (tui.ts) of the client showing the calling session
// navigates and acks. If nothing acks, no client is showing that session and
// the tool opens a kitty tab instead.
//
// Titles and directories come from the session API. Message text has no API
// search, and the API a plugin gets for reading messages stops at the last
// compaction, so both are read straight from OpenCode's SQLite database, read-only,
// through the `sqlite3` CLI. The CLI runs in its own process: a scan takes about
// a second, and the service's built-in SQLite would block every session for
// that long. The table layout is not a public contract, so a failure there
// makes search drop back to title and directory matching and say so.
//
// The kitty side follows opencode-new-session: sockets are discovered on each
// call because the service's KITTY_LISTEN_ON goes stale when kitty restarts,
// and opencode is started through a login + interactive shell so PATH and mise
// are set up before it runs.
// ---------------------------------------------------------------------------

interface Options {
  /** Results returned when the agent does not say. */
  limit: number
  /** Search message text when the agent does not say. */
  content: boolean
  /** OpenCode's SQLite database. */
  database: string
  /** `sqlite3` binary used to read it. */
  sqliteBin: string
  /** How long to wait for a terminal client to confirm it switched sessions. */
  ackTimeoutMs: number
  /** Whether a new tab takes focus when the agent does not say. */
  focus: boolean
  /** Keep the tab open after opencode exits so its output stays readable. */
  hold: boolean
  /** Explicit kitty socket, e.g. "unix:/tmp/kitty-socket-123". */
  socket: string | undefined
  /** Prefix used to discover sockets when the env one is dead. */
  socketPrefix: string
  /** Absolute path to `kitten`, if it is not on the service's PATH. */
  kittenBin: string | undefined
  /** Shell used to start opencode. Defaults to $SHELL, then /bin/zsh. */
  shell: string
  /** Command run inside that shell. Resolved by the shell's own PATH. */
  opencodeBin: string
}

const MAX_LIMIT = 200
/** Transcript text returned by one session_read call, and by one message in it. */
const READ_BUDGET = 24_000
const READ_MESSAGE_CAP = 4_000
/** Most messages one session_read call looks at. */
const READ_WINDOW = 400
const PAGE_SIZE = 1000

function resolveOptions(o: Readonly<Record<string, unknown>>): Options {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined)
  const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback)
  return {
    limit: Math.max(1, Math.min(MAX_LIMIT, Math.floor(num(o["limit"], 20)))),
    content: o["content"] !== false,
    database:
      str(o["database"]) ?? join(str(process.env["XDG_DATA_HOME"]) ?? join(homedir(), ".local", "share"), "opencode", "opencode.db"),
    sqliteBin: str(o["sqliteBin"]) ?? "sqlite3",
    ackTimeoutMs: num(o["ackTimeoutMs"], 3_000),
    focus: o["focus"] !== false,
    hold: o["hold"] !== false,
    socket: str(o["socket"]),
    socketPrefix: str(o["socketPrefix"]) ?? "/tmp/kitty-socket-",
    kittenBin: str(o["kittenBin"]),
    shell: str(o["shell"]) ?? str(process.env["SHELL"]) ?? "/bin/zsh",
    opencodeBin: str(o["opencodeBin"]) ?? "opencode",
  }
}

const abbreviateHome = (path: string) => {
  const home = homedir()
  if (path === home) return "~"
  return path.startsWith(home + "/") ? "~" + path.slice(home.length) : path
}

function ago(then: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - then) / 60_000)
  if (minutes < 1) return "now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

const errText = (err: unknown) => {
  const e = err as { stderr?: unknown; message?: unknown }
  const stderr = typeof e?.stderr === "string" ? e.stderr.trim() : ""
  return stderr || (typeof e?.message === "string" ? e.message : String(err))
}

const tabTitle = (title: string | undefined) => {
  const chars = Array.from(title?.trim() || "opencode")
  return chars.length > 40 ? chars.slice(0, 39).join("") + "…" : chars.join("")
}

// --- message text search ------------------------------------------------------

/** SQL string literal. SQLite strings have no escapes besides a doubled quote. */
const sqlString = (value: string) => `'${value.replace(/\0/g, "").replace(/'/g, "''")}'`

/** `like` operand matching `term` anywhere, with its own % and _ taken literally. */
const sqlContains = (term: string) => `${sqlString(`%${term.replace(/[\\%_]/g, "\\$&")}%`)} escape '\\'`

/**
 * Every piece of prose in the database as (session_id, time, role, text): what
 * the user typed and what the assistant wrote. Tool input, tool output and
 * reasoning are left out; they are most of the bytes and nearly all noise.
 * Assistant text is stored inside the message row for some sessions and in
 * session_part for others, so both are read.
 *
 * `raw` is a condition on the stored JSON column `data`. It runs before any JSON
 * is parsed, which is what keeps a scan of every message near one second.
 */
const proseSql = (raw: string) => `
  select session_id, time_created as time, 'user' as role, data->>'text' as text
    from session_message where type = 'user' and (${raw})
  union all
  select session_id, time_created, 'assistant', c.value->>'text'
    from session_message, json_each(data, '$.content') c
    where session_message.type = 'assistant' and (${raw}) and c.value->>'type' = 'text'
  union all
  select session_id, time_created, 'assistant', data->>'text'
    from session_part where type = 'text' and (${raw})`

/** The term as it appears inside stored JSON, where quotes and backslashes are escaped. */
const rawContains = (term: string) => `data like ${sqlContains(JSON.stringify(term).slice(1, -1))}`

async function sqlite<Row>(opts: Options, sql: string): Promise<Row[]> {
  const { stdout } = await execFileAsync(opts.sqliteBin, ["-readonly", "-json", opts.database, sql], {
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  })
  return stdout.trim() ? (JSON.parse(stdout) as Row[]) : []
}

/** For each session with prose containing a term: which of the terms it contains. */
async function contentHits(opts: Options, terms: string[]): Promise<Map<string, Set<number>>> {
  const flags = terms.map((t, i) => `max(text like ${sqlContains(t)}) as t${i}`).join(", ")
  const rows = await sqlite<Record<string, string | number>>(
    opts,
    `select session_id, ${flags} from (${proseSql(terms.map(rawContains).join(" or "))}) ` +
      `group by session_id having ${terms.map((_, i) => `t${i}`).join(" or ")}`,
  )
  const out = new Map<string, Set<number>>()
  for (const row of rows) {
    out.set(String(row["session_id"]), new Set(terms.flatMap((_, i) => (row[`t${i}`] ? [i] : []))))
  }
  return out
}

/** Child session -> parent, so a subagent's text counts for the session the user sees. */
async function parents(opts: Options): Promise<Map<string, string>> {
  const rows = await sqlite<{ id: string; parent_id: string }>(
    opts,
    "select id, parent_id from session_v2 where parent_id is not null",
  )
  return new Map(rows.map((r) => [r.id, r.parent_id]))
}

/** From each session, the passage containing the most terms, earliest first, cut around the longest term in it. */
async function snippets(opts: Options, sessionIDs: string[], terms: string[]): Promise<Map<string, string>> {
  if (sessionIDs.length === 0) return new Map()
  const inSessions = `session_id in (${sessionIDs.map(sqlString).join(", ")})`
  const found = terms.map((t) => `(text like ${sqlContains(t)})`).join(" + ")
  // A longer term is the more telling one to show. lower() and like both fold
  // ASCII only, so they agree on where the match is.
  const longest = [...terms].sort((a, b) => b.length - a.length)
  const at = `coalesce(${longest.map((t) => `nullif(instr(lower(text), ${sqlString(t)}), 0)`).join(", ")}, 1)`
  const rows = await sqlite<{ session_id: string; role: string; passage: string; start: number; length: number }>(
    opts,
    `select session_id, role, substr(text, max(1, ${at} - 90), 240) as passage, ${at} as start, length(text) as length from (` +
      `select *, row_number() over (partition by session_id order by ${found} desc, time) as n from (` +
      proseSql(`${inSessions} and (${terms.map(rawContains).join(" or ")})`) +
      `) where ${found} > 0) where n = 1`,
  )
  return new Map(
    rows.map((r) => [
      r.session_id,
      `${r.role}: ${r.start > 91 ? "…" : ""}${r.passage.replace(/\s+/g, " ").trim()}${r.start + 150 < r.length ? "…" : ""}`,
    ]),
  )
}

interface TranscriptRow {
  n: number
  total: number
  type: "user" | "assistant" | "compaction"
  time: number
  kind: "text" | "tool"
  text: string | null
  length: number | null
  name: string | null
  input: string | null
}

/**
 * One row per piece of a message, for messages `start` to `start + count - 1`
 * of a session, counting user, assistant and compaction messages from 1. Tool
 * calls come back as a name and the start of their input; tool output and
 * reasoning are not read at all.
 */
function transcript(opts: Options, sessionID: string, start: number, count: number): Promise<TranscriptRow[]> {
  const id = sqlString(sessionID)
  const text = "case p.type when 'user' then p.data->>'text' when 'compaction' then p.data->>'summary' else q.text end"
  return sqlite<TranscriptRow>(
    opts,
    `with msgs as (
       select id, type, time_created as time, data, row_number() over (order by seq) as n, count(*) over () as total
         from session_message where session_id = ${id} and type in ('user', 'assistant', 'compaction')
     ), page as (
       select * from msgs where n >= ${start} and n < ${start + count}
     ), parts as (
       select p.id as message_id, c.key as ord, c.value->>'type' as kind, c.value->>'text' as text,
              c.value->>'name' as name, c.value->>'$.state.input' as input
         from page p, json_each(p.data, '$.content') c
         where p.type = 'assistant' and c.value->>'type' in ('text', 'tool')
       union all
       select message_id, ordinal, type, data->>'text', data->>'name', data->>'$.state.input'
         from session_part
         where session_id = ${id} and type in ('text', 'tool') and message_id in (select id from page)
     )
     select p.n, p.total, p.type, p.time, coalesce(q.kind, 'text') as kind,
            substr(${text}, 1, ${READ_MESSAGE_CAP}) as text, length(${text}) as length,
            q.name, substr(q.input, 1, 300) as input
       from page p left join parts q on q.message_id = p.id and p.type = 'assistant'
       order by p.n, q.ord`,
  )
}

/** A `unix:` address is only worth trying if its socket file still exists. */
const socketAlive = (address: string) => !address.startsWith("unix:") || existsSync(address.slice(5))

/** Candidate kitty sockets, most trustworthy first, without duplicates. */
function socketCandidates(opts: Options): string[] {
  const out: string[] = []
  const add = (address: string | undefined) => {
    if (address && socketAlive(address) && !out.includes(address)) out.push(address)
  }

  add(opts.socket)
  add(process.env["KITTY_LISTEN_ON"])

  // `listen_on unix:/tmp/kitty-socket-{kitty_pid}` leaves one file per running
  // kitty. Newest first, so a freshly restarted kitty wins.
  const slash = opts.socketPrefix.lastIndexOf("/")
  const dir = opts.socketPrefix.slice(0, slash) || "/"
  const base = opts.socketPrefix.slice(slash + 1)
  try {
    const found = readdirSync(dir)
      .filter((name) => name.startsWith(base))
      .map((name) => join(dir, name))
      .map((path) => ({ path, mtime: statSync(path).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    for (const f of found) add(`unix:${f.path}`)
  } catch {
    // Unreadable directory: fall through with whatever we already have.
  }
  return out
}

function kittenCandidates(opts: Options): string[] {
  const out: string[] = []
  if (opts.kittenBin) out.push(opts.kittenBin)
  out.push("kitten")
  const installDir = process.env["KITTY_INSTALLATION_DIR"]
  if (installDir) out.push(join(installDir, "..", "..", "MacOS", "kitten"))
  out.push("/Applications/kitty.app/Contents/MacOS/kitten")
  return out
}

/** Runs `kitten @ --to <socket> <args>`, trying each binary and socket. */
async function kitten(opts: Options, args: string[]): Promise<{ stdout: string; socket: string }> {
  const sockets = socketCandidates(opts)
  if (sockets.length === 0) {
    throw new Error(
      "No kitty remote-control socket found. kitty.conf needs `allow_remote_control socket-only` " +
        "and `listen_on unix:/tmp/kitty-socket-{kitty_pid}`, and kitty must be running. " +
        "Set the plugin's `socket` option if it listens somewhere else.",
    )
  }

  const failures: string[] = []
  for (const bin of kittenCandidates(opts)) {
    for (const socket of sockets) {
      try {
        const { stdout } = await execFileAsync(bin, ["@", "--to", socket, ...args], {
          timeout: 15_000,
          maxBuffer: 1024 * 1024,
        })
        return { stdout, socket }
      } catch (err) {
        // ENOENT means this binary does not exist; no socket will change that.
        if ((err as NodeJS.ErrnoException).code === "ENOENT") break
        failures.push(`${socket}: ${errText(err)}`)
      }
    }
  }

  throw new Error(
    failures.length > 0
      ? `kitty refused the launch. ${failures.join(" | ")}`
      : "Could not find the `kitten` binary. Set the plugin's `kittenBin` option to its absolute path.",
  )
}

export default Plugin.define({
  id: "session-history",
  async setup(ctx) {
    const opts = resolveOptions(ctx.options)

    // requestID -> resolver, for `open` requests waiting on a terminal client.
    const waiting = new Map<string, () => void>()
    const rpc = await ctx.rpc.register(SessionHistory, {
      ack: async (input) => {
        waiting.get((input as { requestID: string }).requestID)?.()
        return {}
      },
    })

    /** Asks the client showing `from` to show `sessionID`. False when none answers in time. */
    const openInPlace = async (sessionID: string, from: string): Promise<boolean> => {
      const requestID = randomUUID()
      let timer: ReturnType<typeof setTimeout> | undefined
      const acked = new Promise<boolean>((resolve) => {
        waiting.set(requestID, () => resolve(true))
        timer = setTimeout(() => resolve(false), opts.ackTimeoutMs)
      })
      try {
        await rpc.events.emit("open", { requestID, sessionID, from })
        return await acked
      } finally {
        clearTimeout(timer)
        waiting.delete(requestID)
      }
    }

    const openInTab = async (sessionID: string, title: string | undefined, directory: string, focus: boolean) => {
      // A session carries its own location, so the cwd only matters to the shell.
      const cwd = existsSync(directory) ? directory : homedir()
      const args = ["launch", "--type=tab", `--tab-title=${tabTitle(title)}`, `--cwd=${cwd}`]
      if (!focus) args.push("--dont-take-focus")
      if (opts.hold) args.push("--hold")
      // `--` ends kitten's option parsing. Then: shell, -ilc, script, $0, $1, $2.
      args.push("--", opts.shell, "-ilc", 'exec "$1" --session "$2"', opts.shell, opts.opencodeBin, sessionID)
      const { stdout } = await kitten(opts, args)
      return stdout.trim()
    }

    /** The top-level session of a subagent, or the session itself. */
    const rootOf = async (sessionID: string): Promise<string> => {
      let id = sessionID
      for (let depth = 0; depth < 10; depth++) {
        const parent = (await ctx.session.get({ sessionID: id }).catch(() => undefined))?.parentID
        if (!parent) break
        id = parent
      }
      return id
    }

    const tools = await ctx.tool.transform((editor) => {
      editor.add({
        name: "session_search",
        description:
          "Search the user's past OpenCode sessions across every directory on this machine, newest " +
          "first. Every word of the query must appear, ignoring case, in the session's title, its " +
          "working directory, or the text of its messages (what the user typed and what the assistant " +
          "wrote, including subagents; not tool output). Sessions matching on title and directory " +
          "alone are listed first; the rest carry a snippet of the matching message. An empty query " +
          "lists the most recent sessions. Use it when the user refers to earlier work (\"the " +
          "session where we fixed X\", \"what was I doing in repo Y\") or wants to go back to a " +
          "session. Pass a result's id to session_read to see what was said in it, or to session_open to " +
          "show it to the user.",
        input: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description:
                "Words to look for, e.g. 'kitty plugin' or 'pricing migration'. Each is matched as a " +
                "substring, so use distinctive words or identifiers rather than a sentence. Omit to " +
                "list recent sessions.",
            },
            limit: {
              type: "integer",
              description: `Most results to return. Defaults to ${opts.limit}, at most ${MAX_LIMIT}.`,
            },
            content: {
              type: "boolean",
              description:
                `Also search message text. Defaults to ${opts.content}. Set false to match titles and ` +
                `directories only, which is faster and narrower.`,
            },
            archived: {
              type: "boolean",
              description: "Include archived sessions. Defaults to false.",
            },
          },
          additionalProperties: false,
        } as const,
        output: {
          type: "object",
          properties: {
            total: { type: "integer", description: "Sessions that matched, before the limit." },
            sessions: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  title: { type: "string" },
                  directory: { type: "string" },
                  updated: { type: "string", description: "ISO 8601 time of the last activity." },
                  current: { type: "boolean", description: "True for the session making this call." },
                  snippet: {
                    type: "string",
                    description: "Message text around a query word, when the match needed message text.",
                  },
                },
                required: ["id", "title", "directory", "updated", "current"],
              },
            },
          },
          required: ["total", "sessions"],
        } as const,
        async execute(input, context) {
          const raw = (input ?? {}) as { query?: unknown; limit?: unknown; archived?: unknown; content?: unknown }
          const terms = (typeof raw.query === "string" ? raw.query : "").toLowerCase().split(/\s+/).filter(Boolean)
          const limit =
            typeof raw.limit === "number" && raw.limit >= 1 ? Math.min(MAX_LIMIT, Math.floor(raw.limit)) : opts.limit
          const current = await rootOf(context.sessionID)

          // Message text is looked up while the session list loads. `hits` maps a
          // root session to the terms its messages contain and one session (itself
          // or a subagent) to quote from.
          const useContent = terms.length > 0 && (typeof raw.content === "boolean" ? raw.content : opts.content)
          let contentError: string | undefined
          const hits = new Map<string, { terms: Set<number>; source: string }>()
          const searching = !useContent
            ? Promise.resolve()
            : Promise.all([contentHits(opts, terms), parents(opts)]).then(
                ([bySession, parentOf]) => {
                  for (const [id, found] of bySession) {
                    let root = id
                    for (let depth = 0; depth < 10 && parentOf.has(root); depth++) root = parentOf.get(root)!
                    const hit = hits.get(root) ?? { terms: new Set<number>(), source: id }
                    for (const t of found) hit.terms.add(t)
                    if (id === root) hit.source = id
                    hits.set(root, hit)
                  }
                },
                (err) => {
                  contentError = errText(err).split("\n")[0]
                },
              )

          const all: { id: string; title: string; directory: string; updated: number; text: string }[] = []
          let cursor: string | undefined
          for (;;) {
            const page = await ctx.session.list(
              // A cursor carries the filters and order of its first page, but not the page size.
              cursor
                ? { cursor, limit: PAGE_SIZE }
                : { parentID: null, order: "desc", limit: PAGE_SIZE, ...(raw.archived === true ? {} : { archived: false }) },
            )
            for (const s of page.data) {
              const title = s.title?.trim() || "Untitled session"
              const directory = s.location.directory
              const text = `${title}\n${directory}\n${abbreviateHome(directory)}`.toLowerCase()
              all.push({ id: s.id, title, directory, updated: s.time.updated, text })
            }
            cursor = page.cursor.next ?? undefined
            if (!cursor || page.data.length === 0) break
          }
          await searching

          // Sessions named for the query come before ones that only mention it.
          const matches = all
            .flatMap((s) => {
              const missing = terms.flatMap((t, i) => (s.text.includes(t) ? [] : [i]))
              if (missing.length === 0) return [{ ...s, quote: undefined as string | undefined }]
              const hit = hits.get(s.id)
              return hit && missing.every((i) => hit.terms.has(i)) ? [{ ...s, quote: hit.source }] : []
            })
            .sort((a, b) => Number(a.quote !== undefined) - Number(b.quote !== undefined) || b.updated - a.updated)

          const now = Date.now()
          const shown = matches.slice(0, limit)
          const quotes = await snippets(opts, shown.flatMap((s) => (s.quote ? [s.quote] : [])), terms).catch(
            () => new Map<string, string>(),
          )
          const sessions = shown.map((s) => {
            const snippet = s.quote ? quotes.get(s.quote) : undefined
            return {
              id: s.id,
              title: s.title,
              directory: s.directory,
              updated: new Date(s.updated).toISOString(),
              current: s.id === current,
              ...(snippet ? { snippet } : {}),
            }
          })
          const lines = sessions.map(
            (s, i) =>
              `${s.id}  ${s.updated.slice(0, 10)} (${ago(shown[i]!.updated, now)})  ` +
              `${abbreviateHome(s.directory)}  ${s.title}${s.current ? "  [this session]" : ""}` +
              (s.snippet ? `\n    ${s.snippet}` : ""),
          )
          const header =
            (contentError
              ? `Message text could not be searched (${contentError}); these results match titles and directories only.\n`
              : "") +
            (matches.length === 0
              ? `No sessions match. Try fewer or different words${useContent && !contentError ? "" : "; only titles and directories were searched"}.`
              : matches.length > shown.length
                ? `Showing ${shown.length} of ${matches.length} matching sessions (id, last active, directory, title):`
                : `${matches.length} matching session${matches.length === 1 ? "" : "s"} (id, last active, directory, title):`)

          return { content: [header, ...lines].join("\n"), output: { total: matches.length, sessions } }
        },
      })

      editor.add({
        name: "session_read",
        description:
          "Read the transcript of one of the user's OpenCode sessions, by id from session_search, " +
          "without opening it or changing anything. Returns numbered messages in order: what the " +
          "user typed, what the assistant wrote, and each tool call as one line (tool name and the " +
          "start of its input; tool output and reasoning are left out). Use it to check which of " +
          "several candidate sessions is the one the user means, or to recover what was decided or " +
          "done in an earlier session. Long sessions come back a page at a time; the result says " +
          "which `start` continues. The first messages usually show what the session was for, so " +
          "when comparing candidates read just the start of each (a small `limit`).",
        input: {
          type: "object",
          properties: {
            sessionID: {
              type: "string",
              description: "Id of the session to read, e.g. 'ses_…', as returned by session_search.",
            },
            start: {
              type: "integer",
              description: "Message number to start at, counting from 1. Defaults to 1, the beginning.",
            },
            limit: {
              type: "integer",
              description:
                `Most messages to return. Defaults to as many as fit in about ${READ_BUDGET} characters, at most ${READ_WINDOW}.`,
            },
            tools: {
              type: "boolean",
              description: "Include the one-line tool calls. Defaults to true. Set false to read only the conversation.",
            },
          },
          required: ["sessionID"],
          additionalProperties: false,
        } as const,
        async execute(input) {
          const raw = (input ?? {}) as { sessionID?: unknown; start?: unknown; limit?: unknown; tools?: unknown }
          if (typeof raw.sessionID !== "string" || !raw.sessionID.trim()) {
            throw new Error("sessionID must be a non-empty string.")
          }
          const sessionID = raw.sessionID.trim()
          const start = typeof raw.start === "number" && raw.start >= 1 ? Math.floor(raw.start) : 1
          const count =
            typeof raw.limit === "number" && raw.limit >= 1 ? Math.min(READ_WINDOW, Math.floor(raw.limit)) : READ_WINDOW
          const showTools = raw.tools !== false

          const session = await ctx.session.get({ sessionID }).catch(() => undefined)
          if (!session) throw new Error(`No session with id ${sessionID}. Use session_search to find a valid id.`)

          let rows: TranscriptRow[]
          try {
            rows = await transcript(opts, sessionID, start, count)
          } catch (err) {
            throw new Error(`Could not read messages from OpenCode's database (${opts.database}): ${errText(err).split("\n")[0]}`)
          }

          const day = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ")
          const head =
            `"${session.title?.trim() || "Untitled session"}" (${sessionID}, ${abbreviateHome(session.location.directory)}), ` +
            `created ${day(session.time.created)}, last active ${day(session.time.updated)} UTC`
          if (rows.length === 0) {
            return { content: `${head}\n` + (start > 1 ? `No messages at or after ${start}.` : "This session has no messages.") }
          }

          // Group the rows back into messages, then take messages until the budget is spent.
          const messages = new Map<number, { row: TranscriptRow; lines: string[] }>()
          for (const row of rows) {
            const message = messages.get(row.n) ?? { row, lines: [] }
            messages.set(row.n, message)
            if (row.kind === "tool") {
              if (showTools) message.lines.push(`  → ${row.name ?? "tool"} ${(row.input ?? "").replace(/\s+/g, " ")}`.trimEnd())
            } else if (row.text?.trim()) {
              const cut = (row.length ?? 0) - row.text.length
              message.lines.push(row.text.trim() + (cut > 0 ? `\n[… ${cut} more characters in this message]` : ""))
            }
          }

          const total = rows[0]!.total
          const blocks: string[] = []
          let used = 0
          let last = start - 1
          for (const [n, { row, lines }] of messages) {
            const label = row.type === "compaction" ? "summary of earlier messages" : row.type
            const block = lines.length === 0 ? "" : `[${n}] ${label}${row.type === "assistant" ? "" : `, ${day(row.time)}`}\n${lines.join("\n")}`
            if (blocks.length > 0 && used + block.length > READ_BUDGET) break
            if (block) blocks.push(block)
            used += block.length
            last = n
          }

          const range =
            `Messages ${start} to ${last} of ${total}` +
            (last < total ? `. More follow: call again with start ${last + 1}.` : ", the end of the session.")
          return { content: [head, range, ...blocks].join("\n\n") }
        },
      })

      editor.add({
        name: "session_open",
        description:
          "Show one of the user's OpenCode sessions to them, by id from session_search. With target " +
          "'current' (the default) it replaces the session on their screen: this session keeps its " +
          "history and can be reopened, but the user stops seeing it the moment the call returns, so " +
          "say anything they need to read BEFORE calling, then end your turn. With target 'tab' it " +
          "opens the session in a new kitty tab and leaves this one on screen. Use 'tab' when the user " +
          "asks for a new tab or wants to keep working here. If several sessions could be the one " +
          "they mean, ask which before opening.",
        input: {
          type: "object",
          properties: {
            sessionID: {
              type: "string",
              description: "Id of the session to open, e.g. 'ses_…', as returned by session_search.",
            },
            target: {
              type: "string",
              enum: ["current", "tab"],
              description:
                "'current' replaces the session the user is looking at; 'tab' opens a new kitty tab. Defaults to 'current'.",
            },
            focus: {
              type: "boolean",
              description: `For target 'tab': switch the user to the new tab. Defaults to ${opts.focus}.`,
            },
          },
          required: ["sessionID"],
          additionalProperties: false,
        } as const,
        async execute(input, context) {
          const raw = (input ?? {}) as { sessionID?: unknown; target?: unknown; focus?: unknown }
          if (typeof raw.sessionID !== "string" || !raw.sessionID.trim()) {
            throw new Error("sessionID must be a non-empty string.")
          }
          if (raw.target !== undefined && raw.target !== "current" && raw.target !== "tab") {
            throw new Error(`target must be 'current' or 'tab', got: ${String(raw.target)}`)
          }
          const sessionID = raw.sessionID.trim()
          const focus = typeof raw.focus === "boolean" ? raw.focus : opts.focus

          const session = await ctx.session.get({ sessionID }).catch(() => undefined)
          if (!session) throw new Error(`No session with id ${sessionID}. Use session_search to find a valid id.`)
          const label = `"${session.title?.trim() || "Untitled session"}" (${sessionID}, ${abbreviateHome(session.location.directory)})`

          let fellBack = ""
          if (raw.target !== "tab") {
            const from = await rootOf(context.sessionID)
            if (from === (await rootOf(sessionID))) {
              return { content: `${label} is this session, which is already on screen. Nothing changed.` }
            }
            if (await openInPlace(sessionID, from)) {
              return {
                content:
                  `The user's screen now shows ${label} in place of this session. They no longer see ` +
                  `this conversation, so end your turn now without further tool calls.`,
              }
            }
            fellBack = "No terminal client is showing this session, so it could not be replaced. Instead: "
          }

          const windowId = await openInTab(sessionID, session.title, session.location.directory, focus)
          return {
            content:
              `${fellBack}Opened ${label} in a new kitty tab` +
              (windowId ? ` (kitty window id ${windowId})` : "") +
              (focus ? ", which now has focus." : " in the background.") +
              ` This session is still open in its own tab.`,
          }
        },
      })
    })

    return async () => {
      await tools.dispose()
      await rpc.dispose()
    }
  },
})
