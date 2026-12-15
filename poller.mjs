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

import { readCache, tryLock, writeCache } from "./store.mjs"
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

  async function fetchOne(id, minAgeMs) {
    const def = PROVIDERS[id]
    const now = Date.now()
    const due = (d) => !(now < (d.nextAllowedAt ?? 0)) && !(d.fetchedAt && now - d.fetchedAt < minAgeMs)
    let disk = readCache().providers[id] ?? {} // another process may have refreshed it
    if (!due(disk)) return disk

    // Another OpenCode server may be about to fetch the same provider: only one may, the rest reuse its result.
    const unlock = tryLock(`fetch-${id}`)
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
      const def = PROVIDERS[id]
      const gap = (mode ?? (isRunning() ? "active" : "idle")) === "active" ? def.activeMs : def.idleMs
      // Forcing may only shorten the gap: for providers whose active gap is already below the floor it changes nothing.
      const minAge = force ? Math.min(gap, FORCE_MIN_AGE_MS) : gap
      inflight.set(
        id,
        fetchOne(id, minAge).finally(() => inflight.delete(id)),
      )
    }
    return inflight.get(id)
  }

  const refreshAll = (opts) => Promise.all(Object.keys(PROVIDERS).map((id) => refresh(id, opts)))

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
// The cache can outlive a window (polling pauses when idle, failed fetches keep the last good rows). Once the
// reset time has passed, the cached percentage belongs to the previous window and must not be shown as current.
const hasReset = (row, now) => Date.parse(row.resetsAt) <= now

export function describe(now = Date.now()) {
  const { providers } = readCache()
  const lines = []
  for (const [id, def] of Object.entries(PROVIDERS)) {
    const p = providers[id]
    if (!p) {
      lines.push(`- ${def.name} (provider id "${id}"): no data yet`)
      continue
    }
    const rows = (p.rows ?? [])
      .map((r) =>
        hasReset(r, now)
          ? `${r.label} window has reset since the last check (was ${Math.round(r.used)}%)`
          : `${r.label} ${Math.round(r.used)}% used${r.resetsAt && left(r.resetsAt, now) ? ` (resets in ${left(r.resetsAt, now)})` : ""}`,
      )
      .join(", ")
    const bits = [rows || p.note || "no usage data"]
    if (rows && p.note) bits.push(p.note)
    if (p.fetchedAt) bits.push(`checked ${ago(now - p.fetchedAt)}`)
    if (p.error) bits.push(`stale: ${p.error}`)
    lines.push(`- ${def.name} (provider id "${id}"): ${bits.join("; ")}`)
  }
  return lines.join("\n")
}

/** Providers at or above `threshold` percent on any window, for the system-prompt warning. */
export function constrained(threshold = 80, now = Date.now()) {
  const { providers } = readCache()
  const out = []
  for (const [id, def] of Object.entries(PROVIDERS)) {
    const worst = (providers[id]?.rows ?? [])
      .filter((r) => !hasReset(r, now))
      .reduce((a, r) => (r.used > (a?.used ?? -1) ? r : a), undefined)
    if (worst && worst.used >= threshold) out.push(`${def.name} (${id}) ${worst.label} at ${Math.round(worst.used)}%`)
  }
  return out
}
