import { Plugin } from "@opencode/plugin";

// The plugin is UI-only; this entry exists so OpenCode can load the package on the server side
// (e.g. when installed with `opencode plugin add`) and pick up the `./tui` export.
export default Plugin.define({
  id: "agent-activity.server",
  setup() {}
});
