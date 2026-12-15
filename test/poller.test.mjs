import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, test } from "node:test"

// store.mjs resolves the cache path at import time, so point it at a scratch directory before importing.
const scratch = mkdtempSync(join(tmpdir(), "opencode-plugin-test-"))
process.env.XDG_CACHE_HOME = scratch
process.env.HOME = scratch // no Claude accounts (accounts.mjs looks for them in the home directory)
after(() => rmSync(scratch, { recursive: true, force: true }))

const { CACHE_PATH, readCache, writeCache } = await import("../store.mjs")
const { constrained, createPoller, describe } = await import("../poller.mjs")

const SEC = 1000
const HOUR = 3600 * SEC

/** Replaces the network: every provider request is counted and answered with `used` percent on a 5h window. */
function stubOpenAI(t, used) {
  const calls = []
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(String(url))
    return new Response(
      JSON.stringify({ rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 18000 } } }),
    )
  })
  return calls
}

const openaiPoller = () => createPoller({ credentials: async () => ({ access: "test-token" }) })
const seedOpenAI = (ageMs) =>
  writeCache({ providers: { openai: { name: "OpenAI", rows: [{ label: "5h", used: 10 }], fetchedAt: Date.now() - ageMs } } })

test("refresh:true never returns older data than a plain call would", async (t) => {
  // OpenAI's active gap is 90s. Data that is 100s old is refetched by a plain call, so a model that explicitly
  // asks for fresher numbers must get a refetch too, not the cached value.
  const calls = stubOpenAI(t, 55)
  seedOpenAI(100 * SEC)
  const entry = await openaiPoller().refresh("openai", { mode: "active", force: true })
  assert.equal(calls.length, 1)
  assert.equal(entry.rows[0].used, 55)
})

test("refresh:true cannot beat the active gap, which protects the provider rate limits", async (t) => {
  const calls = stubOpenAI(t, 55)
  seedOpenAI(30 * SEC)
  const entry = await openaiPoller().refresh("openai", { mode: "active", force: true })
  assert.equal(calls.length, 0)
  assert.equal(entry.rows[0].used, 10)
})

test("a window that has reset is not reported as current usage", () => {
  // Polling pauses when idle and failed fetches keep the last good rows, so the cache can outlive a window.
  // After the reset the old percentage is known to be wrong: warning the model about it steers work away
  // from a provider that is free again.
  const now = Date.now()
  const rows = (resetsAt) => [
    { label: "5h", used: 95, resetsAt },
    { label: "7d", used: 40, resetsAt: new Date(now + 48 * HOUR).toISOString() },
  ]
  const cache = (resetsAt) =>
    writeCache({ providers: { "claude-agent": { name: "Claude", rows: rows(resetsAt), fetchedAt: now - 6 * HOUR } } })

  cache(new Date(now + HOUR).toISOString())
  assert.deepEqual(constrained(80), ["Claude (claude-agent) 5h at 95%"])
  assert.match(describe(now), /5h 95% used/)

  cache(new Date(now - HOUR).toISOString())
  assert.deepEqual(constrained(80), [])
  // The MultimodelCooperation skill reads usage with /(\d+)% used/, so the stale number must not match it.
  assert.doesNotMatch(describe(now), /95% used/)
  assert.match(describe(now), /7d 40% used/)
})

test("a cache file with a null provider map reads as empty instead of crashing its readers", () => {
  mkdirSync(dirname(CACHE_PATH), { recursive: true })
  writeFileSync(CACHE_PATH, JSON.stringify({ providers: null }))
  assert.deepEqual(readCache(), { providers: {} })
  assert.equal(constrained(80).length, 0)
})
