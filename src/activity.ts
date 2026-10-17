import type { SessionInfo, SessionMessageInfo } from "@opencode/client"

export type AgentStatus = "running" | "waiting" | "succeeded" | "failed" | "interrupted" | "idle"

type Assistant = Extract<SessionMessageInfo, { type: "assistant" }>
type JsonRecord = Record<string, unknown>

const INPUT_KEYS = ["description", "filePath", "path", "pattern", "command", "query", "url", "name", "prompt"]

export function lastAssistant(messages: readonly SessionMessageInfo[]): Assistant | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message?.type === "assistant") return message
  }
  return undefined
}

export function firstUserText(messages: readonly SessionMessageInfo[]): string | undefined {
  for (const message of messages) {
    if (message.type === "user" && message.text.trim()) return message.text
  }
  return undefined
}

export function summarizeInput(input: unknown): string {
  if (!input || typeof input !== "object") return ""
  const record = input as JsonRecord
  for (const key of INPUT_KEYS) {
    const value = record[key]
    if (typeof value === "string" && value.trim()) return oneLine(value)
  }
  return ""
}

/** The step the agent is currently on: an in-flight tool call, or the tail of its latest text. */
export function currentStep(messages: readonly SessionMessageInfo[]): string | undefined {
  const assistant = lastAssistant(messages)
  if (!assistant) return undefined
  for (let i = assistant.content.length - 1; i >= 0; i--) {
    const part = assistant.content[i]
    if (!part) continue
    if (part.type === "tool") {
      const detail = part.state.status === "streaming" ? "" : summarizeInput(part.state.input)
      const prefix = part.state.status === "running" || part.state.status === "streaming" ? "" : "done "
      return `${prefix}${part.name}${detail ? ` ${detail}` : ""}`
    }
    if (part.type === "reasoning") return "thinking…"
    if (part.type === "text" && part.text.trim()) return lastLine(part.text)
  }
  return undefined
}

/** Text the agent has produced in its latest response (partial while running, final once done). */
export function latestOutput(messages: readonly SessionMessageInfo[]): string | undefined {
  const assistant = lastAssistant(messages)
  if (!assistant) return undefined
  const text = assistant.content
    .filter((part): part is Extract<Assistant["content"][number], { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim()
  return text || undefined
}

export function latestError(messages: readonly SessionMessageInfo[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message?.type !== "assistant") continue
    if (message.error?.message) return message.error.message
    for (let j = message.content.length - 1; j >= 0; j--) {
      const part = message.content[j]
      if (part?.type === "tool" && part.state.status === "error") return `${part.name}: ${part.state.error.message}`
    }
  }
  return undefined
}

export function resolveStatus(info: SessionInfo, running: boolean, waiting: boolean): AgentStatus {
  if (waiting) return "waiting"
  if (running) return "running"
  if (info.outcome) return info.outcome
  return "idle"
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours) return `${hours}h${minutes.toString().padStart(2, "0")}m`
  if (minutes) return `${minutes}m${seconds.toString().padStart(2, "0")}s`
  return `${seconds}s`
}

export function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

export function lastLine(value: string): string {
  const lines = value.split("\n").map((line) => line.trim()).filter(Boolean)
  return lines[lines.length - 1] ?? ""
}

export function tailLines(value: string, count: number): { text: string; clipped: boolean } {
  const lines = value.trimEnd().split("\n")
  if (lines.length <= count) return { text: lines.join("\n"), clipped: false }
  return { text: lines.slice(-count).join("\n"), clipped: true }
}
