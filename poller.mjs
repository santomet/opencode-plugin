// Rate-limit-friendly scheduler around the usage fetchers.
//
// Rules that keep the providers (Ollama: 10 req/min per user, Claude: strict) happy while staying fresh:
//   - Only the server plugin polls, so any number of TUIs/sessions share one poller.
//   - Usage only changes when models run, so freshness follows activity:
//       * while any session is executing: refresh every `activeMs`
//       * shortly after a turn ends (debounced): refresh, since that is when numbers just moved
//       * otherwise: slow `idleMs` polling, which pauses after IDLE_MS without any activity
//   - A provider is never fetched more often than that, re-checked against the shared cache file
//     so a second OpenCode server cannot double the traffic.
//   - 429s honour Retry-After and back off exponentially; backoff is persisted so restarts do not retry early.
//   - On any failure the last good numbers are kept (marked stale) instead of being dropped.

import { listAccounts } from "./accounts.mjs"
import { agyUsed, fetchAgyUsage, listAgyAccounts } from "./agy.mjs"
import { hasReset, readAgyState, readCache, readState, tryLock, writeCache } from "./store.mjs"
import { fetchAntigravity, fetchClaude, fetchOllama, fetchOpenAI, UsageError } from "./usage.mjs"

const MIN = 60_000
export const IDLE_MS = 60 * MIN
const TICK_MS = 30_000
const FORCE_MIN_AGE_MS = 2 * MIN // a model asking for "fresh" data still cannot beat this
const TURN_END_DEBOUNCE_MS = 15_000 // let a burst of finishing turns (e.g. subagents) settle into one refresh
const RUNNING_TTL_MS = 30 * MIN // forget a "running" session whose end event never arrived

export const PROVIDERS = {
  // activeMs: minimum gap while sessions run or just finished; idleMs: gap when nothing is happening.
  // Ollama allows 10 requests/minute per user, so 90s is far below its limit; Claude's endpoint is stricter.
  "ollama-cloud": { name: "Ollama Cloud", activeMs: 90_000, idleMs: 10 * MIN, fetch: fetchOllama },
  openai: { name: "OpenAI", activeMs: 90_000, idleMs: 10 * MIN, fetch: fetchOpenAI },
  "claude-agent": { name: "Claude", activeMs: 3 * MIN, idleMs: 15 * MIN, fetch: fetchClaude },
  google: { name: "Google (Antigravity)", activeMs: 5 * MIN, idleMs: 15 * MIN, fetch: fetchAntigravity },
}

// agy usage only moves when agy runs, and asking starts agy for some ten seconds. So it is read rarely, and the
// `agy` tool asks for a fresh reading after each task (index.ts).
// `lockMs`: asking can take a minute, so another server must not take the fetch over as early as usual.
const AGY = { activeMs: 30 * MIN, idleMs: 30 * MIN, lockMs: 2 * MIN, fetch: fetchAgyUsage }

/**
 * The providers to poll right now. Each Claude account (accounts.mjs) is polled on its own, as
 * "claude-agent@<name>", in place of the single Claude entry. Each agy account (agy.mjs) is added as "agy@<name>".
 */
export function providers() {
  const accounts = listAccounts()
  const out = {}
  for (const [id, def] of Object.entries(PROVIDERS)) {
    if (id !== "claude-agent" || !accounts.length) out[id] = def
    else for (const a of accounts) out[`${id}@${a.name}`] = { ...def, name: `Claude · ${a.name}`, account: a.name }
  }
  for (const a of listAgyAccounts()) out[`agy@${a.name}`] = { ...AGY, name: `agy · ${a.name}`, agy: a.name }
  return out
}

/** Drops cached entries of providers that are gone, such as a removed Claude account, so nothing shows them. */
function forget(defs) {
  const cache = readCache()
  const stale = Object.keys(cache.providers).filter((id) => !defs[id])
  if (!stale.length) return
  for (const id of stale) delete cache.providers[id]
  writeCache(cache)
}

function backoffMs(error, failures) {
  const n = Math.max(1, failures)
  if (error.kind === "rate_limited") return Math.min(2 * 60 * MIN, Math.max(error.retryAfterMs ?? 0, 10 * MIN * 2 ** (n - 1)))
  if (error.kind === "expired") return 15 * MIN
  return Math.min(30 * MIN, 2 * MIN * 2 ** (n - 1))
}

/**
 * @param {{ credentials: (id: string) => Promise<object|undefined>, log?: (msg: string) => void }} deps
 *   `credentials` returns what the provider's fetcher needs, or undefined when not connected.
 */
export function createPoller({ credentials, log = () => {} }) {
  let lastActivity = Date.now()
  const inflight = new Map()
  const running = new Map() // sessionID -> started at
  let settle

  const isRunning = () => {
    const cutoff = Date.now() - RUNNING_TTL_MS
    for (const [id, at] of running) if (at < cutoff) running.delete(id)
    return running.size > 0
  }

  async function fetchOne(id, def, minAgeMs) {
    const now = Date.now()
    const due = (d) => !(now < (d.nextAllowedAt ?? 0)) && !(d.fetchedAt && now - d.fetchedAt < minAgeMs)
    let disk = readCache().providers[id] ?? {} // another process may have refreshed it
    if (!due(disk)) return disk

    // Another OpenCode server may be about to fetch the same provider: only one may, the rest reuse its result.
    const unlock = tryLock(`fetch-${id}`, def.lockMs)
    if (!unlock) return disk
    try {
      disk = readCache().providers[id] ?? {} // re-check under the lock
      if (!due(disk)) return disk
      return await fetchLocked(id, def, disk)
    } finally {
      unlock()
    }
  }

  async function fetchLocked(id, def, disk) {
    const now = Date.now()

    let entry
    try {
      const creds = await credentials(id)
      if (!creds) {
        entry = { name: def.name, note: "not connected", failures: 0, nextAllowedAt: now + 15 * MIN }
      } else if (creds.unavailable) {
        // Connected, but this kind of sign-in cannot report usage. Old numbers are dropped, not shown as stale:
        // they belong to an earlier sign-in and would be read as current.
        // Finding this out sends no request, so it is re-checked often and a newly saved sign-in shows up quickly.
        entry = { name: def.name, note: creds.unavailable, failures: 0, nextAllowedAt: now + 2 * MIN }
      } else {
        const result = await def.fetch(creds)
        entry = { name: def.name, ...result, fetchedAt: Date.now(), failures: 0 }
      }
    } catch (e) {
      const err = e instanceof UsageError ? e : new UsageError(String(e?.message ?? e))
      const failures = (disk.failures ?? 0) + 1
      const wait = backoffMs(err, failures)
      log(`${id}: ${err.message}; retry in ${Math.round(wait / MIN)}m`)
      entry = { ...disk, name: def.name, error: err.message, failures, nextAllowedAt: Date.now() + wait }
    }
    const cache = readCache()
    cache.providers[id] = entry
    writeCache(cache)
    return entry
  }

  /** Fetch one provider if (and only if) its data is old enough; concurrent callers share one request. */
  function refresh(id, { force = false, mode } = {}) {
    if (!inflight.has(id)) {
      const def = providers()[id]
      if (!def) return Promise.resolve(undefined) // an account that was removed a moment ago
      const gap = (mode ?? (isRunning() ? "active" : "idle")) === "active" ? def.activeMs : def.idleMs
      // Forcing may only shorten the gap: for providers whose active gap is already below the floor it changes nothing.
      const minAge = force ? Math.min(gap, FORCE_MIN_AGE_MS) : gap
      inflight.set(
        id,
        fetchOne(id, def, minAge).finally(() => inflight.delete(id)),
      )
    }
    return inflight.get(id)
  }

  const refreshAll = (opts) => {
    const defs = providers()
    forget(defs)
    return Promise.all(Object.keys(defs).map((id) => refresh(id, opts)))
  }

  return {
    /** Call on any user/session activity. Resumes polling if it was idle. */
    touch() {
      lastActivity = Date.now()
    },
    /** A session started executing: get a fresh baseline (still subject to the active gap). */
    turnStarted(sessionID) {
      lastActivity = Date.now()
      running.set(sessionID, Date.now())
      void refreshAll({ mode: "active" })
    },
    /** A session finished/failed/was interrupted: usage just moved, so refresh once things settle. */
    turnEnded(sessionID) {
      lastActivity = Date.now()
      running.delete(sessionID)
      clearTimeout(settle)
      settle = setTimeout(() => void refreshAll({ mode: "active" }), TURN_END_DEBOUNCE_MS)
    },
    refresh,
    refreshAll,
    /** Start the background loop; returns a stop function. */
    start() {
      void refreshAll() // honours the cache, so a restart does not cause a burst
      const timer = setInterval(() => {
        if (Date.now() - lastActivity < IDLE_MS) void refreshAll()
      }, TICK_MS)
      return () => {
        clearInterval(timer)
        clearTimeout(settle)
      }
    },
  }
}

// ---- One poller per process -------------------------------------------------

// OpenCode loads a server plugin once per project location, all inside one process. They share a single poller
// (one timer, one in-flight request per provider), so extra locations or open sessions never add traffic.
let shared

/** @returns {{ poller: ReturnType<typeof createPoller>, release: () => void }} */
export function acquirePoller(deps) {
  if (!shared) {
    const poller = createPoller(deps)
    shared = { poller, stop: poller.start(), users: 0 }
  }
  const mine = shared
  mine.users++
  let released = false
  return {
    poller: mine.poller,
    release() {
      if (released) return
      released = true
      if (--mine.users <= 0) {
        mine.stop()
        if (shared === mine) shared = undefined
      }
    },
  }
}

/** For tests/diagnostics. */
export const sharedUsers = () => shared?.users ?? 0

// ---- Presentation for models ------------------------------------------------

const ago = (ms) => {
  const m = Math.round(ms / MIN)
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`
}
const left = (iso, now) => {
  const ms = Date.parse(iso) - now
  if (!Number.isFinite(ms) || ms <= 0) return undefined
  const m = Math.round(ms / MIN)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d${h % 24}h`
}

const rowText = (r, now) =>
  hasReset(r, now)
    ? `${r.label} window has reset since the last check (was ${Math.round(r.used)}%)`
    : `${r.label} ${Math.round(r.used)}% used${r.resetsAt && left(r.resetsAt, now) ? ` (resets in ${left(r.resetsAt, now)})` : ""}`

function entryText(p, now) {
  if (!p) return "no data yet"
  const rows = (p.rows ?? []).map((r) => rowText(r, now)).join(", ")
  const bits = [rows || p.note || "no usage data"]
  if (rows && p.note) bits.push(p.note)
  if (p.fetchedAt) bits.push(`checked ${ago(now - p.fetchedAt)}`)
  if (p.error) bits.push(`stale: ${p.error}`)
  return bits.join("; ")
}

/**
 * Whether every signed-in account is set aside after a limit error: then no account can take a request, whatever
 * the last usage reading says.
 * @param {"account" | "agy"} kind which definitions these are: Claude accounts or agy accounts
 */
function allLimited(accounts, kind, { probes, limited }, now) {
  const signedIn = accounts.filter(([, def]) => probes[def[kind]]?.signedIn !== false)
  return signedIn.length > 0 && signedIn.every(([, def]) => limited[def[kind]]?.until > now)
}
// The MultimodelCooperation skill reads "(\d+)% used" from a provider's line, so the limit is said as a number too.
const ALL_LIMITED = "Every account is at its limit: 100% used until one resets"

const worstRow = (p, now) =>
  (p?.rows ?? []).filter((r) => !hasReset(r, now)).reduce((a, r) => (r.used > (a?.used ?? -1) ? r : a), undefined)

/**
 * The Claude account with the most headroom, which is what a plain Claude model id ends up on. Accounts that are
 * signed out, set aside after a limit error, or without usage data are left out.
 * @param {[string, { account: string }][]} accounts provider id and definition of each account
 */
function leastUsed(accounts, cached, now) {
  const { probes, limited } = readState()
  let best
  for (const [id, def] of accounts) {
    const p = cached[id]
    if (!p?.rows?.length || probes[def.account]?.signedIn === false || limited[def.account]?.until > now) continue
    const worst = worstRow(p, now)
    if (!best || (worst?.used ?? 0) < (best.worst?.used ?? 0)) best = { account: def.account, entry: p, worst }
  }
  return best
}

function describeAccounts(accounts, cached, now) {
  const { probes, limited } = readState()
  const best = leastUsed(accounts, cached, now)
  // The MultimodelCooperation skill reads this line for "(\d+)% used" and "(standard|premium) seat".
  const premium = accounts.some(([id]) => /premium seat/.test(cached[id]?.note ?? ""))
  const head =
    `- Claude (provider id "claude-agent"): ${accounts.length} accounts. A plain model id such as claude-agent/opus ` +
    `runs on the account with the most headroom and moves on when that account runs out; ` +
    `claude-agent/<model>@<account> stays on one account. ` +
    (allLimited(accounts, "account", { probes, limited }, now)
      ? ALL_LIMITED
      : best
        ? `Most headroom: account "${best.account}", ${best.entry.rows.map((r) => rowText(r, now)).join(", ")}`
        : "No account has usage data yet") +
    (premium ? "; premium seat available" : "")
  const lines = accounts.map(([id, def]) => {
    const probe = probes[def.account]
    const models = Object.keys(probe?.families ?? {})
    const bits = [entryText(cached[id], now)]
    if (models.length) bits.unshift(`models ${models.join(", ")}`)
    for (const [key, limit] of Object.entries(limited)) {
      // Keys are the account, or "<account>/<family>" for a limit on one family.
      if ((key === def.account || key.startsWith(`${def.account}/`)) && limit.until > now)
        bits.push(`${limit.reason}, skipped by plain model ids for ${left(new Date(limit.until).toISOString(), now)}`)
    }
    return `  - account "${def.account}": ${bits.join("; ")}`
  })
  return [head, ...lines]
}

/**
 * The agy account with the most quota left, which is where the `agy` tool starts a task. Accounts that are
 * signed out, set aside after a limit error, or without usage data are left out.
 * @param {[string, { agy: string }][]} accounts provider id and definition of each account
 */
function agyBest(accounts, cached, now) {
  const { probes, limited } = readAgyState()
  let best
  for (const [id, def] of accounts) {
    if (!cached[id]?.rows?.length || probes[def.agy]?.signedIn === false || limited[def.agy]?.until > now) continue
    const used = agyUsed(cached[id], now)
    if (!best || used < best.used) best = { account: def.agy, entry: cached[id], used }
  }
  return best
}

function describeAgy(accounts, cached, now) {
  const { probes, limited } = readAgyState()
  const best = agyBest(accounts, cached, now)
  const head =
    `- Antigravity CLI (the \`agy\` tool, not a model provider): ${accounts.length} account${accounts.length > 1 ? "s" : ""}. ` +
    `The tool runs a task on the account with the most quota left and starts it again on the next one when that ` +
    `account runs out; its \`account\` input keeps a task on one account. ` +
    (allLimited(accounts, "agy", { probes, limited }, now)
      ? ALL_LIMITED
      : best
        ? `Most quota left: account "${best.account}", ${best.entry.rows.map((r) => rowText(r, now)).join(", ")}`
        : "No account has usage data yet")
  const lines = accounts.map(([id, def]) => {
    const models = Object.keys(probes[def.agy]?.models ?? {})
    const bits = [entryText(cached[id], now)]
    if (models.length) bits.unshift(`models ${models.join(", ")}`)
    if (probes[def.agy]?.signedIn === false) bits.push("signed out")
    const limit = limited[def.agy]
    if (limit?.until > now) bits.push(`${limit.reason}, skipped for ${left(new Date(limit.until).toISOString(), now)} unless named`)
    return `  - account "${def.agy}": ${bits.join("; ")}`
  })
  return [head, ...lines]
}

export function describe(now = Date.now()) {
  const { providers: cached } = readCache()
  const defs = Object.entries(providers())
  const accounts = defs.filter(([, def]) => def.account)
  const agy = defs.filter(([, def]) => def.agy)
  const lines = []
  for (const [id, def] of defs) {
    if (def.agy) continue
    if (!def.account) lines.push(`- ${def.name} (provider id "${id}"): ${entryText(cached[id], now)}`)
    else if (id === accounts[0][0]) lines.push(...describeAccounts(accounts, cached, now))
  }
  if (agy.length) lines.push(...describeAgy(agy, cached, now))
  return lines.join("\n")
}

/** Providers at or above `threshold` percent on any window, for the system-prompt warning. */
export function constrained(threshold = 80, now = Date.now()) {
  const { providers: cached } = readCache()
  const defs = Object.entries(providers())
  const out = []
  for (const [id, def] of defs) {
    if (def.account || def.agy) continue
    const worst = worstRow(cached[id], now)
    if (worst && worst.used >= threshold) out.push(`${def.name} (${id}) ${worst.label} at ${Math.round(worst.used)}%`)
  }
  // Claude is only constrained when its best account is: a plain model id avoids the other accounts by itself.
  // Accounts set aside after a limit error are left out of that, so all of them being set aside is said by itself.
  const claude = defs.filter(([, def]) => def.account)
  const best = leastUsed(claude, cached, now)
  if (allLimited(claude, "account", readState(), now)) out.push("Claude (claude-agent): every account is at its limit")
  else if (best?.worst?.used >= threshold)
    out.push(`Claude (claude-agent) on every account, least used "${best.account}" ${best.worst.label} at ${Math.round(best.worst.used)}%`)
  // The same holds for agy, which chooses its account by itself.
  const agys = defs.filter(([, def]) => def.agy)
  const agy = agyBest(agys, cached, now)
  if (allLimited(agys, "agy", readAgyState(), now)) out.push("Antigravity CLI (agy): every account is at its limit")
  else if (agy?.used >= threshold) out.push(`Antigravity CLI (agy) on every account, least used "${agy.account}" at ${Math.round(agy.used)}%`)
  return out
}
