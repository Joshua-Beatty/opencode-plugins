import { effect as _$effect } from "@opentui/solid";
import { createComponent as _$createComponent } from "@opentui/solid";
import { insert as _$insert } from "@opentui/solid";
import { memo as _$memo } from "@opentui/solid";
import { createTextNode as _$createTextNode } from "@opentui/solid";
import { insertNode as _$insertNode } from "@opentui/solid";
import { setProp as _$setProp } from "@opentui/solid";
import { createElement as _$createElement } from "@opentui/solid";
/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import { useKeyboard, useTerminalDimensions } from "@opentui/solid";
import { For, Show, createMemo, createSignal } from "solid-js";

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

const PAGE_SIZE = 1000;
const DIALOG_WIDTH = 116; // the host's "xlarge"
const PADDING = 4;
const MAX_DIRECTORY_WIDTH = 40;
const AGE_WIDTH = 12;
const GAP = 2;
function resolveOptions(o) {
  const limit = o["limit"];
  return {
    limit: typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : Number.POSITIVE_INFINITY,
    archived: o["archived"] === true
  };
}
function ago(then, now) {
  const minutes = Math.floor(Math.max(0, now - then) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(then).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric"
  });
}

/** Fits text to a column. A long path keeps its tail, which is the part that tells directories apart. */
function fit(text, width, keep = "head") {
  if (text.length <= width) return text.padEnd(width);
  if (width <= 1) return "…".slice(0, width);
  return keep === "tail" ? `…${text.slice(text.length - width + 1)}` : `${text.slice(0, width - 1)}…`;
}
function SessionTable(props) {
  const theme = props.ctx.theme;
  const dimensions = useTerminalDimensions();
  const now = Date.now();
  const today = new Date(now).toDateString();
  const [query, setQuery] = createSignal("");
  const [selected, setSelected] = createSignal(0); // index into matches()
  const [top, setTop] = createSignal(0); // first visible index into rows()

  // Every term must appear in the title or the directory; newest stay first.
  const matches = createMemo(() => {
    const terms = query().toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return props.entries;
    return props.entries.filter(e => terms.every(t => e.text.includes(t)));
  });
  const rows = createMemo(() => {
    const out = [];
    let day = "";
    matches().forEach((entry, index) => {
      const d = new Date(entry.updated).toDateString();
      if (d !== day) {
        day = d;
        if (out.length > 0) out.push({
          type: "gap"
        });
        out.push({
          type: "day",
          label: d === today ? "Today" : d
        });
      }
      out.push({
        type: "session",
        entry,
        index
      });
    });
    return out;
  });
  const height = createMemo(() => Math.max(5, Math.min(30, Math.floor(dimensions().height * 0.75) - 8)));
  const inner = createMemo(() => Math.max(40, Math.min(DIALOG_WIDTH, dimensions().width - 2) - PADDING * 2));
  const visible = createMemo(() => rows().slice(top(), top() + height()));
  // The directory column is as wide as the widest directory on screen, so titles
  // sit right beside it. It only grows while scrolling, so the titles do not
  // jump back and forth; a new search starts it over.
  let widest = 0;
  let widestQuery = "";
  const directoryWidth = createMemo(() => {
    if (query() !== widestQuery) {
      widestQuery = query();
      widest = 0;
    }
    for (const row of visible()) if (row.type === "session") widest = Math.max(widest, row.entry.directory.length);
    return Math.min(widest, MAX_DIRECTORY_WIDTH, Math.floor(inner() / 3));
  });
  const titleWidth = createMemo(() => inner() - directoryWidth() - AGE_WIDTH - GAP * 2 - 2);

  /** Moves the selection and scrolls just enough to keep it, and its day heading, in view. */
  function select(index) {
    const count = matches().length;
    if (count === 0) return;
    const next = Math.max(0, Math.min(count - 1, index));
    setSelected(next);
    const all = rows();
    const at = all.findIndex(r => r.type === "session" && r.index === next);
    const first = at > 0 && all[at - 1]?.type === "day" ? at - 1 : at;
    if (first < top()) setTop(first);else if (at >= top() + height()) setTop(at - height() + 1);
  }
  function search(value) {
    setQuery(value);
    setSelected(0);
    setTop(0);
  }
  useKeyboard(key => {
    const page = Math.max(1, height() - 2);
    if (key.name === "up" || key.ctrl && key.name === "p") select(selected() - 1);else if (key.name === "down" || key.ctrl && key.name === "n") select(selected() + 1);else if (key.name === "pageup") select(selected() - page);else if (key.name === "pagedown") select(selected() + page);else if (key.name === "home") select(0);else if (key.name === "end") select(matches().length - 1);else if (key.name === "return") {
      const entry = matches()[selected()];
      if (entry) props.onPick(entry.id);
    } else return;
    key.preventDefault();
  });
  return (() => {
    var _el$ = _$createElement("box"),
      _el$2 = _$createElement("box"),
      _el$3 = _$createElement("text"),
      _el$4 = _$createElement("b"),
      _el$6 = _$createElement("text"),
      _el$7 = _$createTextNode(`   esc`),
      _el$8 = _$createElement("box"),
      _el$9 = _$createElement("input"),
      _el$0 = _$createElement("box");
    _$insertNode(_el$, _el$2);
    _$insertNode(_el$, _el$8);
    _$insertNode(_el$, _el$0);
    _$setProp(_el$, "flexDirection", "column");
    _$setProp(_el$, "paddingLeft", 4);
    _$setProp(_el$, "paddingRight", 4);
    _$setProp(_el$, "paddingBottom", 1);
    _$insertNode(_el$2, _el$3);
    _$insertNode(_el$2, _el$6);
    _$setProp(_el$2, "flexDirection", "row");
    _$setProp(_el$2, "justifyContent", "space-between");
    _$insertNode(_el$3, _el$4);
    _$insertNode(_el$4, _$createTextNode(`All sessions`));
    _$insertNode(_el$6, _el$7);
    _$insert(_el$6, (() => {
      var _c$ = _$memo(() => matches().length === props.entries.length);
      return () => _c$() ? `${props.entries.length} sessions` : `${matches().length} of ${props.entries.length}`;
    })(), _el$7);
    _$insertNode(_el$8, _el$9);
    _$setProp(_el$8, "paddingTop", 1);
    _$setProp(_el$8, "paddingBottom", 1);
    _$setProp(_el$9, "focused", true);
    _$setProp(_el$9, "placeholder", "Search by directory or title");
    _$setProp(_el$9, "onInput", search);
    _$setProp(_el$0, "flexDirection", "column");
    _$insert(_el$0, _$createComponent(Show, {
      get when() {
        return rows().length > 0;
      },
      get fallback() {
        return (() => {
          var _el$1 = _$createElement("text");
          _$insertNode(_el$1, _$createTextNode(`No sessions match`));
          _$effect(_$p => _$setProp(_el$1, "fg", theme.text.muted, _$p));
          return _el$1;
        })();
      },
      get children() {
        return _$createComponent(For, {
          get each() {
            return visible();
          },
          children: row => row.type === "gap" ? (() => {
            var _el$11 = _$createElement("text");
            _$insertNode(_el$11, _$createTextNode(` `));
            return _el$11;
          })() : row.type === "day" ? (() => {
            var _el$13 = _$createElement("text"),
              _el$14 = _$createElement("b");
            _$insertNode(_el$13, _el$14);
            _$insert(_el$14, () => row.label);
            _$effect(_$p => _$setProp(_el$13, "fg", theme.text.faint, _$p));
            return _el$13;
          })() : (() => {
            var _el$15 = _$createElement("box"),
              _el$16 = _$createElement("text"),
              _el$17 = _$createElement("text"),
              _el$18 = _$createTextNode(`  `),
              _el$19 = _$createElement("text"),
              _el$20 = _$createTextNode(`  `);
            _$insertNode(_el$15, _el$16);
            _$insertNode(_el$15, _el$17);
            _$insertNode(_el$15, _el$19);
            _$setProp(_el$15, "flexDirection", "row");
            _$setProp(_el$15, "onMouseUp", () => props.onPick(row.entry.id));
            _$setProp(_el$15, "onMouseOver", () => setSelected(row.index));
            _$insert(_el$16, () => row.entry.id === props.current ? "● " : "  ", null);
            _$insert(_el$16, () => fit(row.entry.directory, directoryWidth(), "tail"), null);
            _$insertNode(_el$17, _el$18);
            _$insert(_el$17, () => fit(row.entry.title, titleWidth()), null);
            _$insertNode(_el$19, _el$20);
            _$insert(_el$19, () => ago(row.entry.updated, now).padStart(AGE_WIDTH), null);
            _$effect(_p$ => {
              var _v$0 = row.index === selected() ? theme.background.raised.max : undefined,
                _v$1 = row.index === selected() ? theme.text.base : theme.text.muted,
                _v$10 = theme.text.base,
                _v$11 = theme.text.muted;
              _v$0 !== _p$.e && (_p$.e = _$setProp(_el$15, "backgroundColor", _v$0, _p$.e));
              _v$1 !== _p$.t && (_p$.t = _$setProp(_el$16, "fg", _v$1, _p$.t));
              _v$10 !== _p$.a && (_p$.a = _$setProp(_el$17, "fg", _v$10, _p$.a));
              _v$11 !== _p$.o && (_p$.o = _$setProp(_el$19, "fg", _v$11, _p$.o));
              return _p$;
            }, {
              e: undefined,
              t: undefined,
              a: undefined,
              o: undefined
            });
            return _el$15;
          })()
        });
      }
    }));
    _$effect(_p$ => {
      var _v$ = theme.text.base,
        _v$2 = theme.text.muted,
        _v$3 = theme.text.base,
        _v$4 = theme.text.base,
        _v$5 = theme.text.muted,
        _v$6 = theme.text.base,
        _v$7 = theme.background.raised.base,
        _v$8 = theme.background.raised.base,
        _v$9 = height();
      _v$ !== _p$.e && (_p$.e = _$setProp(_el$3, "fg", _v$, _p$.e));
      _v$2 !== _p$.t && (_p$.t = _$setProp(_el$6, "fg", _v$2, _p$.t));
      _v$3 !== _p$.a && (_p$.a = _$setProp(_el$9, "textColor", _v$3, _p$.a));
      _v$4 !== _p$.o && (_p$.o = _$setProp(_el$9, "focusedTextColor", _v$4, _p$.o));
      _v$5 !== _p$.i && (_p$.i = _$setProp(_el$9, "placeholderColor", _v$5, _p$.i));
      _v$6 !== _p$.n && (_p$.n = _$setProp(_el$9, "cursorColor", _v$6, _p$.n));
      _v$7 !== _p$.s && (_p$.s = _$setProp(_el$9, "backgroundColor", _v$7, _p$.s));
      _v$8 !== _p$.h && (_p$.h = _$setProp(_el$9, "focusedBackgroundColor", _v$8, _p$.h));
      _v$9 !== _p$.r && (_p$.r = _$setProp(_el$0, "height", _v$9, _p$.r));
      return _p$;
    }, {
      e: undefined,
      t: undefined,
      a: undefined,
      o: undefined,
      i: undefined,
      n: undefined,
      s: undefined,
      h: undefined,
      r: undefined
    });
    return _el$;
  })();
}
export default Plugin.define({
  id: "all-sessions",
  setup(ctx) {
    const opts = resolveOptions(ctx.options);
    async function load() {
      const entries = [];
      let cursor;
      while (entries.length < opts.limit) {
        const page = await ctx.client.session.list(
        // A cursor carries the filters and order of its first page, but not the page size.
        cursor ? {
          cursor,
          limit: PAGE_SIZE
        } : {
          parentID: null,
          order: "desc",
          limit: PAGE_SIZE,
          ...(opts.archived ? {} : {
            archived: false
          })
        });
        for (const s of page.data) {
          const title = s.title?.trim() || "Untitled session";
          const directory = ctx.ui.format.path(s.location.directory);
          entries.push({
            id: s.id,
            title,
            directory,
            updated: s.time.updated,
            text: `${title}\n${directory}\n${s.location.directory}`.toLowerCase()
          });
        }
        cursor = page.cursor.next ?? undefined;
        if (!cursor || page.data.length === 0) break;
      }
      return entries.slice(0, opts.limit).sort((a, b) => b.updated - a.updated);
    }
    async function open() {
      let entries;
      try {
        entries = await load();
      } catch (err) {
        ctx.ui.toast.show({
          title: "All sessions",
          message: `Failed to load sessions: ${err instanceof Error ? err.message : String(err)}`,
          variant: "error"
        });
        return;
      }
      if (entries.length === 0) {
        ctx.ui.toast.show({
          title: "All sessions",
          message: "No sessions found"
        });
        return;
      }
      const route = ctx.ui.router.current();
      const current = route.type === "session" ? ctx.data.session.root(route.sessionID) : undefined;
      ctx.ui.dialog.show(() => _$createComponent(SessionTable, {
        ctx: ctx,
        entries: entries,
        current: current,
        onPick: sessionID => {
          ctx.ui.dialog.clear();
          if (!ctx.ui.tabs.enabled() || !ctx.ui.tabs.focus(sessionID)) {
            ctx.ui.router.navigate({
              type: "session",
              sessionID
            });
          }
        }
      }));
      // Showing a dialog resets its size, so widen it once it is up.
      ctx.ui.dialog.set({
        size: "xlarge"
      });
    }
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "all-sessions.open",
        title: "Switch session (all directories)",
        description: "List sessions from every directory and open one in its working directory",
        group: "Session",
        palette: true,
        slash: {
          name: "all-sessions"
        },
        run: open
      }],
      bindings: ["all-sessions.open"]
    }));
  }
});
