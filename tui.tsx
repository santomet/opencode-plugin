import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { createSignal, For, onCleanup, Show } from "solid-js"
import { readAgyState, readCache, readState } from "./store.mjs"

// The sidebar never calls the provider APIs. The server plugin polls (rate-limit aware) and writes a shared
// cache file; this only re-reads that local file.

type Row = { label: string; used: number; resetsAt?: string }
type Entry = { id: string; name: string; rows?: Row[]; note?: string; fetchedAt?: number; error?: string; nextAllowedAt?: number }

const ORDER = ["ollama-cloud", "openai", "claude-agent", "google", "agy"]
const PER_ACCOUNT = ["claude-agent", "agy"] // one entry per account, "<id>@<name>"
const READ_MS = 5_000
const NOTICE_MS = 1_000 // a form that the plugin opens is shown through a notice, so these are read more often
const FORM_RETRY_MS = 60_000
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

function Panel(props: { sessionID?: string }) {
  const context = usePlugin()
  const load = () => {
    const { providers } = readCache() // one read per tick, not one per provider
    // Each Claude account has its own entry, "claude-agent@<name>", in place of the single Claude entry. So does
    // each agy account, "agy@<name>".
    const ids = ORDER.flatMap((id) =>
      PER_ACCOUNT.includes(id) ? Object.keys(providers).filter((key) => key === id || key.startsWith(`${id}@`)).sort() : [id],
    )
    return ids.filter((id) => providers[id]).map((id) => ({ ...providers[id], id })) as Entry[]
  }
  // The account this chat is on, so its entry can be marked: a Claude account, or an agy account when the chat
  // is with one of agy's models.
  const account = () => {
    if (!props.sessionID) return undefined
    const claude = readState().sessions[props.sessionID]?.account
    const agy = readAgyState().chats[props.sessionID]?.account
    return [claude && `claude-agent@${claude}`, agy && `agy@${agy}`].filter(Boolean).join(" ")
  }
  const [data, setData] = createSignal<Entry[]>(load())
  const [current, setCurrent] = createSignal<string | undefined>(account())
  const timer = setInterval(() => {
    setData(load())
    setCurrent(account())
  }, READ_MS)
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
              {(current() ?? "").split(" ").includes(e.id) ? "▸ " : ""}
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
    const removeSlot = context.ui.slot({
      append: "sidebar.content",
      render: (input: { sessionID?: string }) => <Panel sessionID={input.sessionID} />,
    })
    // The server part reports account changes (a chat moved to another account, a sign-in finished) as notices in
    // the shared state file. Only ones written after this TUI started are shown.
    const started = Date.now()
    const shown = new Set<string>()
    const notices = setInterval(() => {
      for (const notice of readState().notices) {
        if (notice.at < started || shown.has(notice.id)) continue
        shown.add(notice.id)
        if (notice.form) {
          // The plugin opened or closed a form in this chat. OpenCode does not tell the terminal UI (forms.ts).
          const location = context.location ?? context.data.location.default()
          context.data.session.form.invalidate(notice.form, location)
          // A reading that failed is tried again on the next tick, while the notice is recent.
          void Promise.resolve(context.data.session.form.sync(notice.form, location)).catch(() => {
            if (Date.now() - notice.at < FORM_RETRY_MS) shown.delete(notice.id)
          })
          continue
        }
        context.ui.toast.show({ title: notice.title ?? "Claude accounts", message: notice.text, variant: notice.variant, duration: 12_000 })
      }
    }, NOTICE_MS)
    return () => {
      clearInterval(notices)
      removeSlot()
    }
  },
})
