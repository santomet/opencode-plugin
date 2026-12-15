import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { createSignal, For, onCleanup, Show } from "solid-js"
import { readCache } from "./store.mjs"

// The sidebar never calls the provider APIs. The server plugin polls (rate-limit aware) and writes a shared
// cache file; this only re-reads that local file.

type Row = { label: string; used: number; resetsAt?: string }
type Entry = { name: string; rows?: Row[]; note?: string; fetchedAt?: number; error?: string; nextAllowedAt?: number }

const ORDER = ["ollama-cloud", "openai", "claude-agent", "google"]
const READ_MS = 5_000
const AGE_SHOW_MS = 2 * 60_000
const BAR = 10

const bar = (used: number) => {
  const filled = Math.round((used / 100) * BAR)
  return "█".repeat(filled) + "░".repeat(BAR - filled)
}

const until = (iso?: string) => {
  if (!iso) return ""
  const ms = Date.parse(iso) - Date.now()
  if (!Number.isFinite(ms) || ms <= 0) return ""
  const m = Math.round(ms / 60_000)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return h < 24 ? `${h}h${String(m % 60).padStart(2, "0")}` : `${Math.floor(h / 24)}d${h % 24}h`
}

const status = (e: Entry) => {
  if (e.error) {
    const wait = e.nextAllowedAt ? until(new Date(e.nextAllowedAt).toISOString()) : ""
    return `${e.error}${wait ? `, retry ${wait}` : ""}`
  }
  const age = e.fetchedAt ? Date.now() - e.fetchedAt : 0
  const parts = [e.note, age > AGE_SHOW_MS ? `${Math.round(age / 60_000)}m old` : undefined]
  return parts.filter(Boolean).join(" · ")
}

function Panel() {
  const context = usePlugin()
  const load = () => {
    const { providers } = readCache() // one read per tick, not one per provider
    return ORDER.map((id) => providers[id]).filter(Boolean) as Entry[]
  }
  const [data, setData] = createSignal<Entry[]>(load())
  const timer = setInterval(() => setData(load()), READ_MS)
  onCleanup(() => clearInterval(timer))

  // Only `text.base` is documented; other tokens fall back to it when a theme lacks them.
  const text = context.theme.text as Record<string, any>
  const token = (name: string) => text[name] ?? text.base
  const color = (used: number) => (used >= 90 ? token("error") : used >= 70 ? token("warning") : text.base)

  return (
    <box flexDirection="column" paddingTop={1}>
      <text fg={text.base}>Usage</text>
      <For each={data()}>
        {(e) => (
          <box flexDirection="column">
            <text fg={token("muted")}>
              {e.name}
              {status(e) ? ` · ${status(e)}` : ""}
            </text>
            <Show when={e.rows}>
              <For each={e.rows}>
                {(r) => (
                  <text fg={color(r.used)}>
                    {r.label.padEnd(3)} {bar(r.used)} {String(Math.round(r.used)).padStart(3)}% {until(r.resetsAt)}
                  </text>
                )}
              </For>
            </Show>
          </box>
        )}
      </For>
    </box>
  )
}

export default Plugin.define({
  id: "local.usage-panel",
  setup(context) {
    return context.ui.slot({ append: "sidebar.content", render: () => <Panel /> })
  },
})
