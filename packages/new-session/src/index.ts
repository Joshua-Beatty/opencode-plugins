import { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { existsSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

// ---------------------------------------------------------------------------
// new-session
//
// Adds a `new_session` tool: the agent names a working directory and a prompt,
// and a new kitty tab opens there running `opencode --prompt <prompt>`.
//
// Two details matter:
//
// 1. The session is created through the service API first, on the same model
//    as the calling session. The tab then runs
//    `opencode --session <id> --prompt <prompt>`, which prefills the input box,
//    and the plugin presses Enter once the TUI has drawn. The prompt is its own
//    argv entry the whole way down, so quotes, backticks, `$` and newlines
//    arrive untouched.
//
// 2. The tab runs opencode THROUGH A LOGIN + INTERACTIVE SHELL
//    (`$SHELL -ilc 'exec opencode --session "$2" --prompt "$3"' ...`). `kitten @ launch` execs
//    its command directly with kitty's GUI environment, so launching opencode
//    bare skips ~/.zprofile and ~/.zshrc entirely: no PATH additions, no mise,
//    no exported keys. Going through the shell means the rc files have finished
//    loading before opencode starts.
//
// Plugins run in the OpenCode background service, not in the TUI, so the
// service's own KITTY_LISTEN_ON can be stale (kitty restarted since). Sockets
// are therefore discovered at call time rather than trusted from the env.
// ---------------------------------------------------------------------------

interface Options {
  /** Explicit kitty socket, e.g. "unix:/tmp/kitty-socket-123". */
  socket: string | undefined
  /** Glob-free prefix used to discover sockets when the env one is dead. */
  socketPrefix: string
  /** Absolute path to `kitten`, if it is not on the service's PATH. */
  kittenBin: string | undefined
  /** Shell used to start opencode. Defaults to $SHELL, then /bin/zsh. */
  shell: string
  /** Command run inside that shell. Resolved by the shell's own PATH. */
  opencodeBin: string
  /** Model for new sessions. Unset means "same as the calling session". */
  model: ModelRef | undefined
  /** How long to wait for the TUI to draw before falling back to an API prompt. */
  attachTimeoutMs: number
  /** Whether new tabs take focus when the agent does not say. */
  focus: boolean
  /** Keep the tab open after opencode exits so its output stays readable. */
  hold: boolean
}

interface ModelRef {
  providerID: string
  id: string
  variant?: string | undefined
}

/** Parses "provider/model" or "provider/model#variant". Model ids may contain "/". */
function parseModel(value: string | undefined): ModelRef | undefined {
  if (!value) return undefined
  const [ref = "", variant] = value.split("#")
  const slash = ref.indexOf("/")
  if (slash <= 0 || slash === ref.length - 1) return undefined
  return { providerID: ref.slice(0, slash), id: ref.slice(slash + 1), ...(variant ? { variant } : {}) }
}

function resolveOptions(o: Readonly<Record<string, unknown>>): Options {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined)
  return {
    model: parseModel(str(o.model)),
    attachTimeoutMs:
      typeof o.attachTimeoutMs === "number" && o.attachTimeoutMs >= 0 ? o.attachTimeoutMs : 20_000,
    socket: str(o.socket),
    socketPrefix: str(o.socketPrefix) ?? "/tmp/kitty-socket-",
    kittenBin: str(o.kittenBin),
    shell: str(o.shell) ?? str(process.env["SHELL"]) ?? "/bin/zsh",
    opencodeBin: str(o.opencodeBin) ?? "opencode",
    focus: o.focus === true,
    hold: o.hold !== false,
  }
}

const expandHome = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p)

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

  // Fallback: `listen_on unix:/tmp/kitty-socket-{kitty_pid}` leaves one file per
  // running kitty. Newest first, so a freshly restarted kitty wins.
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

const errText = (err: unknown) => {
  const e = err as { stderr?: unknown; message?: unknown }
  const stderr = typeof e?.stderr === "string" ? e.stderr.trim() : ""
  return stderr || (typeof e?.message === "string" ? e.message : String(err))
}

const defaultTitle = (prompt: string) => {
  const line = prompt.trim().split(/\s*\n\s*/)[0] ?? ""
  const chars = Array.from(line)
  return chars.length > 40 ? chars.slice(0, 39).join("") + "…" : line || "opencode"
}

export default Plugin.define({
  id: "new-session",
  async setup(ctx) {
    const opts = resolveOptions(ctx.options)

    /** Runs `kitten @ --to <socket> <args>`, trying each binary and socket. */
    const kitten = async (args: string[]): Promise<{ stdout: string; socket: string }> => {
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

    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

    /**
     * Waits for the opencode TUI to draw in a kitty window. The marker is the
     * half-block rule under its input box, which the shell prompt never prints.
     */
    const waitForTui = async (windowId: string, socket: string): Promise<boolean> => {
      const bin = kittenCandidates(opts)
      const deadline = Date.now() + opts.attachTimeoutMs
      while (Date.now() < deadline) {
        for (const b of bin) {
          try {
            const { stdout } = await execFileAsync(
              b,
              ["@", "--to", socket, "get-text", "--match", `id:${windowId}`],
              { timeout: 5_000, maxBuffer: 4 * 1024 * 1024 },
            )
            if (stdout.includes("▀▀▀▀")) {
              // Drawn is not quite ready for input; give it a moment.
              await sleep(400)
              return true
            }
            break
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") break
          }
        }
        await sleep(300)
      }
      return false
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "new_session",
        description:
          "Delegate a task: open a new kitty terminal tab running a fresh, independent OpenCode " +
          "session in a given working directory, started with a prompt you write. Use it whenever " +
          "the user wants to delegate work, hand a task to another agent, fire something off in " +
          "the background, or start a new session, so it runs in its own tab without blocking " +
          "this one. One call per task. The new session shares NOTHING with " +
          "this one — no history, no files you have read — so the prompt must be fully " +
          "self-contained. You get no result back and cannot message it again: launch it, tell " +
          "the user which tab it is in, and move on. Do not poll or wait for it.",
        input: {
          type: "object",
          properties: {
            directory: {
              type: "string",
              description: "Absolute path of the working directory for the new session. Must already exist.",
            },
            prompt: {
              type: "string",
              description:
                "The complete first message for the new session. Include all context, paths and " +
                "acceptance criteria it needs.",
            },
            title: {
              type: "string",
              description: "Short tab title a human can recognise in the tab bar. Defaults to the start of the prompt.",
            },
            model: {
              type: "string",
              description:
                "Model for the new session, as provider/model or provider/model#variant, e.g. " +
                "'anthropic/claude-opus-5-5'. Omit to use the same model as this session, which is " +
                "the right choice unless the user asked for a different one.",
            },
            focus: {
              type: "boolean",
              description:
                `Switch the user to the new tab. Defaults to ${opts.focus}. Only set true when the ` +
                `user asked to be taken to the new session.`,
            },
          },
          required: ["directory", "prompt"],
          additionalProperties: false,
        } as const,
        async execute(input, context) {
          const raw = (input ?? {}) as { directory?: unknown
            prompt?: unknown
            title?: unknown
            model?: unknown
            focus?: unknown
          }

          if (typeof raw.prompt !== "string" || !raw.prompt.trim()) throw new Error("prompt must be a non-empty string.")
          if (typeof raw.directory !== "string" || !raw.directory.trim()) {
            throw new Error("directory must be a non-empty string.")
          }
          const prompt = raw.prompt
          const directory = expandHome(raw.directory.trim())
          if (!isAbsolute(directory)) throw new Error(`directory must be an absolute path, got: ${raw.directory}`)
          if (!existsSync(directory) || !statSync(directory).isDirectory()) {
            throw new Error(`directory does not exist or is not a directory: ${directory}`)
          }

          const title =
            typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : defaultTitle(prompt)
          const focus = typeof raw.focus === "boolean" ? raw.focus : opts.focus

          // Fail before creating anything if kitty is unreachable.
          if (socketCandidates(opts).length === 0) await kitten([])

          // The session is created through the service first so its model is
          // pinned. `opencode --prompt` in a brand-new session does not carry a
          // model, so the server falls back to a catalog default that may not
          // even be available. The model is the `model` option if set, otherwise
          // whatever the calling session uses.
          // Precedence: the agent's explicit choice, the plugin option, the caller.
          let model: ModelRef | undefined
          if (typeof raw.model === "string" && raw.model.trim()) {
            const wanted = raw.model.trim()
            model = parseModel(wanted)
            if (!model) throw new Error(`model must look like provider/model or provider/model#variant, got: ${wanted}`)
            // Reject unknown models here: otherwise the tab opens and only then
            // fails with "Model unavailable", where the calling agent cannot see it.
            const listed = await ctx.model.list({ location: { directory } }).catch(() => undefined)
            const known = ((listed?.data ?? []) as readonly { id: string; providerID: string }[]).map(
              (m) => `${m.providerID}/${m.id}`,
            )
            const ref = `${model.providerID}/${model.id}`
            if (known.length > 0 && !known.includes(ref)) {
              const needle = model.id.toLowerCase()
              const near = known.filter((k) => k.toLowerCase().includes(needle) || k.startsWith(`${model!.providerID}/`))
              throw new Error(
                `Unknown model ${ref}. ` +
                  (near.length > 0 ? `Available from that provider or similar: ${near.slice(0, 40).join(", ")}` : `Available: ${known.slice(0, 40).join(", ")}`),
              )
            }
          }
          model ??= opts.model
          if (!model) {
            const caller = await ctx.session.get({ sessionID: context.sessionID })
            model = caller.model
          }
          const session = await ctx.session.create({
            title,
            location: { directory } as never,
            ...(model ? { model: model as never } : {}),
          })

          const args = ["launch", "--type=tab", `--tab-title=${title}`, `--cwd=${directory}`]
          if (!focus) args.push("--dont-take-focus")
          if (opts.hold) args.push("--hold")
          // `--` ends kitten's option parsing. Then: shell, -ilc, script, $0, $1, $2, $3.
          // -l and -i together load the profile AND rc files before the script runs.
          // The prompt stays a separate argv entry, so it needs no quoting.
          args.push(
            "--", opts.shell, "-ilc", 'exec "$1" --session "$2" --prompt "$3"',
            opts.shell, opts.opencodeBin, session.id, prompt,
          )

          let launched: { stdout: string; socket: string }
          try {
            launched = await kitten(args)
          } catch (err) {
            throw new Error(
              `Session ${session.id} was created but NOT prompted, because its kitty tab could not be opened: ` +
                `${errText(err)} Nothing is running. Fix kitty and call new_session again.`,
            )
          }
          const { stdout, socket } = launched
          const windowId = stdout.trim()

          // The TUI has to be the one that submits. A prompt sent through the
          // service API does run, but the attached TUI is never told about it and
          // sits there blank until the session is reopened. `--prompt` with an
          // existing session only prefills the input box, so once the TUI has
          // drawn, press Enter in that window and confirm a message landed.
          let submitted = false
          if (/^\d+$/.test(windowId) && (await waitForTui(windowId, socket))) {
            for (let attempt = 0; attempt < 3 && !submitted; attempt++) {
              await kitten(["send-key", "--match", `id:${windowId}`, "enter"]).catch(() => {})
              for (let i = 0; i < 8 && !submitted; i++) {
                await sleep(250)
                submitted = (await ctx.session.context({ sessionID: session.id }).catch(() => [])).length > 0
              }
            }
          }
          // Last resort so the work still starts; the tab will need reopening.
          if (!submitted) await ctx.session.prompt({ sessionID: session.id, text: prompt })

          return {
            content:
              `Started OpenCode session ${session.id}` +
              (model ? ` on ${model.providerID}/${model.id}` : "") +
              ` and opened it in kitty tab "${title}"` +
              (windowId ? ` (kitty window id ${windowId})` : "") +
              ` in ${directory} via ${socket}. ` +
              (focus ? "The tab has focus. " : "It opened in the background. ") +
              (submitted
                ? ""
                : "The tab did not accept the prompt, so it was sent through the service instead: the " +
                  "session is running, but the tab will not show it until the session is reopened. ") +
              `It runs independently: do not wait for it or poll it. Tell the user the tab title.`,
          }
        },
      })
    })
  },
})
