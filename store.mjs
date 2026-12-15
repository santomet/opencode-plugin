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
  try {
    mkdirSync(dirname(CACHE_PATH), { recursive: true })
    const tmp = `${CACHE_PATH}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 })
    renameSync(tmp, CACHE_PATH)
  } catch {}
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
