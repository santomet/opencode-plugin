// Provider usage fetchers. Pure network code: callers pass credentials in and decide *when* to call.
// Scheduling, caching and backoff live in poller.mjs so the APIs are hit as rarely as possible.
//
// The OpenAI and Claude endpoints are undocumented and may change; failures surface as UsageError.

const TIMEOUT_MS = 10_000

export class UsageError extends Error {
  /** @param {string} message @param {{ status?: number, retryAfterMs?: number, kind?: string }} [info] */
  constructor(message, info = {}) {
    super(message)
    this.status = info.status
    this.retryAfterMs = info.retryAfterMs
    this.kind = info.kind ?? "error" // "rate_limited" | "expired" | "error"
  }
}

function retryAfter(res) {
  const h = res.headers.get("retry-after")
  if (!h) return undefined
  const s = Number(h)
  if (Number.isFinite(s)) return s * 1000
  const d = Date.parse(h)
  return Number.isFinite(d) ? Math.max(0, d - Date.now()) : undefined
}

async function getJSON(url, headers, options = {}) {
  let res
  try {
    res = await fetch(url, { ...options, headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (e) {
    throw new UsageError(e?.name === "TimeoutError" ? "timeout" : "network error")
  }
  if (res.status === 429)
    throw new UsageError("rate limited", { status: 429, retryAfterMs: retryAfter(res), kind: "rate_limited" })
  if (res.status === 403) throw new UsageError("access denied", { status: 403, kind: "expired" })
  if (res.status === 401) throw new UsageError("token expired", { status: res.status, kind: "expired" })
  if (!res.ok) throw new UsageError(`HTTP ${res.status}`, { status: res.status })
  return res.json()
}

const clamp = (n) => Math.max(0, Math.min(100, n))
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined)

export async function fetchAntigravity({ access, project }) {
  const catalog = await getJSON("https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels", {
    Authorization: `Bearer ${access}`,
    "Content-Type": "application/json",
    "User-Agent": "antigravity/hub/2.24.0",
  }, { method: "POST", body: JSON.stringify({ project }) })

  // The backend also returns old aliases and internal completion models. Use the selectable inventory.
  const ids = new Set([
    ...(catalog.agentModelSorts ?? []).flatMap(s => (s.groups ?? []).flatMap(g => g.modelIds ?? [])),
    ...Object.values(catalog.tieredModelIds ?? {}).flat(),
  ])
  const groups = new Map()
  for (const id of ids) {
    const model = catalog.models?.[id]
    const quota = model?.quotaInfo
    if (model?.disabled || !quota) continue
    // The API omits the zero fraction on exhausted quotas, leaving only the reset time.
    const fraction = quota.remainingFraction === undefined && quota.resetTime ? 0 : num(quota.remainingFraction)
    if (fraction === undefined) continue
    const label = /^gemini-/i.test(id) ? "Gemini" : /^claude-/i.test(id) ? "Claude" : /^gpt-oss-/i.test(id) ? "GPT-OSS" : id
    const used = clamp((1 - fraction) * 100)
    if (used > (groups.get(label)?.used ?? -1)) groups.set(label, { label, used, resetsAt: quota.resetTime })
  }
  if (!groups.size) throw new UsageError("no Antigravity model quota reported")
  return { rows: [...groups.values()], note: "most used per family" }
}

/** @returns {Promise<{ rows: {label:string, used:number, resetsAt?:string}[], note?: string }>} */
export async function fetchOllama({ key }) {
  const b = await getJSON("https://ollama.com/api/balance", { Authorization: `Bearer ${key}` })
  const rows = []
  const inc = b.included ?? {}
  if (inc.session || inc.weekly) {
    if (num(inc.session?.remaining_percent) !== undefined)
      rows.push({ label: "5h", used: clamp(100 - inc.session.remaining_percent), resetsAt: inc.session.resets_at })
    if (num(inc.weekly?.remaining_percent) !== undefined)
      rows.push({ label: "7d", used: clamp(100 - inc.weekly.remaining_percent), resetsAt: inc.weekly.resets_at })
  } else if (num(inc.allowance_usd) && num(inc.balance_usd) !== undefined) {
    rows.push({ label: "month", used: clamp(100 - (inc.balance_usd / inc.allowance_usd) * 100), resetsAt: inc.period?.until })
  }
  const credit = num(b.purchased?.balance_usd)
  return { rows, note: credit ? `credits $${credit.toFixed(2)}` : undefined }
}

// Claude Team seat type by the rate-limit tier in ~/.claude/.credentials.json. Only confirmed values belong here.
// default_raven: standard seat, with or without cyber verification (checked on two accounts, 2026-11-10).
// default_claude_max_5x: premium seat. The file is written at sign-in, so a seat change shows after signing in again.
const CLAUDE_SEATS = { default_raven: "standard", default_claude_max_5x: "premium" }

function claudePlan(plan, tier) {
  if (!plan) return undefined
  const seat = CLAUDE_SEATS[tier]
  return `plan ${plan}, ${seat ? `${seat} seat` : `seat unknown (tier ${tier ?? "none"})`}`
}

export async function fetchClaude({ token, plan, tier }) {
  const u = await getJSON("https://api.anthropic.com/api/oauth/usage", {
    Authorization: `Bearer ${token}`,
    "anthropic-beta": "oauth-2025-04-20",
  })
  const rows = []
  const add = (label, w) => {
    if (num(w?.utilization) !== undefined) rows.push({ label, used: clamp(w.utilization), resetsAt: w.resets_at })
  }
  add("5h", u.five_hour)
  add("7d", u.seven_day)
  add("7d Opus", u.seven_day_opus)
  add("7d Sonnet", u.seven_day_sonnet)
  return { rows, note: claudePlan(plan, tier) }
}

export async function fetchOpenAI({ access, accountId }) {
  const u = await getJSON("https://chatgpt.com/backend-api/wham/usage", {
    Authorization: `Bearer ${access}`,
    ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
  })
  const rows = []
  const label = (w, fallback) => {
    const s = num(w?.limit_window_seconds)
    if (!s) return fallback
    return s % 86400 === 0 ? `${s / 86400}d` : `${Math.round(s / 3600)}h`
  }
  const add = (w, fallback) => {
    if (num(w?.used_percent) === undefined) return
    rows.push({
      label: label(w, fallback),
      used: clamp(w.used_percent),
      resetsAt: w.reset_at ? new Date(w.reset_at * 1000).toISOString() : undefined,
    })
  }
  add(u.rate_limit?.primary_window, "5h")
  add(u.rate_limit?.secondary_window, "7d")
  return { rows, note: u.plan_type ? `plan ${u.plan_type}` : undefined }
}
