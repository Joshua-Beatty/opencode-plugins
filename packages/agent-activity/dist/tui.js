import { createComponent as _$createComponent } from "@opentui/solid";
import { effect as _$effect } from "@opentui/solid";
import { createTextNode as _$createTextNode } from "@opentui/solid";
import { insertNode as _$insertNode } from "@opentui/solid";
import { insert as _$insert } from "@opentui/solid";
import { setProp as _$setProp } from "@opentui/solid";
import { createElement as _$createElement } from "@opentui/solid";
import { memo as _$memo } from "@opentui/solid";
import { Plugin, usePlugin } from "@opencode/plugin/tui";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { currentStep, firstUserText, formatDuration, latestError, latestOutput, oneLine, resolveStatus, tailLines } from "./activity.js";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ICONS = {
  running: "",
  waiting: "◆",
  succeeded: "✓",
  failed: "✗",
  interrupted: "■",
  idle: "○"
};
const EMOJI = {
  running: "🟡",
  waiting: "🟠",
  succeeded: "✅",
  failed: "❌",
  interrupted: "⏹️",
  idle: "⚪"
};
function readOptions(raw) {
  return {
    icons: raw.icons === "emoji" ? "emoji" : "glyph",
    maxItems: typeof raw.maxItems === "number" && raw.maxItems > 0 ? raw.maxItems : 8,
    outputLines: typeof raw.outputLines === "number" && raw.outputLines > 0 ? raw.outputLines : 8,
    showSteps: raw.showSteps !== false,
    hideWhenEmpty: raw.hideWhenEmpty !== false
  };
}
function useAgents(sessionID) {
  const context = usePlugin();
  const data = context.data;
  const rootID = createMemo(() => data.session.root(sessionID()));
  createEffect(() => {
    const id = rootID();
    // `children` is supported by the runtime store but not yet surfaced in the plugin typings.
    const sync = data.session.sync;
    void sync(id, {
      children: true
    }).catch(() => {});
  });
  return createMemo(() => {
    const root = rootID();
    return data.session.list().filter(info => info.id !== root && info.parentID && data.session.root(info.id) === root).sort((a, b) => a.time.created - b.time.created).map(info => {
      const running = data.session.status(info.id) === "running";
      const waiting = (data.session.permission.list(info.id)?.length ?? 0) > 0;
      return {
        info,
        status: resolveStatus(info, running, waiting)
      };
    });
  });
}
function AgentPanel(props) {
  const context = usePlugin();
  const theme = () => context.theme;
  const agents = useAgents(() => props.sessionID);
  const [now, setNow] = createSignal(Date.now());
  const [frame, setFrame] = createSignal(0);
  const requested = new Set();
  const active = createMemo(() => agents().some(agent => agent.status === "running" || agent.status === "waiting"));
  createEffect(() => {
    if (!active()) return;
    const timer = setInterval(() => {
      setFrame(value => (value + 1) % SPINNER.length);
      setNow(Date.now());
    }, 120);
    onCleanup(() => clearInterval(timer));
  });
  createEffect(() => {
    for (const agent of agents()) {
      const wanted = agent.status === "running" || agent.status === "waiting" || props.view.expanded[agent.info.id];
      if (!wanted || requested.has(agent.info.id)) continue;
      requested.add(agent.info.id);
      void context.data.session.message.sync(agent.info.id).catch(() => requested.delete(agent.info.id));
    }
  });
  const counts = createMemo(() => {
    const result = {
      running: 0,
      done: 0,
      failed: 0
    };
    for (const agent of agents()) {
      if (agent.status === "running" || agent.status === "waiting") result.running++;else if (agent.status === "failed") result.failed++;else result.done++;
    }
    return result;
  });
  const visible = createMemo(() => agents().slice(-props.options.maxItems));
  const hidden = createMemo(() => agents().length - visible().length);
  const color = status => {
    const feedback = theme().text.feedback;
    if (status === "running") return feedback.warning.base;
    if (status === "waiting") return feedback.info.base;
    if (status === "succeeded") return feedback.success.base;
    if (status === "failed") return feedback.error.base;
    return theme().text.muted;
  };
  const icon = status => {
    if (props.options.icons === "emoji") return EMOJI[status];
    return status === "running" ? SPINNER[frame()] : ICONS[status];
  };
  return _$createComponent(Show, {
    get when() {
      return !props.options.hideWhenEmpty || agents().length > 0;
    },
    get children() {
      var _el$ = _$createElement("box"),
        _el$2 = _$createElement("box"),
        _el$3 = _$createElement("text"),
        _el$4 = _$createElement("b"),
        _el$5 = _$createTextNode(` Agents`),
        _el$6 = _$createElement("text");
      _$insertNode(_el$, _el$2);
      _$setProp(_el$, "flexDirection", "column");
      _$setProp(_el$, "paddingTop", 1);
      _$insertNode(_el$2, _el$3);
      _$insertNode(_el$2, _el$6);
      _$setProp(_el$2, "flexDirection", "row");
      _$setProp(_el$2, "gap", 1);
      _$setProp(_el$2, "onMouseDown", () => props.toggle("collapsed"));
      _$insertNode(_el$3, _el$4);
      _$setProp(_el$3, "wrapMode", "none");
      _$insertNode(_el$4, _el$5);
      _$insert(_el$4, () => props.view.collapsed ? "▸" : "▾", _el$5);
      _$setProp(_el$6, "wrapMode", "none");
      _$setProp(_el$6, "truncate", true);
      _$insert(_el$6, () => [counts().running ? `${counts().running} running` : "", counts().done ? `${counts().done} done` : "", counts().failed ? `${counts().failed} failed` : ""].filter(Boolean).join(" · ") || "none");
      _$insert(_el$, _$createComponent(Show, {
        get when() {
          return !props.view.collapsed;
        },
        get children() {
          return [_$createComponent(Show, {
            get when() {
              return hidden() > 0;
            },
            get children() {
              var _el$7 = _$createElement("text");
              _$setProp(_el$7, "wrapMode", "none");
              _$setProp(_el$7, "onMouseDown", () => context.keymap.dispatch("agent-activity.list"));
              _$insert(_el$7, () => `  … ${hidden()} earlier (/agents)`);
              _$effect(_$p => _$setProp(_el$7, "fg", theme().text.muted, _$p));
              return _el$7;
            }
          }), _$createComponent(For, {
            get each() {
              return visible();
            },
            children: agent => _$createComponent(AgentRow, {
              agent: agent,
              get options() {
                return props.options;
              },
              get expanded() {
                return !!props.view.expanded[agent.info.id];
              },
              toggle: () => props.toggle(agent.info.id),
              get icon() {
                return icon(agent.status);
              },
              get color() {
                return color(agent.status);
              },
              get now() {
                return now();
              }
            })
          })];
        }
      }), null);
      _$effect(_p$ => {
        var _v$ = theme().text.base,
          _v$2 = theme().text.muted;
        _v$ !== _p$.e && (_p$.e = _$setProp(_el$3, "fg", _v$, _p$.e));
        _v$2 !== _p$.t && (_p$.t = _$setProp(_el$6, "fg", _v$2, _p$.t));
        return _p$;
      }, {
        e: undefined,
        t: undefined
      });
      return _el$;
    }
  });
}
function AgentRow(props) {
  const context = usePlugin();
  const theme = () => context.theme;
  const id = () => props.agent.info.id;
  const messages = createMemo(() => context.data.session.message.list(id()));
  const live = () => props.agent.status === "running" || props.agent.status === "waiting";
  const description = createMemo(() => {
    const title = props.agent.info.title?.trim();
    if (title) return oneLine(title);
    const prompt = firstUserText(messages());
    return prompt ? oneLine(prompt) : "(no description)";
  });
  const elapsed = createMemo(() => {
    const info = props.agent.info;
    const end = live() ? props.now : info.time.idle ?? info.time.updated;
    return formatDuration(end - info.time.created);
  });
  const step = createMemo(() => live() ? currentStep(messages()) : undefined);
  const output = createMemo(() => latestOutput(messages()));
  const error = createMemo(() => props.agent.status === "failed" ? latestError(messages()) : undefined);
  return (() => {
    var _el$8 = _$createElement("box"),
      _el$9 = _$createElement("box"),
      _el$0 = _$createElement("text"),
      _el$1 = _$createElement("text"),
      _el$10 = _$createElement("text"),
      _el$11 = _$createElement("text");
    _$insertNode(_el$8, _el$9);
    _$setProp(_el$8, "flexDirection", "column");
    _$insertNode(_el$9, _el$0);
    _$insertNode(_el$9, _el$1);
    _$insertNode(_el$9, _el$10);
    _$insertNode(_el$9, _el$11);
    _$setProp(_el$9, "flexDirection", "row");
    _$setProp(_el$9, "gap", 1);
    _$setProp(_el$0, "wrapMode", "none");
    _$insert(_el$0, () => props.icon);
    _$setProp(_el$1, "wrapMode", "none");
    _$setProp(_el$1, "flexShrink", 0);
    _$insert(_el$1, () => props.agent.info.agent ?? "agent");
    _$setProp(_el$10, "wrapMode", "none");
    _$setProp(_el$10, "truncate", true);
    _$setProp(_el$10, "flexGrow", 1);
    _$setProp(_el$10, "flexShrink", 1);
    _$insert(_el$10, description);
    _$setProp(_el$11, "wrapMode", "none");
    _$setProp(_el$11, "flexShrink", 0);
    _$insert(_el$11, elapsed);
    _$insert(_el$8, _$createComponent(Show, {
      get when() {
        return _$memo(() => !!(props.options.showSteps && !props.expanded))() && step();
      },
      get children() {
        var _el$12 = _$createElement("text");
        _$setProp(_el$12, "wrapMode", "none");
        _$setProp(_el$12, "truncate", true);
        _$setProp(_el$12, "paddingLeft", 2);
        _$insert(_el$12, () => `↳ ${step()}`);
        _$effect(_$p => _$setProp(_el$12, "fg", theme().text.muted, _$p));
        return _el$12;
      }
    }), null);
    _$insert(_el$8, _$createComponent(Show, {
      get when() {
        return props.expanded;
      },
      get children() {
        var _el$13 = _$createElement("box"),
          _el$16 = _$createElement("text");
        _$insertNode(_el$13, _el$16);
        _$setProp(_el$13, "flexDirection", "column");
        _$setProp(_el$13, "paddingLeft", 2);
        _$setProp(_el$13, "paddingBottom", 1);
        _$insert(_el$13, _$createComponent(Show, {
          get when() {
            return step();
          },
          get children() {
            var _el$14 = _$createElement("text");
            _$setProp(_el$14, "wrapMode", "none");
            _$setProp(_el$14, "truncate", true);
            _$insert(_el$14, () => `↳ ${step()}`);
            _$effect(_$p => _$setProp(_el$14, "fg", props.color, _$p));
            return _el$14;
          }
        }), _el$16);
        _$insert(_el$13, _$createComponent(Show, {
          get when() {
            return error();
          },
          get children() {
            var _el$15 = _$createElement("text");
            _$setProp(_el$15, "wrapMode", "word");
            _$insert(_el$15, error);
            _$effect(_$p => _$setProp(_el$15, "fg", theme().text.feedback.error.base, _$p));
            return _el$15;
          }
        }), _el$16);
        _$insert(_el$13, _$createComponent(Show, {
          get when() {
            return output();
          },
          get fallback() {
            return (() => {
              var _el$18 = _$createElement("text");
              _$setProp(_el$18, "wrapMode", "none");
              _$insert(_el$18, () => messages().length ? "(no text output yet)" : "loading…");
              _$effect(_$p => _$setProp(_el$18, "fg", theme().text.muted, _$p));
              return _el$18;
            })();
          },
          children: text => {
            const tail = () => tailLines(text(), props.options.outputLines);
            return [_$createComponent(Show, {
              get when() {
                return tail().clipped;
              },
              get children() {
                var _el$19 = _$createElement("text");
                _$insertNode(_el$19, _$createTextNode(`…`));
                _$setProp(_el$19, "wrapMode", "none");
                _$effect(_$p => _$setProp(_el$19, "fg", theme().text.muted, _$p));
                return _el$19;
              }
            }), (() => {
              var _el$21 = _$createElement("text");
              _$setProp(_el$21, "wrapMode", "word");
              _$insert(_el$21, () => tail().text);
              _$effect(_$p => _$setProp(_el$21, "fg", theme().text.base, _$p));
              return _el$21;
            })()];
          }
        }), _el$16);
        _$insertNode(_el$16, _$createTextNode(`open session →`));
        _$setProp(_el$16, "wrapMode", "none");
        _$setProp(_el$16, "onMouseDown", () => context.ui.router.navigate({
          type: "session",
          sessionID: id()
        }));
        _$effect(_$p => _$setProp(_el$16, "fg", theme().text.feedback.info.base, _$p));
        return _el$13;
      }
    }), null);
    _$effect(_p$ => {
      var _v$3 = props.toggle,
        _v$4 = props.color,
        _v$5 = theme().text.base,
        _v$6 = theme().text.muted,
        _v$7 = theme().text.muted;
      _v$3 !== _p$.e && (_p$.e = _$setProp(_el$9, "onMouseDown", _v$3, _p$.e));
      _v$4 !== _p$.t && (_p$.t = _$setProp(_el$0, "fg", _v$4, _p$.t));
      _v$5 !== _p$.a && (_p$.a = _$setProp(_el$1, "fg", _v$5, _p$.a));
      _v$6 !== _p$.o && (_p$.o = _$setProp(_el$10, "fg", _v$6, _p$.o));
      _v$7 !== _p$.i && (_p$.i = _$setProp(_el$11, "fg", _v$7, _p$.i));
      return _p$;
    }, {
      e: undefined,
      t: undefined,
      a: undefined,
      o: undefined,
      i: undefined
    });
    return _el$8;
  })();
}
export default Plugin.define({
  id: "agent-activity",
  setup(context) {
    const options = readOptions(context.options);
    const [view, updateView] = context.storage.memory("view", {
      initial: {
        collapsed: false,
        expanded: {}
      }
    });
    const toggle = key => updateView(draft => {
      if (key === "collapsed") draft.collapsed = !draft.collapsed;else draft.expanded[key] = !draft.expanded[key];
    });
    const currentSessionID = () => {
      const route = context.ui.router.current();
      return route.type === "session" ? route.sessionID : undefined;
    };
    const stopCreated = context.data.on("session.created", event => {
      if (!event.data.parentID) return;
      void context.data.session.sync(event.data.sessionID).catch(() => {});
    });
    context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "agent-activity.list",
        title: "Show agent activity",
        group: "Agents",
        palette: true,
        slash: {
          name: "agents"
        },
        enabled: () => currentSessionID() !== undefined,
        run: async () => {
          const sessionID = currentSessionID();
          if (!sessionID) return;
          const data = context.data;
          const root = data.session.root(sessionID);
          const children = data.session.list().filter(info => info.id !== root && info.parentID && data.session.root(info.id) === root).sort((a, b) => b.time.created - a.time.created);
          if (!children.length) {
            context.ui.toast.show({
              message: "No subagents in this session",
              variant: "info"
            });
            return;
          }
          const selected = await context.ui.dialog.select({
            title: "Agent activity",
            options: children.map(info => {
              const status = resolveStatus(info, data.session.status(info.id) === "running", (data.session.permission.list(info.id)?.length ?? 0) > 0);
              return {
                title: `${EMOJI[status]} ${info.agent ?? "agent"}  ${oneLine(info.title ?? "")}`,
                value: info.id,
                description: status,
                footer: formatDuration((status === "running" ? Date.now() : info.time.idle ?? info.time.updated) - info.time.created)
              };
            })
          });
          if (selected) context.ui.router.navigate({
            type: "session",
            sessionID: selected
          });
        }
      }, {
        id: "agent-activity.toggle",
        title: "Toggle agent activity panel",
        group: "Agents",
        palette: true,
        run: () => toggle("collapsed")
      }]
    }));
    const unslot = context.ui.slot({
      append: "sidebar.content",
      render: input => _$createComponent(AgentPanel, {
        get sessionID() {
          return input.sessionID;
        },
        options: options,
        view: view,
        toggle: toggle
      })
    });
    return () => {
      stopCreated();
      unslot();
    };
  }
});
