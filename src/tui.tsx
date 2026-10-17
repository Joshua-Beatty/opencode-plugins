import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { SessionInfo } from "@opencode/client"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import {
  type AgentStatus,
  currentStep,
  firstUserText,
  formatDuration,
  latestError,
  latestOutput,
  oneLine,
  resolveStatus,
  tailLines,
} from "./activity"

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
const ICONS: Record<AgentStatus, string> = {
  running: "",
  waiting: "◆",
  succeeded: "✓",
  failed: "✗",
  interrupted: "■",
  idle: "○",
}
const EMOJI: Record<AgentStatus, string> = {
  running: "🟡",
  waiting: "🟠",
  succeeded: "✅",
  failed: "❌",
  interrupted: "⏹️",
  idle: "⚪",
}

type Options = {
  icons: "glyph" | "emoji"
  maxItems: number
  outputLines: number
  showSteps: boolean
  hideWhenEmpty: boolean
}

type ViewState = {
  collapsed: boolean
  expanded: Record<string, boolean>
}

type Agent = {
  info: SessionInfo
  status: AgentStatus
}

function readOptions(raw: Readonly<Record<string, any>>): Options {
  return {
    icons: raw.icons === "emoji" ? "emoji" : "glyph",
    maxItems: typeof raw.maxItems === "number" && raw.maxItems > 0 ? raw.maxItems : 8,
    outputLines: typeof raw.outputLines === "number" && raw.outputLines > 0 ? raw.outputLines : 8,
    showSteps: raw.showSteps !== false,
    hideWhenEmpty: raw.hideWhenEmpty !== false,
  }
}

function useAgents(sessionID: () => string) {
  const context = usePlugin()
  const data = context.data
  const rootID = createMemo(() => data.session.root(sessionID()))

  createEffect(() => {
    const id = rootID()
    // `children` is supported by the runtime store but not yet surfaced in the plugin typings.
    const sync = data.session.sync as (sessionID: string, options?: { children?: boolean }) => Promise<void>
    void sync(id, { children: true }).catch(() => {})
  })

  return createMemo<Agent[]>(() => {
    const root = rootID()
    return data.session
      .list()
      .filter((info) => info.id !== root && info.parentID && data.session.root(info.id) === root)
      .sort((a, b) => a.time.created - b.time.created)
      .map((info) => {
        const running = data.session.status(info.id) === "running"
        const waiting = (data.session.permission.list(info.id)?.length ?? 0) > 0
        return { info, status: resolveStatus(info, running, waiting) }
      })
  })
}

function AgentPanel(props: { sessionID: string; options: Options; view: ViewState; toggle: (key: string) => void }) {
  const context = usePlugin()
  const theme = () => context.theme
  const agents = useAgents(() => props.sessionID)
  const [now, setNow] = createSignal(Date.now())
  const [frame, setFrame] = createSignal(0)
  const requested = new Set<string>()

  const active = createMemo(() => agents().some((agent) => agent.status === "running" || agent.status === "waiting"))

  createEffect(() => {
    if (!active()) return
    const timer = setInterval(() => {
      setFrame((value) => (value + 1) % SPINNER.length)
      setNow(Date.now())
    }, 120)
    onCleanup(() => clearInterval(timer))
  })

  createEffect(() => {
    for (const agent of agents()) {
      const wanted = agent.status === "running" || agent.status === "waiting" || props.view.expanded[agent.info.id]
      if (!wanted || requested.has(agent.info.id)) continue
      requested.add(agent.info.id)
      void context.data.session.message.sync(agent.info.id).catch(() => requested.delete(agent.info.id))
    }
  })

  const counts = createMemo(() => {
    const result = { running: 0, done: 0, failed: 0 }
    for (const agent of agents()) {
      if (agent.status === "running" || agent.status === "waiting") result.running++
      else if (agent.status === "failed") result.failed++
      else result.done++
    }
    return result
  })

  const visible = createMemo(() => agents().slice(-props.options.maxItems))
  const hidden = createMemo(() => agents().length - visible().length)

  const color = (status: AgentStatus) => {
    const feedback = theme().text.feedback
    if (status === "running") return feedback.warning.base
    if (status === "waiting") return feedback.info.base
    if (status === "succeeded") return feedback.success.base
    if (status === "failed") return feedback.error.base
    return theme().text.muted
  }

  const icon = (status: AgentStatus) => {
    if (props.options.icons === "emoji") return EMOJI[status]
    return status === "running" ? SPINNER[frame()]! : ICONS[status]
  }

  return (
    <Show when={!props.options.hideWhenEmpty || agents().length > 0}>
      <box flexDirection="column" paddingTop={1}>
        <box flexDirection="row" gap={1} onMouseDown={() => props.toggle("collapsed")}>
          <text fg={theme().text.base} wrapMode="none">
            <b>{props.view.collapsed ? "▸" : "▾"} Agents</b>
          </text>
          <text fg={theme().text.muted} wrapMode="none" truncate>
            {[
              counts().running ? `${counts().running} running` : "",
              counts().done ? `${counts().done} done` : "",
              counts().failed ? `${counts().failed} failed` : "",
            ]
              .filter(Boolean)
              .join(" · ") || "none"}
          </text>
        </box>
        <Show when={!props.view.collapsed}>
          <Show when={hidden() > 0}>
            <text fg={theme().text.muted} wrapMode="none" onMouseDown={() => context.keymap.dispatch("agent-activity.list")}>
              {`  … ${hidden()} earlier (/agents)`}
            </text>
          </Show>
          <For each={visible()}>
            {(agent) => (
              <AgentRow
                agent={agent}
                options={props.options}
                expanded={!!props.view.expanded[agent.info.id]}
                toggle={() => props.toggle(agent.info.id)}
                icon={icon(agent.status)}
                color={color(agent.status)}
                now={now()}
              />
            )}
          </For>
        </Show>
      </box>
    </Show>
  )
}

function AgentRow(props: {
  agent: Agent
  options: Options
  expanded: boolean
  toggle: () => void
  icon: string
  color: ReturnType<typeof usePlugin>["theme"]["text"]["base"]
  now: number
}) {
  const context = usePlugin()
  const theme = () => context.theme
  const id = () => props.agent.info.id
  const messages = createMemo(() => context.data.session.message.list(id()))
  const live = () => props.agent.status === "running" || props.agent.status === "waiting"

  const description = createMemo(() => {
    const title = props.agent.info.title?.trim()
    if (title) return oneLine(title)
    const prompt = firstUserText(messages())
    return prompt ? oneLine(prompt) : "(no description)"
  })

  const elapsed = createMemo(() => {
    const info = props.agent.info
    const end = live() ? props.now : (info.time.idle ?? info.time.updated)
    return formatDuration(end - info.time.created)
  })

  const step = createMemo(() => (live() ? currentStep(messages()) : undefined))
  const output = createMemo(() => latestOutput(messages()))
  const error = createMemo(() => (props.agent.status === "failed" ? latestError(messages()) : undefined))

  return (
    <box flexDirection="column">
      <box flexDirection="row" gap={1} onMouseDown={props.toggle}>
        <text fg={props.color} wrapMode="none">
          {props.icon}
        </text>
        <text fg={theme().text.base} wrapMode="none" flexShrink={0}>
          {props.agent.info.agent ?? "agent"}
        </text>
        <text fg={theme().text.muted} wrapMode="none" truncate flexGrow={1} flexShrink={1}>
          {description()}
        </text>
        <text fg={theme().text.muted} wrapMode="none" flexShrink={0}>
          {elapsed()}
        </text>
      </box>
      <Show when={props.options.showSteps && !props.expanded && step()}>
        <text fg={theme().text.muted} wrapMode="none" truncate paddingLeft={2}>
          {`↳ ${step()}`}
        </text>
      </Show>
      <Show when={props.expanded}>
        <box flexDirection="column" paddingLeft={2} paddingBottom={1}>
          <Show when={step()}>
            <text fg={props.color} wrapMode="none" truncate>
              {`↳ ${step()}`}
            </text>
          </Show>
          <Show when={error()}>
            <text fg={theme().text.feedback.error.base} wrapMode="word">
              {error()}
            </text>
          </Show>
          <Show
            when={output()}
            fallback={
              <text fg={theme().text.muted} wrapMode="none">
                {messages().length ? "(no text output yet)" : "loading…"}
              </text>
            }
          >
            {(text) => {
              const tail = () => tailLines(text(), props.options.outputLines)
              return (
                <>
                  <Show when={tail().clipped}>
                    <text fg={theme().text.muted} wrapMode="none">
                      …
                    </text>
                  </Show>
                  <text fg={theme().text.base} wrapMode="word">
                    {tail().text}
                  </text>
                </>
              )
            }}
          </Show>
          <text
            fg={theme().text.feedback.info.base}
            wrapMode="none"
            onMouseDown={() => context.ui.router.navigate({ type: "session", sessionID: id() })}
          >
            open session →
          </text>
        </box>
      </Show>
    </box>
  )
}

export default Plugin.define({
  id: "agent-activity",
  setup(context) {
    const options = readOptions(context.options)
    const [view, updateView] = context.storage.memory<ViewState>("view", {
      initial: { collapsed: false, expanded: {} },
    })

    const toggle = (key: string) =>
      updateView((draft) => {
        if (key === "collapsed") draft.collapsed = !draft.collapsed
        else draft.expanded[key] = !draft.expanded[key]
      })

    const currentSessionID = () => {
      const route = context.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }

    const stopCreated = context.data.on("session.created", (event) => {
      if (!event.data.parentID) return
      void context.data.session.sync(event.data.sessionID).catch(() => {})
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "agent-activity.list",
          title: "Show agent activity",
          group: "Agents",
          palette: true,
          slash: { name: "agents" },
          enabled: () => currentSessionID() !== undefined,
          run: async () => {
            const sessionID = currentSessionID()
            if (!sessionID) return
            const data = context.data
            const root = data.session.root(sessionID)
            const children = data.session
              .list()
              .filter((info) => info.id !== root && info.parentID && data.session.root(info.id) === root)
              .sort((a, b) => b.time.created - a.time.created)
            if (!children.length) {
              context.ui.toast.show({ message: "No subagents in this session", variant: "info" })
              return
            }
            const selected = await context.ui.dialog.select({
              title: "Agent activity",
              options: children.map((info) => {
                const status = resolveStatus(
                  info,
                  data.session.status(info.id) === "running",
                  (data.session.permission.list(info.id)?.length ?? 0) > 0,
                )
                return {
                  title: `${EMOJI[status]} ${info.agent ?? "agent"}  ${oneLine(info.title ?? "")}`,
                  value: info.id,
                  description: status,
                  footer: formatDuration((status === "running" ? Date.now() : (info.time.idle ?? info.time.updated)) - info.time.created),
                }
              }),
            })
            if (selected) context.ui.router.navigate({ type: "session", sessionID: selected })
          },
        },
        {
          id: "agent-activity.toggle",
          title: "Toggle agent activity panel",
          group: "Agents",
          palette: true,
          run: () => toggle("collapsed"),
        },
      ],
    }))

    const unslot = context.ui.slot({
      append: "sidebar.content",
      render: (input) => <AgentPanel sessionID={input.sessionID} options={options} view={view} toggle={toggle} />,
    })

    return () => {
      stopCreated()
      unslot()
    }
  },
})
