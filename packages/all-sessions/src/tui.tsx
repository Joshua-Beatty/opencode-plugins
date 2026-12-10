/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { For, Show, createMemo, createSignal } from "solid-js"

// ---------------------------------------------------------------------------
// all-sessions (OpenCode 2 CLI plugin)
//
// The built-in /sessions picker only lists sessions for the directory this
// terminal was started in. /all-sessions lists root sessions from every
// directory on the machine as a table (directory, title, age) under day
// headings, and opens the chosen one. A session carries its own location, so
// opening it also moves the client to that session's working directory.
//
// The table is a custom dialog: the built-in select dialog truncates option
// titles too early to hold a directory column next to the session title.
// ---------------------------------------------------------------------------

interface Options {
  /** Most sessions to load, newest first. Defaults to all of them. */
  limit: number
  /** Include archived sessions. */
  archived: boolean
}

interface Entry {
  id: string
  title: string
  /** Display form of the working directory, home abbreviated. */
  directory: string
  updated: number
  /** Lowercased title and directory, for search. */
  text: string
}

type Row = { type: "gap" } | { type: "day"; label: string } | { type: "session"; entry: Entry; index: number }

const PAGE_SIZE = 1000
const DIALOG_WIDTH = 116 // the host's "xlarge"
const PADDING = 4
const MAX_DIRECTORY_WIDTH = 40
const AGE_WIDTH = 12
const GAP = 2

function resolveOptions(o: Readonly<Record<string, unknown>>): Options {
  const limit = o["limit"]
  return {
    limit: typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : Number.POSITIVE_INFINITY,
    archived: o["archived"] === true,
  }
}

function ago(then: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - then) / 60_000)
  if (minutes < 1) return "now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d ago`
  return new Date(then).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })
}

/** Fits text to a column. A long path keeps its tail, which is the part that tells directories apart. */
function fit(text: string, width: number, keep: "head" | "tail" = "head"): string {
  if (text.length <= width) return text.padEnd(width)
  if (width <= 1) return "…".slice(0, width)
  return keep === "tail" ? `…${text.slice(text.length - width + 1)}` : `${text.slice(0, width - 1)}…`
}

function SessionTable(props: {
  ctx: Context
  entries: Entry[]
  current: string | undefined
  onPick: (sessionID: string) => void
}) {
  const theme = props.ctx.theme
  const dimensions = useTerminalDimensions()
  const now = Date.now()
  const today = new Date(now).toDateString()

  const [query, setQuery] = createSignal("")
  const [selected, setSelected] = createSignal(0) // index into matches()
  const [top, setTop] = createSignal(0) // first visible index into rows()

  // Every term must appear in the title or the directory; newest stay first.
  const matches = createMemo(() => {
    const terms = query().toLowerCase().split(/\s+/).filter(Boolean)
    if (terms.length === 0) return props.entries
    return props.entries.filter((e) => terms.every((t) => e.text.includes(t)))
  })

  const rows = createMemo(() => {
    const out: Row[] = []
    let day = ""
    matches().forEach((entry, index) => {
      const d = new Date(entry.updated).toDateString()
      if (d !== day) {
        day = d
        if (out.length > 0) out.push({ type: "gap" })
        out.push({ type: "day", label: d === today ? "Today" : d })
      }
      out.push({ type: "session", entry, index })
    })
    return out
  })

  const height = createMemo(() => Math.max(5, Math.min(30, Math.floor(dimensions().height * 0.75) - 8)))
  const inner = createMemo(() => Math.max(40, Math.min(DIALOG_WIDTH, dimensions().width - 2) - PADDING * 2))
  const visible = createMemo(() => rows().slice(top(), top() + height()))
  // The directory column is as wide as the widest directory on screen, so titles
  // sit right beside it. It only grows while scrolling, so the titles do not
  // jump back and forth; a new search starts it over.
  let widest = 0
  let widestQuery = ""
  const directoryWidth = createMemo(() => {
    if (query() !== widestQuery) {
      widestQuery = query()
      widest = 0
    }
    for (const row of visible()) if (row.type === "session") widest = Math.max(widest, row.entry.directory.length)
    return Math.min(widest, MAX_DIRECTORY_WIDTH, Math.floor(inner() / 3))
  })
  const titleWidth = createMemo(() => inner() - directoryWidth() - AGE_WIDTH - GAP * 2 - 2)

  /** Moves the selection and scrolls just enough to keep it, and its day heading, in view. */
  function select(index: number): void {
    const count = matches().length
    if (count === 0) return
    const next = Math.max(0, Math.min(count - 1, index))
    setSelected(next)
    const all = rows()
    const at = all.findIndex((r) => r.type === "session" && r.index === next)
    const first = at > 0 && all[at - 1]?.type === "day" ? at - 1 : at
    if (first < top()) setTop(first)
    else if (at >= top() + height()) setTop(at - height() + 1)
  }

  function search(value: string): void {
    setQuery(value)
    setSelected(0)
    setTop(0)
  }

  useKeyboard((key) => {
    const page = Math.max(1, height() - 2)
    if (key.name === "up" || (key.ctrl && key.name === "p")) select(selected() - 1)
    else if (key.name === "down" || (key.ctrl && key.name === "n")) select(selected() + 1)
    else if (key.name === "pageup") select(selected() - page)
    else if (key.name === "pagedown") select(selected() + page)
    else if (key.name === "home") select(0)
    else if (key.name === "end") select(matches().length - 1)
    else if (key.name === "return") {
      const entry = matches()[selected()]
      if (entry) props.onPick(entry.id)
    } else return
    key.preventDefault()
  })

  return (
    <box flexDirection="column" paddingLeft={PADDING} paddingRight={PADDING} paddingBottom={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.text.base}>
          <b>All sessions</b>
        </text>
        <text fg={theme.text.muted}>
          {matches().length === props.entries.length
            ? `${props.entries.length} sessions`
            : `${matches().length} of ${props.entries.length}`}
          {"   esc"}
        </text>
      </box>
      <box paddingTop={1} paddingBottom={1}>
        <input
          focused
          placeholder="Search by directory or title"
          onInput={search}
          textColor={theme.text.base}
          focusedTextColor={theme.text.base}
          placeholderColor={theme.text.muted}
          cursorColor={theme.text.base}
          backgroundColor={theme.background.raised.base}
          focusedBackgroundColor={theme.background.raised.base}
        />
      </box>
      <box flexDirection="column" height={height()}>
        <Show when={rows().length > 0} fallback={<text fg={theme.text.muted}>No sessions match</text>}>
          <For each={visible()}>
            {(row) =>
              row.type === "gap" ? (
                <text> </text>
              ) : row.type === "day" ? (
                <text fg={theme.text.faint}>
                  <b>{row.label}</b>
                </text>
              ) : (
                <box
                  flexDirection="row"
                  backgroundColor={row.index === selected() ? theme.background.raised.max : undefined}
                  onMouseUp={() => props.onPick(row.entry.id)}
                  onMouseOver={() => setSelected(row.index)}
                >
                  <text fg={row.index === selected() ? theme.text.base : theme.text.muted}>
                    {row.entry.id === props.current ? "● " : "  "}
                    {fit(row.entry.directory, directoryWidth(), "tail")}
                  </text>
                  <text fg={theme.text.base}>
                    {" ".repeat(GAP)}
                    {fit(row.entry.title, titleWidth())}
                  </text>
                  <text fg={theme.text.muted}>
                    {" ".repeat(GAP)}
                    {ago(row.entry.updated, now).padStart(AGE_WIDTH)}
                  </text>
                </box>
              )
            }
          </For>
        </Show>
      </box>
    </box>
  )
}

export default Plugin.define({
  id: "all-sessions",
  setup(ctx) {
    const opts = resolveOptions(ctx.options)

    async function load(): Promise<Entry[]> {
      const entries: Entry[] = []
      let cursor: string | undefined
      while (entries.length < opts.limit) {
        const page = await ctx.client.session.list(
          // A cursor carries the filters and order of its first page, but not the page size.
          cursor
            ? { cursor, limit: PAGE_SIZE }
            : {
                parentID: null,
                order: "desc",
                limit: PAGE_SIZE,
                ...(opts.archived ? {} : { archived: false }),
              },
        )
        for (const s of page.data) {
          const title = s.title?.trim() || "Untitled session"
          const directory = ctx.ui.format.path(s.location.directory)
          entries.push({
            id: s.id,
            title,
            directory,
            updated: s.time.updated,
            text: `${title}\n${directory}\n${s.location.directory}`.toLowerCase(),
          })
        }
        cursor = page.cursor.next ?? undefined
        if (!cursor || page.data.length === 0) break
      }
      return entries.slice(0, opts.limit).sort((a, b) => b.updated - a.updated)
    }

    async function open(): Promise<void> {
      let entries: Entry[]
      try {
        entries = await load()
      } catch (err) {
        ctx.ui.toast.show({
          title: "All sessions",
          message: `Failed to load sessions: ${err instanceof Error ? err.message : String(err)}`,
          variant: "error",
        })
        return
      }
      if (entries.length === 0) {
        ctx.ui.toast.show({ title: "All sessions", message: "No sessions found" })
        return
      }

      const route = ctx.ui.router.current()
      const current = route.type === "session" ? ctx.data.session.root(route.sessionID) : undefined

      ctx.ui.dialog.show(() => (
        <SessionTable
          ctx={ctx}
          entries={entries}
          current={current}
          onPick={(sessionID) => {
            ctx.ui.dialog.clear()
            if (!ctx.ui.tabs.enabled() || !ctx.ui.tabs.focus(sessionID)) {
              ctx.ui.router.navigate({ type: "session", sessionID })
            }
          }}
        />
      ))
      // Showing a dialog resets its size, so widen it once it is up.
      ctx.ui.dialog.set({ size: "xlarge" })
    }

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "all-sessions.open",
          title: "Switch session (all directories)",
          description: "List sessions from every directory and open one in its working directory",
          group: "Session",
          palette: true,
          slash: { name: "all-sessions" },
          run: open,
        },
      ],
      bindings: ["all-sessions.open"],
    }))
  },
})
