import { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

// ---------------------------------------------------------------------------
// pr-watch
//
// 1. The agent opens a PR, calls `pr_watch`, and ends its turn.
// 2. This plugin polls GitHub through the `gh` CLI (auth = `gh auth login`).
// 3. When every check on the head commit finishes, it sends a *thin* prompt
//    back into the same session: "CI finished: PASS/FAIL, go look". The agent
//    fetches the details itself with `gh`.
// 4. ANY new comment, review, or inline comment from anyone also wakes the
//    session, as long as the comment window is open. With `ignoreSelf`, items
//    authored by the `gh`-authenticated account are skipped.
// 5. The comment window is rolling: it is `commentWindowMs` wide and restarts
//    on every push and on every comment, so an active thread keeps it open and
//    silence closes it.
// 6. The watch ends once CI has been reported for the current head commit AND
//    the comment window has closed (or after the absolute `maxWatchMs` cap).
// ---------------------------------------------------------------------------

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/

interface Subscription {
  key: string
  owner: string
  repo: string
  prNumber: number
  sessionID: string
  headSha: string
  /** Head sha we have already reported a finished CI run for. */
  ciNotifiedForSha: string | null
  /** Ids of comments/reviews already seen, so each one wakes the agent once. */
  seenIds: string[]
  /** Epoch ms. Rolling: reset on every push and every new comment. */
  commentWindowUntil: number
  /** Epoch ms the watch began, for the absolute lifetime cap. */
  startedAt: number
  /** Consecutive poll failures, used to give up on a permanently broken watch. */
  failures: number
}

interface Options {
  pollIntervalMs: number
  commentWindowMs: number
  maxWatchMs: number
  includeInlineComments: boolean
  /** Skip comments/reviews authored by the account `gh` is authenticated as. */
  ignoreSelf: boolean
  maxSubscriptions: number
  debug: boolean
}

function resolveOptions(o: Readonly<Record<string, unknown>>): Options {
  const num = (v: unknown, fallback: number, min: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= min ? v : fallback

  return {
    pollIntervalMs: num(o.pollIntervalMs, 30_000, 5_000),
    commentWindowMs: num(o.commentWindowMs, 15 * 60_000, 60_000),
    maxWatchMs: num(o.maxWatchMs, 4 * 60 * 60_000, 5 * 60_000),
    includeInlineComments: o.includeInlineComments !== false,
    ignoreSelf: o.ignoreSelf === true,
    maxSubscriptions: num(o.maxSubscriptions, 10, 1),
    debug: o.debug === true,
  }
}

/**
 * Subscriptions are held in memory only, and deliberately never persisted.
 *
 * A watch must have exactly one poller, because two pollers prompting one
 * session start two concurrent agent loops that both append to the same
 * message history. That history then ends on an assistant message and the
 * provider rejects the next request ("does not support assistant message
 * prefill").
 *
 * Nothing durable identifies a single owner. The OpenCode 2 service loads one
 * plugin instance per location, and plugin storage is shared by all of them,
 * so a persisted subscription would be adopted by every instance.
 *
 * Keeping state in memory makes the owner exact by construction: a watch lives
 * only in the plugin instance whose `pr_watch` call created it. The cost is
 * that a watch does not survive a service restart, which is fine — the agent's
 * turn has already ended and the user can call `pr_watch` again. Persisting
 * this safely would need a heartbeat lease with atomic compare-and-swap; do
 * not add a plain state file back.
 */
export default Plugin.define({
  id: "pr-watch",
  async setup(ctx) {
    const opts = resolveOptions(ctx.options)
    const subscriptions = new Map<string, Subscription>()

    // Silent by default. Plugin console output surfaces in the opencode UI, and a
    // background poller has no business writing there — the only thing that should
    // reach the user is a wake, and wakes are limited to real PR events. Set
    // `debug: true` in the plugin options to turn this back on.
    const log = (...args: unknown[]) => {
      if (opts.debug) console.error("[pr-watch]", ...args)
    }

    // -- gh CLI --------------------------------------------------------------
    type GhResult = { ok: true; stdout: string } | { ok: false; stdout: string; stderr: string }

    const gh = async (args: string[]): Promise<GhResult> => {
      try {
        const { stdout } = await execFileAsync("gh", args, {
          maxBuffer: 16 * 1024 * 1024,
          timeout: 60_000,
        })
        return { ok: true, stdout }
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string }
        // `gh pr checks` exits non-zero when checks are pending or failing but
        // still prints valid JSON, so a non-empty stdout is a usable result.
        const stdout = typeof e.stdout === "string" ? e.stdout : ""
        const stderr = typeof e.stderr === "string" ? e.stderr : (e.message ?? "")
        if (stdout.trim()) return { ok: true, stdout }
        return { ok: false, stdout, stderr }
      }
    }

    const ghJson = async <T>(args: string[]): Promise<T> => {
      const res = await gh(args)
      if (!res.ok) throw new Error(`gh ${args.join(" ")} failed: ${res.stderr.trim()}`)
      return JSON.parse(res.stdout) as T
    }

    // -- waking the session --------------------------------------------------
    /**
     * Returns false when the wake could not be delivered, so it is retried.
     *
     * `delivery: "queue"` lets the session inbox serialize the wake behind any
     * running turn, so a busy session never gets a second concurrent agent loop.
     */
    const wake = async (sub: Subscription, text: string): Promise<boolean> => {
      try {
        await ctx.session.prompt({ sessionID: sub.sessionID, text, delivery: "queue" })
        return true
      } catch (err) {
        log("could not prompt session", sub.sessionID, err)
        return false
      }
    }

    // -- polling -------------------------------------------------------------
    interface PrView {
      state: string
      headRefOid: string
      comments?: {
        id?: string
        url?: string
        author?: { login?: string }
      }[]
      reviews?: {
        id?: string
        url?: string
        author?: { login?: string }
        state?: string
      }[]
    }

    interface Activity {
      id: string
      author: string
      kind: string
    }

    /**
     * Login of the account `gh` is authenticated as, lowercased. Only a
     * successful lookup is cached, so a transient failure is retried on the
     * next poll. Until it resolves nothing is filtered: a spurious wake is
     * better than a dropped comment.
     */
    let selfLogin: string | null = null
    const getSelfLogin = async (): Promise<string | null> => {
      if (selfLogin) return selfLogin
      const res = await gh(["api", "user", "--jq", ".login"])
      const login = res.ok ? res.stdout.trim().toLowerCase() : ""
      if (!login) {
        log("could not resolve the authenticated gh user:", res.ok ? "empty login" : res.stderr.trim())
        return null
      }
      selfLogin = login
      return login
    }

    /**
     * Every comment-like item on the PR.
     *
     * By default this does NOT filter by author. The agent runs on the human's
     * own `gh` credentials, so "the authenticated user" and "the reviewer" are
     * the same GitHub identity — filtering self-authored comments drops every
     * comment the PR author leaves, as well as the agent's own. Runaway
     * self-replies are prevented by `seenIds` dedup instead, which costs at
     * most one extra wake. `ignoreSelf: true` opts into that filter.
     */
    const collectActivity = async (
      prNumber: number,
      pr: PrView,
      slug: string,
    ): Promise<Activity[]> => {
      const items: Activity[] = []

      for (const c of pr.comments ?? []) {
        items.push({ id: String(c.id ?? c.url), author: c.author?.login ?? "", kind: "comment" })
      }

      for (const r of pr.reviews ?? []) {
        // Bots and humans leave PENDING reviews while still drafting them.
        if (r.state === "PENDING") continue
        items.push({ id: String(r.id ?? r.url), author: r.author?.login ?? "", kind: "review" })
      }

      if (opts.includeInlineComments) {
        try {
          // `--paginate --slurp` yields an array of pages, so flatten it.
          // `--slurp` cannot be combined with `--jq`, hence the manual reshape.
          const pages = await ghJson<{ id: number; user?: { login?: string } }[][]>([
            "api",
            `repos/${slug}/pulls/${prNumber}/comments?per_page=100`,
            "--paginate",
            "--slurp",
          ])
          for (const c of pages.flat()) {
            if (typeof c?.id !== "number") continue
            items.push({
              id: `inline:${c.id}`,
              author: c.user?.login ?? "",
              kind: "inline comment",
            })
          }
        } catch (err) {
          log("inline comment fetch failed:", err)
        }
      }

      if (!opts.ignoreSelf) return items
      const self = await getSelfLogin()
      return self ? items.filter((i) => i.author.toLowerCase() !== self) : items
    }

    const pollOne = async (sub: Subscription): Promise<boolean> => {
      const slug = `${sub.owner}/${sub.repo}`
      const now = Date.now()

      // Silent drop: the agent is only ever woken for CI results and comments,
      // never to be told that nothing happened.
      if (now - sub.startedAt > opts.maxWatchMs) {
        log(`${sub.key}: hit the ${opts.maxWatchMs}ms limit, dropping`)
        return true
      }

      const pr = await ghJson<PrView>([
        "pr", "view", String(sub.prNumber),
        "--repo", slug,
        "--json", "state,headRefOid,comments,reviews",
      ])

      if (pr.state !== "OPEN") {
        log(`${sub.key}: PR is ${pr.state}, dropping`)
        return true
      }

      // A push resets CI reporting and reopens the comment window.
      if (pr.headRefOid && pr.headRefOid !== sub.headSha) {
        sub.headSha = pr.headRefOid
        sub.ciNotifiedForSha = null
        sub.commentWindowUntil = now + opts.commentWindowMs
      }

      // ---- CI: report once per head sha, only once everything has settled ----
      if (sub.ciNotifiedForSha !== sub.headSha) {
        const res = await gh([
          "pr", "checks", String(sub.prNumber),
          "--repo", slug,
          "--json", "name,bucket,link",
        ])

        if (!res.ok) {
          // gh exits non-zero with an empty stdout when a PR has no checks at all.
          // Nothing happened, so do not wake the agent — just stop waiting on CI
          // and let the comment window carry the watch.
          if (/no checks reported/i.test(res.stderr)) {
            log(`${sub.key}: no CI checks configured, watching comments only`)
            sub.ciNotifiedForSha = sub.headSha
          } else {
            throw new Error(`gh pr checks failed: ${res.stderr.trim()}`)
          }
        } else {
          const checks = JSON.parse(res.stdout) as Check[]
          const settled = checks.length > 0 && !checks.some((c) => c.bucket === "pending")
          if (settled) {
            const bad = checks.filter((c) => c.bucket === "fail" || c.bucket === "cancel")
            const text = bad.length > 0
              ? ciFailMessage(sub, slug, checks, bad)
              : ciPassMessage(sub, slug, checks)
            if (await wake(sub, text)) sub.ciNotifiedForSha = sub.headSha
          }
        }
      }

      // ---- New comments, while the rolling window is open ---------------------
      if (Date.now() <= sub.commentWindowUntil) {
        const seen = new Set(sub.seenIds)
        const fresh = (await collectActivity(sub.prNumber, pr, slug)).filter((i) => !seen.has(i.id))
        if (fresh.length > 0) {
          const who = [...new Set(fresh.map((i) => i.author))].join(", ")
          const kinds = [...new Set(fresh.map((i) => i.kind))].join(" + ")
          if (await wake(sub, commentMessage(sub, slug, fresh.length, kinds, who))) {
            sub.seenIds.push(...fresh.map((i) => i.id))
            // Keep the list bounded on long-lived, chatty PRs.
            if (sub.seenIds.length > 500) sub.seenIds = sub.seenIds.slice(-500)
            // Rolling window: activity keeps it open, silence closes it.
            sub.commentWindowUntil = Date.now() + opts.commentWindowMs
          }
        }
      }

      // Done once CI is reported for the current head AND the window has closed.
      return sub.ciNotifiedForSha === sub.headSha && Date.now() > sub.commentWindowUntil
    }

    // -- notification copy ---------------------------------------------------
    type Check = { name: string; bucket: string; link?: string }

    const tally = (checks: Check[]) => {
      const counts = new Map<string, number>()
      for (const c of checks) counts.set(c.bucket, (counts.get(c.bucket) ?? 0) + 1)
      return [...counts].map(([bucket, n]) => `${n} ${bucket}`).join(", ")
    }

    const ciFailMessage = (sub: Subscription, slug: string, checks: Check[], bad: Check[]) =>
      `[pr-watch] CI finished on PR #${sub.prNumber} (${slug}) at ${sub.headSha.slice(0, 7)}: FAIL ` +
      `(${tally(checks)}). Failing: ${bad.map((c) => c.name).join(", ")}. ` +
      `Investigate yourself: \`gh pr checks ${sub.prNumber} --repo ${slug}\`, then ` +
      `\`gh run view <run-id> --log-failed --repo ${slug}\`. ` +
      `Diagnose, fix, and push to the PR branch — the watch is still active and will re-report.`

    const ciPassMessage = (sub: Subscription, slug: string, checks: Check[]) =>
      `[pr-watch] CI finished on PR #${sub.prNumber} (${slug}) at ${sub.headSha.slice(0, 7)}: PASS ` +
      `(${tally(checks)}). Nothing failed. No action needed unless a comment needs a response.`

    const commentMessage = (
      sub: Subscription,
      slug: string,
      count: number,
      kinds: string,
      who: string,
    ) =>
      `[pr-watch] ${count} new ${kinds} on PR #${sub.prNumber} (${slug}) from ${who}. ` +
      `Read it with \`gh pr view ${sub.prNumber} --repo ${slug} --comments\` and ` +
      `\`gh api repos/${slug}/pulls/${sub.prNumber}/comments\` for inline comments, ` +
      `then address anything actionable and push. Ignore anything that is not actionable.`

    // -- tick loop -----------------------------------------------------------
    let ticking = false
    const tick = async () => {
      if (ticking || subscriptions.size === 0) return
      ticking = true
      try {
        for (const [key, sub] of [...subscriptions]) {
          let drop = false
          try {
            drop = await pollOne(sub)
            sub.failures = 0
          } catch (err) {
            sub.failures += 1
            log(`poll failed for ${key} (${sub.failures}/5):`, err)
            // Silent drop: a broken watch is not a PR event, so it does not
            // justify taking over the session. It is logged instead.
            if (sub.failures >= 5) drop = true
          }
          if (drop) subscriptions.delete(key)
        }
      } finally {
        ticking = false
      }
    }

    const timer = setInterval(() => void tick(), opts.pollIntervalMs)
    // Never keep the opencode service alive purely because of this poller.
    ;(timer as unknown as { unref?: () => void }).unref?.()

    // -- tools ---------------------------------------------------------------
    const prInput = {
      type: "object",
      properties: {
        owner: { type: "string", description: "Repository owner or organization, e.g. 'cli'" },
        repo: { type: "string", description: "Repository name, e.g. 'cli'" },
        prNumber: { type: "integer", minimum: 1, description: "Pull request number" },
      },
      required: ["owner", "repo", "prNumber"],
      additionalProperties: false,
    } as const

    const parsePr = (input: unknown) => {
      const { owner, repo, prNumber } = (input ?? {}) as { owner?: unknown; repo?: unknown; prNumber?: unknown }
      if (typeof owner !== "string" || !OWNER_RE.test(owner)) throw new Error(`Invalid owner: ${String(owner)}`)
      if (typeof repo !== "string" || !REPO_RE.test(repo)) throw new Error(`Invalid repo: ${String(repo)}`)
      if (typeof prNumber !== "number" || !Number.isInteger(prNumber) || prNumber < 1) {
        throw new Error(`Invalid prNumber: ${String(prNumber)}`)
      }
      return { owner, repo, prNumber, key: `${owner}/${repo}#${prNumber}` }
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "pr_watch",
        description:
          "Subscribe the current session to a GitHub pull request. Call this right after opening " +
          "or pushing to a PR, then END YOUR TURN. You will be woken in this session when CI " +
          "finishes (a short pass/fail message — fetch the details yourself with the gh CLI) and " +
          (opts.ignoreSelf
            ? "whenever anyone other than the authenticated gh user comments on or reviews the PR."
            : "whenever anyone comments on or reviews the PR."),
        input: prInput,
        async execute(input, context) {
          const { owner, repo, prNumber, key } = parsePr(input)
          if (!subscriptions.has(key) && subscriptions.size >= opts.maxSubscriptions) {
            throw new Error(`pr-watch is already tracking ${opts.maxSubscriptions} PRs. Use pr_unwatch first.`)
          }

          const slug = `${owner}/${repo}`
          const pr = await ghJson<PrView>([
            "pr", "view", String(prNumber),
            "--repo", slug,
            "--json", "state,headRefOid,comments,reviews",
          ])
          if (pr.state !== "OPEN") {
            throw new Error(`PR ${key} is ${pr.state}, not open. Nothing to watch.`)
          }

          const now = Date.now()
          // Seed with existing activity so only NEW comments wake the agent.
          const existing = await collectActivity(prNumber, pr, slug)

          subscriptions.set(key, {
            key,
            owner,
            repo,
            prNumber,
            sessionID: context.sessionID,
            headSha: pr.headRefOid,
            ciNotifiedForSha: null,
            seenIds: existing.map((i) => i.id),
            commentWindowUntil: now + opts.commentWindowMs,
            startedAt: now,
            failures: 0,
          })

          return {
            content:
              `Watching ${key} at ${pr.headRefOid.slice(0, 7)}, polling every ` +
              `${Math.round(opts.pollIntervalMs / 1000)}s.\n` +
              `You will be woken in this session when CI finishes, and on any new comment or ` +
              `review from ${opts.ignoreSelf ? "anyone but the authenticated gh user" : "anyone"} ` +
              `(${existing.length} existing item(s) ignored).\n` +
              `The comment window is ${Math.round(opts.commentWindowMs / 60_000)} min and restarts ` +
              `on every push and every comment; the watch ends once CI has been reported and the ` +
              `window goes quiet.\n` +
              `END YOUR TURN NOW — do not poll the PR yourself.`,
          }
        },
      })

      editor.add({
        name: "pr_unwatch",
        description: "Stop watching a GitHub pull request previously subscribed with pr_watch.",
        input: prInput,
        async execute(input) {
          const { key } = parsePr(input)
          const existed = subscriptions.delete(key)
          return { content: existed ? `Stopped watching ${key}.` : `Was not watching ${key}.` }
        },
      })

      editor.add({
        name: "pr_watch_list",
        description: "List the GitHub pull requests pr-watch is currently tracking.",
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute() {
          if (subscriptions.size === 0) return { content: "Not watching any pull requests." }
          const now = Date.now()
          return {
            content: [...subscriptions.values()]
              .map((s) => {
                const left = Math.max(0, Math.round((s.commentWindowUntil - now) / 60_000))
                return (
                  `${s.key} @ ${s.headSha.slice(0, 7)} — ` +
                  `CI ${s.ciNotifiedForSha === s.headSha ? "reported" : "pending"}, ` +
                  `comment window ${left > 0 ? `open ${left} more min` : "closed"}`
                )
              })
              .join("\n"),
          }
        },
      })
    })

    return () => clearInterval(timer)
  },
})
