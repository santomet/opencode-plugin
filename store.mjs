// Shared on-disk cache. The server plugin is the only writer; TUIs only read it.
// Writes are atomic (tmp + rename) so readers never see a partial file.

import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const CACHE = process.env.XDG_CACHE_HOME || join(homedir(), ".cache")
export const CACHE_PATH = join(CACHE, "opencode", "usage-panel", "usage.json")

/**
 * Shape: { providers: { [id]: { name, rows?, note?, fetchedAt?, error?, nextAllowedAt?, failures? } } }
 * `fetchedAt` is the last *successful* fetch; `error`/`nextAllowedAt` describe the current backoff.
 */
export function readCache() {
  try {
    const c = JSON.parse(readFileSync(CACHE_PATH, "utf8"))
    return c?.providers && typeof c.providers === "object" ? c : { providers: {} }
  } catch {
    return { providers: {} }
  }
}

export function writeCache(cache) {
  writeJSON(CACHE_PATH, cache)
}

function writeJSON(path, value) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
    renameSync(tmp, path)
  } catch {}
}

/**
 * The cache can outlive a usage window: polling pauses when idle, and a failed fetch keeps the last good rows.
 * A row whose reset time has passed describes the previous window and must not be treated as current usage.
 */
export const hasReset = (row, now) => Date.parse(row.resetsAt) <= now

// Claude account state (accounts.mjs). The server plugin writes it; the sidebar reads the notices and sessions.
export const STATE_PATH = join(dirname(CACHE_PATH), "claude.json")

/**
 * Shape: {
 *   probes:   { [account]: { at, signedIn, families: { [family]: { modelID, name, efforts, context? } } } },
 *   sessions: { [sessionID]: { account, at, families?: { [family]: account } } }, which account a chat is on,
 *             and which other account serves a family that the chat's own cannot
 *   limited:  { [account or "account/family"]: { until, reason } }, what the automatic choice must skip for now
 *   notices:  [{ id, at, text, variant }]                shown as toasts by the sidebar
 * }
 */
export function readState() {
  let s
  try {
    s = JSON.parse(readFileSync(STATE_PATH, "utf8"))
  } catch {}
  const map = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {})
  return {
    probes: map(s?.probes),
    sessions: map(s?.sessions),
    limited: map(s?.limited),
    notices: Array.isArray(s?.notices) ? s.notices : [],
  }
}

export function writeState(state) {
  writeJSON(STATE_PATH, state)
}

// agy account state (agy.mjs), in a file of its own so it never overwrites a change to the Claude accounts.
export const AGY_STATE_PATH = join(dirname(CACHE_PATH), "agy.json")

/**
 * Shape: {
 *   probes:  { [account]: { at, signedIn, models: { [id]: name }, error? } },
 *   limited: { [account]: { until, reason } },           what the automatic choice must skip for now
 *   chats:   { [sessionID]: { account, conversation, at } }, the agy conversation a chat continues (agychat.mjs)
 * }
 */
export function readAgyState() {
  let s
  try {
    s = JSON.parse(readFileSync(AGY_STATE_PATH, "utf8"))
  } catch {}
  const map = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {})
  return { probes: map(s?.probes), limited: map(s?.limited), chats: map(s?.chats) }
}

export function writeAgyState(state) {
  writeJSON(AGY_STATE_PATH, state)
}

/**
 * Cross-process lock (exclusive-create file) so two OpenCode servers cannot fetch the same provider at once.
 * A lock older than `staleMs` is assumed to belong to a crashed process and is taken over.
 * @returns an unlock function, or undefined when someone else holds the lock
 */
export function tryLock(name, staleMs = 30_000) {
  const path = join(dirname(CACHE_PATH), `${name}.lock`)
  mkdirSync(dirname(path), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 })
      return () => {
        try {
          unlinkSync(path)
        } catch {}
      }
    } catch (e) {
      if (e?.code !== "EEXIST") return undefined
      try {
        if (Date.now() - statSync(path).mtimeMs < staleMs) return undefined
        unlinkSync(path) // stale: take over, then retry once
      } catch {
        return undefined
      }
    }
  }
  return undefined
}
