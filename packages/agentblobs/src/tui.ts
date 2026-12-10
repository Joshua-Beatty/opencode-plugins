import { Plugin } from "@opencode/plugin/tui"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs"
import { createConnection } from "node:net"
import { homedir } from "node:os"
import { basename, join } from "node:path"

// ---------------------------------------------------------------------------
// agentblobs (OpenCode 2 CLI plugin)
//
// OpenCode 2 runs one shared background service and a thin terminal client per
// terminal. This is a CLI plugin so it runs inside each terminal client, where
// process.pid and the terminal env (TERM_PROGRAM, KITTY_WINDOW_ID, …) belong to
// that terminal rather than the shared service.
//
// Reports each open session tab in this terminal client to the AgentBlobs HUD:
//
//     ~/.agentblobs/sessions/opencode-<pid>-<sessionID>.json   one per tab
//     ~/.agentblobs/sessions/opencode-<pid>.json               no session open
//
// Each record carries the session name, a state, and a `focus` argv the app
// runs to jump back. For a tab, focus is `/bin/sh -c …` that first writes the
// session ID to ~/.agentblobs/select/opencode-<pid> (this client watches it and
// switches to that tab), then execs the terminal-level focus:
//
//   VS Code   ["open", "vscode://josh.vscode-terminal-deeplinks/open?window=…&terminal=…"]
//             (via the vscode-terminal-deeplinks extension in this repo)
//   kitty     ["/path/to/kitty", "@", "--to", "unix:/tmp/kitty-socket-<pid>",
//              "focus-window", "--match", "id:<KITTY_WINDOW_ID>"]
//   other     ["open", "-a", "<terminal app>"] when TERM_PROGRAM is recognised
//
// The service broadcasts events for every session on the machine, so each
// record only counts its own root session and that root's subagents.
// State precedence: waiting > permission > error > working > done.
// ---------------------------------------------------------------------------

type State = "starting" | "working" | "waiting" | "permission" | "done" | "error"

interface Options {
  /** Label shown under the blob: the session title or the directory name. */
  label: "title" | "directory"
  debounceMs: number
  kittyBin: string | undefined
}

const SESSIONS_DIR = join(homedir(), ".agentblobs", "sessions")
const SELECT_DIR = join(homedir(), ".agentblobs", "select")
const ROUTE_POLL_MS = 500
/** Background work (subagents, shells) is re-read from the service every 2s. */
const ACTIVITY_EVERY_TICKS = 4

const PLACEHOLDER_TITLE = /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

function isNamed(title: string | undefined): title is string {
  const t = title?.trim()
  return !!t && !PLACEHOLDER_TITLE.test(t)
}

function resolveOptions(o: Readonly<Record<string, unknown>>): Options {
  const debounce = o["debounceMs"]
  return {
    label: o["label"] === "directory" ? "directory" : "title",
    debounceMs: typeof debounce === "number" && Number.isFinite(debounce) && debounce >= 0 ? Math.floor(debounce) : 75,
    kittyBin: typeof o["kittyBin"] === "string" ? o["kittyBin"] : undefined,
  }
}

function firstSentence(text: string): string {
  const line = text.split("\n").find((l) => l.trim())?.slice(0, 160) ?? ""
  const trimmed = line.replace(/[*`_~#]/g, "").replace(/\s+/g, " ").trim()
  if (!trimmed) return ""
  const match = trimmed.match(/^(.*?[.?!])(\s|$)/)
  return (match?.[1] ?? trimmed).trim()
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

// --- host detection ----------------------------------------------------------

function kittyBinary(preferred: string | undefined): string | undefined {
  const candidates = [
    preferred,
    process.env["KITTY_INSTALLATION_DIR"] && join(process.env["KITTY_INSTALLATION_DIR"], "..", "..", "MacOS", "kitty"),
    "/opt/homebrew/bin/kitty",
    "/usr/local/bin/kitty",
    "/Applications/kitty.app/Contents/MacOS/kitty",
  ]
  return candidates.find((c): c is string => !!c && existsSync(c))
}

/** The address `kitty @ --to` needs. The app runs focus without kitty's env, so it must be explicit. */
function kittySocket(): string | undefined {
  const listen = process.env["KITTY_LISTEN_ON"]
  if (listen) return listen
  const pid = process.env["KITTY_PID"]
  if (pid && existsSync(`/tmp/kitty-socket-${pid}`)) return `unix:/tmp/kitty-socket-${pid}`
  try {
    const socks = readdirSync("/tmp").filter((f) => f.startsWith("kitty-socket-"))
    if (socks.length === 1) return `unix:/tmp/${socks[0]}`
  } catch {
    /* ignore */
  }
  return undefined
}

/** Ask the vscode-terminal-deeplinks extension which terminal we're in. */
function vscodeLink(): Promise<string | undefined> {
  const sockets: string[] = []
  if (process.env["VSCODE_TERM_SOCK"]) sockets.push(process.env["VSCODE_TERM_SOCK"])
  try {
    for (const f of readdirSync("/tmp/vscode-term")) {
      if (f.endsWith(".sock")) sockets.push(join("/tmp/vscode-term", f))
    }
  } catch {
    /* extension not installed or no windows */
  }

  const ask = (sock: string) =>
    new Promise<string | undefined>((resolve) => {
      const conn = createConnection(sock)
      let buf = ""
      const timer = setTimeout(() => {
        conn.destroy()
        resolve(undefined)
      }, 1500)
      conn.on("connect", () => conn.write(JSON.stringify({ op: "whoami", pid: process.pid }) + "\n"))
      conn.on("data", (d) => (buf += d.toString()))
      conn.on("error", () => {
        clearTimeout(timer)
        resolve(undefined)
      })
      conn.on("close", () => {
        clearTimeout(timer)
        try {
          const res = JSON.parse(buf.trim()) as { ok: boolean; link?: string }
          resolve(res.ok ? res.link : undefined)
        } catch {
          resolve(undefined)
        }
      })
    })

  return Promise.all([...new Set(sockets)].map(ask)).then((r) => r.find((l): l is string => !!l))
}

async function detectFocus(opts: Options): Promise<{ host: string; focus: string[] }> {
  // VS Code first: a VS Code launched from a kitty shell inherits KITTY_WINDOW_ID.
  if (process.env["TERM_PROGRAM"] === "vscode") {
    const link = await vscodeLink()
    return { host: "vscode", focus: link ? ["open", link] : ["open", "-b", "com.microsoft.VSCode"] }
  }

  const windowId = process.env["KITTY_WINDOW_ID"]
  if (windowId && /^\d+$/.test(windowId)) {
    const bin = kittyBinary(opts.kittyBin) ?? "kitty"
    const args = [bin, "@"]
    const socket = kittySocket()
    if (socket) args.push("--to", socket)
    args.push("focus-window", "--match", `id:${windowId}`)
    return { host: "kitty", focus: args }
  }

  const apps: Record<string, string> = {
    "iTerm.app": "iTerm",
    Apple_Terminal: "Terminal",
    ghostty: "Ghostty",
    WezTerm: "WezTerm",
    WarpTerminal: "Warp",
    Hyper: "Hyper",
  }
  const term = process.env["TERM_PROGRAM"]
  const app = term ? apps[term] : undefined
  if (app) return { host: term!, focus: ["open", "-a", app] }
  return { host: term ?? "unknown", focus: [] }
}

// --- plugin ------------------------------------------------------------------

export default Plugin.define({
  id: "agentblobs",
  async setup(ctx) {
    const opts = resolveOptions(ctx.options)
    const baseId = `opencode-${process.pid}`
    const selectFile = join(SELECT_DIR, baseId)
    const fallbackDirectory = (ctx.location ?? ctx.data.location.default()).directory
    const { host, focus } = await detectFocus(opts)

    // Keyed by request/form ID -> owning sessionID. Filtered per root when
    // computing state, so it's fine to record every session's events.
    const permissions = new Map<string, { sessionID: string; title: string }>()
    const forms = new Map<string, { sessionID: string; title: string }>()
    const busy = new Set<string>()
    const errors = new Map<string, string>() // root sessionID -> message
    const lastText = new Map<string, string>() // sessionID -> text
    const parentOf = new Map<string, string>()

    function rootOf(sessionID: string): string {
      let sid = sessionID
      for (let i = 0; i < 32; i++) {
        const parent = parentOf.get(sid) ?? ctx.data.session.get(sid)?.parentID
        if (!parent) break
        sid = parent
      }
      return sid
    }

    /** Root session currently shown in this client, if any. */
    function activeRoot(): string | undefined {
      const route = ctx.ui.router.current()
      return route.type === "session" ? rootOf(route.sessionID) : undefined
    }

    /** Roots this client is responsible for: open tabs, plus the shown session. */
    function ownedRoots(): string[] {
      const roots = new Set<string>()
      if (ctx.ui.tabs.enabled()) for (const tab of ctx.ui.tabs.list()) roots.add(rootOf(tab.sessionID))
      const active = activeRoot()
      if (active) roots.add(active)
      return [...roots]
    }

    // --- background work ---------------------------------------------------------
    // Subagents and background shells keep running after the root's turn ends,
    // and subagent sessions may predate this client's cache, so ask the service.
    const running = new Set<string>() // every session the service reports running
    let shells: Array<{ sessionID: string; command: string }> = [] // running shells
    const resolved = new Set<string>() // sessions whose parent has been looked up
    const titleOf = new Map<string, string>()
    let refreshing = false

    async function resolveParents(sessionID: string): Promise<void> {
      let sid: string | undefined = sessionID
      for (let i = 0; i < 32 && sid && !resolved.has(sid); i++) {
        resolved.add(sid)
        const cached = ctx.data.session.get(sid)
        const info: { title?: string; parentID?: string } =
          cached ?? (await ctx.client.session.get({ sessionID: sid }))
        if (info.title) titleOf.set(sid, info.title)
        if (info.parentID) parentOf.set(sid, info.parentID)
        sid = info.parentID
      }
    }

    async function refreshActivity(): Promise<void> {
      if (refreshing || removed) return
      refreshing = true
      try {
        const active = await ctx.client.session.active()
        running.clear()
        for (const sid of Object.keys(active)) running.add(sid)
        // Events are the fast path; the service is the source of truth if one was missed.
        for (const sid of [...busy]) if (!running.has(sid)) busy.delete(sid)

        const directories = new Set(
          ownedRoots().map((r) => ctx.data.session.get(r)?.location.directory ?? fallbackDirectory),
        )
        const next: typeof shells = []
        for (const directory of directories) {
          const res = await ctx.client.shell.list({ location: { directory } })
          for (const sh of res.data) {
            const sessionID = sh.metadata?.["sessionID"]
            if (sh.status === "running" && typeof sessionID === "string") next.push({ sessionID, command: sh.command })
          }
        }
        shells = next

        const unknown = new Set([...running, ...shells.map((s) => s.sessionID)])
        await Promise.all([...unknown].map((sid) => resolveParents(sid).catch(() => {})))
      } catch {
        /* service briefly unavailable; keep the last known activity */
      } finally {
        refreshing = false
        schedule()
      }
    }

    function state(root: string | undefined): { state: State; detail: string | undefined } {
      if (!root) return { state: "starting", detail: undefined }
      const owned = (sessionID: string) => rootOf(sessionID) === root

      for (const f of forms.values()) if (owned(f.sessionID)) return { state: "waiting", detail: f.title || "Asking a question" }
      for (const p of permissions.values()) if (owned(p.sessionID)) return { state: "permission", detail: p.title }
      const error = errors.get(root)
      if (error) return { state: "error", detail: error }

      const text = lastText.get(root)
      const lastSaid = text ? firstSentence(text) : undefined
      const foreground = busy.has(root) || running.has(root) || ctx.data.session.status(root) === "running"
      if (foreground) return { state: "working", detail: lastSaid }

      const shell = shells.find((s) => owned(s.sessionID))
      if (shell) return { state: "working", detail: `Background: ${shell.command.split("\n")[0]!.slice(0, 80)}` }
      const subagent =
        [...running, ...busy].find((s) => s !== root && owned(s)) ??
        ctx.data.session.family(root).find((s) => s !== root && ctx.data.session.status(s) === "running")
      if (subagent) {
        const title = titleOf.get(subagent) ?? ctx.data.session.get(subagent)?.title
        return { state: "working", detail: isNamed(title) ? `Subagent: ${title.trim()}` : "Subagent running" }
      }
      return { state: "done", detail: lastSaid }
    }

    function name(root: string | undefined): string {
      const info = root ? ctx.data.session.get(root) : undefined
      if (opts.label === "title" && isNamed(info?.title)) return info.title.trim()
      const dir = info?.location.directory ?? fallbackDirectory
      return basename(dir) || dir
    }

    /**
     * Focus argv for one tab: drop the session ID where this client will see
     * it, then run the terminal-level focus. Uses an explicit /bin/sh with
     * positional args, so nothing is ever interpolated into the script.
     */
    function focusFor(sessionID: string): string[] {
      const select = 'printf %s "$1" > "$2.tmp" && mv "$2.tmp" "$2"'
      if (focus.length === 0) return ["/bin/sh", "-c", select, "agentblobs-focus", sessionID, selectFile]
      return ["/bin/sh", "-c", `${select}; shift 2; exec "$@"`, "agentblobs-focus", sessionID, selectFile, ...focus]
    }

    /**
     * Open tabs are shared by every client on the same project, so a session
     * can be a tab in several terminals at once. Report it from the client
     * that is showing it; if none is, from the lowest live pid that has it.
     */
    function claimedElsewhere(root: string): boolean {
      let names: string[]
      try {
        names = readdirSync(SESSIONS_DIR)
      } catch {
        return false
      }
      const suffix = `-${root}.json`
      for (const f of names) {
        if (!f.startsWith("opencode-") || !f.endsWith(suffix)) continue
        const pid = Number(f.slice("opencode-".length, -suffix.length))
        if (!Number.isInteger(pid) || pid === process.pid || !isAlive(pid)) continue
        try {
          const other = JSON.parse(readFileSync(join(SESSIONS_DIR, f), "utf8")) as { active?: boolean }
          if (other.active || pid < process.pid) return true
        } catch {
          /* mid-write or gone; it'll be re-read on the next tick */
        }
      }
      return false
    }

    /** One record per open tab; a single record when there are no sessions open. */
    function records() {
      const active = activeRoot()
      const roots = ownedRoots()
      const entries: Array<{ id: string; root: string | undefined }> =
        roots.length > 0
          ? roots
              .filter((root) => root === active || !claimedElsewhere(root))
              .map((root) => ({ id: `${baseId}-${root}`, root }))
          : [{ id: baseId, root: undefined }]
      return entries.map(({ id, root }) => {
        const s = state(root)
        return {
          id,
          harness: "opencode",
          host,
          name: name(root),
          state: s.state,
          detail: s.detail || undefined,
          cwd: (root && ctx.data.session.get(root)?.location.directory) || fallbackDirectory,
          pid: process.pid,
          active: root !== undefined && root === active,
          focus: root ? focusFor(root) : focus,
          updatedAt: new Date().toISOString(),
        }
      })
    }

    // --- writes: debounced, atomic -------------------------------------------
    let timer: ReturnType<typeof setTimeout> | undefined
    const written = new Map<string, string>() // record id -> last written content key
    let removed = false

    const fileFor = (recordId: string) => join(SESSIONS_DIR, `${recordId}.json`)

    function write(): void {
      if (removed) return
      const wanted = new Set<string>()
      for (const rec of records()) {
        wanted.add(rec.id)
        const key = JSON.stringify({ ...rec, updatedAt: undefined })
        if (written.get(rec.id) === key) continue
        written.set(rec.id, key)
        const file = fileFor(rec.id)
        try {
          mkdirSync(SESSIONS_DIR, { recursive: true })
          const tmp = `${file}.${process.pid}.tmp`
          writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n")
          renameSync(tmp, file)
        } catch (err) {
          console.error(`[agentblobs] failed to write ${file}: ${(err as Error).message}`)
        }
      }
      for (const recordId of [...written.keys()]) {
        if (wanted.has(recordId)) continue
        written.delete(recordId)
        rmSync(fileFor(recordId), { force: true })
      }
    }

    function schedule(): void {
      if (removed || timer) return
      timer = setTimeout(() => {
        timer = undefined
        write()
      }, opts.debounceMs)
      timer.unref?.()
    }

    function remove(): void {
      if (removed) return
      removed = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      for (const recordId of written.keys()) {
        try {
          rmSync(fileFor(recordId), { force: true })
        } catch {
          /* exiting anyway */
        }
      }
      try {
        rmSync(selectFile, { force: true })
      } catch {
        /* exiting anyway */
      }
    }

    process.once("exit", remove)

    // --- tab selection requested by the HUD ---------------------------------------
    function handleSelect(): void {
      let sessionID: string
      try {
        sessionID = readFileSync(selectFile, "utf8").trim()
        rmSync(selectFile, { force: true })
      } catch {
        return
      }
      if (!sessionID) return
      if (!ctx.ui.tabs.enabled() || !ctx.ui.tabs.focus(sessionID)) {
        ctx.ui.router.navigate({ type: "session", sessionID })
      }
      schedule()
    }

    mkdirSync(SELECT_DIR, { recursive: true })
    rmSync(selectFile, { force: true })
    const selectWatcher = watch(SELECT_DIR, (_event, filename) => {
      if (filename === basename(selectFile)) handleSelect()
    })

    // --- seeding pending prompts when a session is opened ----------------------
    const seeded = new Set<string>()
    async function seed(root: string): Promise<void> {
      if (seeded.has(root)) return
      seeded.add(root)
      try {
        await ctx.data.session.permission.sync(root)
        for (const p of ctx.data.session.permission.list(root) ?? []) {
          permissions.set(p.id, { sessionID: p.sessionID, title: permissionTitle(p) })
        }
      } catch {
        /* best effort */
      }
      try {
        const location = ctx.data.session.get(root)?.location
        await ctx.data.session.form.sync(root, location)
        for (const f of ctx.data.session.form.list(root, location) ?? []) {
          forms.set(f.id, { sessionID: f.sessionID, title: f.title })
        }
      } catch {
        /* best effort */
      }
      schedule()
    }

    function permissionTitle(p: { action: string; resources: readonly string[]; message?: string }): string {
      return p.message || [p.action, p.resources[0]].filter(Boolean).join(": ") || "Permission"
    }

    // --- events -----------------------------------------------------------------
    const stops: Array<() => void> = []
    const on = ctx.data.on

    stops.push(
      on("session.created", (e) => {
        if (e.data.parentID) parentOf.set(e.data.sessionID, e.data.parentID)
        schedule()
      }),
      on("session.renamed", () => schedule()),
      on("session.deleted", (e) => {
        const sid = (e.data as { sessionID: string }).sessionID
        busy.delete(sid)
        errors.delete(sid)
        lastText.delete(sid)
        schedule()
      }),
      on("session.execution.started", (e) => {
        busy.add(e.data.sessionID)
        errors.delete(rootOf(e.data.sessionID))
        schedule()
      }),
      on("session.execution.succeeded", (e) => {
        busy.delete(e.data.sessionID)
        schedule()
      }),
      on("session.execution.interrupted", (e) => {
        busy.delete(e.data.sessionID)
        schedule()
      }),
      on("session.execution.failed", (e) => {
        busy.delete(e.data.sessionID)
        errors.set(rootOf(e.data.sessionID), firstSentence(e.data.error.message || "Session error"))
        schedule()
      }),
      on("session.idle", (e) => {
        busy.delete(e.data.sessionID)
        schedule()
      }),
      on("session.status", () => schedule()),
      on("session.text.ended", (e) => {
        if (e.data.text.trim()) lastText.set(e.data.sessionID, e.data.text)
        schedule()
      }),
      on("permission.asked", (e) => {
        permissions.set(e.data.id, { sessionID: e.data.sessionID, title: permissionTitle(e.data) })
        write()
      }),
      on("permission.replied", (e) => {
        permissions.delete(e.data.requestID)
        schedule()
      }),
      on("form.created", (e) => {
        forms.set(e.data.form.id, { sessionID: e.data.form.sessionID, title: e.data.form.title })
        write()
      }),
      on("form.replied", (e) => {
        forms.delete(e.data.id)
        schedule()
      }),
      on("form.cancelled", (e) => {
        forms.delete(e.data.id)
        schedule()
      }),
      on("session.execution.succeeded", () => void refreshActivity()),
      on("session.execution.interrupted", () => void refreshActivity()),
      on("session.execution.failed", () => void refreshActivity()),
      on("session.shell.started", () => void refreshActivity()),
      on("session.shell.ended", () => void refreshActivity()),
      on("shell.created", () => void refreshActivity()),
      on("shell.exited", () => void refreshActivity()),
    )

    // Navigation and tab changes are client-local and emit no server event.
    let lastRoots = ""
    let ticks = 0
    const poll = setInterval(() => {
      if (ticks++ % ACTIVITY_EVERY_TICKS === 0) void refreshActivity()
      const roots = [...ownedRoots()]
      const key = roots.join(",")
      if (key !== lastRoots) {
        lastRoots = key
        for (const r of roots) void seed(r)
      }
      if (existsSync(selectFile)) handleSelect()
      schedule()
    }, ROUTE_POLL_MS)
    poll.unref?.()

    write()

    return () => {
      clearInterval(poll)
      selectWatcher.close()
      for (const stop of stops) stop()
      process.off("exit", remove)
      remove()
    }
  },
})
