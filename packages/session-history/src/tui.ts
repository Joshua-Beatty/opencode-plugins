import { Plugin } from "@opencode/plugin/tui"
import { SessionHistory } from "./rpc.js"

// ---------------------------------------------------------------------------
// session-history, terminal part
//
// The `session_open` tool runs in the background service, which every terminal
// client shares. When it asks to replace the current session, each client gets
// the request; only the one whose screen shows the session that asked (or one
// of its subagents) navigates, then acks so the tool knows it happened.
// ---------------------------------------------------------------------------

export default Plugin.define({
  id: "session-history",
  setup(ctx) {
    return ctx.data.on("rpc.session-history.open", (event) => {
      const { requestID, sessionID, from } = event.data as { requestID: string; sessionID: string; from: string }
      const route = ctx.ui.router.current()
      if (route.type !== "session" || ctx.data.session.root(route.sessionID) !== from) return

      if (!ctx.ui.tabs.enabled() || !ctx.ui.tabs.focus(sessionID)) {
        ctx.ui.router.navigate({ type: "session", sessionID })
      }
      void ctx.client
        .rpc(SessionHistory)
        .ack({ requestID })
        .catch(() => {})
    })
  },
})
