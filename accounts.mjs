// Claude accounts: several Claude Code logins used side by side.
//
// An account is a Claude Code config folder, ~/.claude-<name>, that holds a login. OpenCode's Claude Agent provider
// runs Claude Code with CLAUDE_CONFIG_DIR taken from a model's `configDir` setting, so every account gets its own
// models (claude-agent/opus@home) and the plain ids (claude-agent/opus) are sent to one account per chat.
//
// Nothing here sends a token or writes a login: Claude Code owns the folders. This module only decides which
// folder a chat uses, and keeps that decision in the shared state file (store.mjs).

import { spawn } from "node:child_process"
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { hasReset, readCache, readState, writeState } from "./store.mjs"

const MIN = 60_000
const HOUR = 60 * MIN
const PROBE_TTL_MS = 6 * HOUR // an account's model list changes rarely; a new login is noticed at once (see probeDue)
const PROBE_RETRY_MS = 10 * MIN
const PROBE_TIMEOUT_MS = 45_000
const BUSY_MS = 5 * MIN // a chat that asked for a model this recently counts as load on its account
const BUSY_PENALTY = 10 // percent points per busy chat: parallel chats spread out instead of piling onto one account
const SESSION_TTL_MS = 14 * 24 * HOUR
const MAX_NOTICES = 20

// ---- Accounts on disk -------------------------------------------------------

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i
export const validName = (name) => NAME.test(name)
// ~/.claude itself, when it holds a login of its own next to the named accounts. Requests that are not routed
// (older model versions) run on it, so its usage has to stay visible.
const DEFAULT = "default"
export const accountDir = (name) => join(homedir(), name === DEFAULT ? ".claude" : `.claude-${name}`)

/** The login Claude Code keeps in a config folder, or undefined when the folder has no login file. */
export function readLogin(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, ".credentials.json"), "utf8")).claudeAiOauth ?? {}
  } catch {}
}

/** A login is usable while its refresh token is; Claude Code renews the short-lived access token by itself. */
export const signedIn = (login, now = Date.now()) => !!login?.refreshToken && !(login.refreshTokenExpiresAt <= now)

/**
 * Every ~/.claude-<name> folder that holds a login, by name, and then ~/.claude as "default" unless it is one of
 * those folders (a symlink to the account in use). Without named accounts there are no accounts at all.
 * @returns {{ name: string, dir: string }[]}
 */
export function listAccounts() {
  const home = homedir()
  let entries
  try {
    entries = readdirSync(home)
  } catch {
    return []
  }
  const seen = new Set()
  const out = []
  const add = (name, dir) => {
    if (!readLogin(dir)) return
    try {
      const real = realpathSync(dir) // two names for one folder are one account
      if (seen.has(real)) return
      seen.add(real)
    } catch {
      return
    }
    out.push({ name, dir })
  }
  for (const entry of entries.sort()) {
    if (!entry.startsWith(".claude-")) continue
    const name = entry.slice(".claude-".length)
    if (validName(name) && name !== DEFAULT) add(name, join(home, entry))
  }
  if (out.length) add(DEFAULT, join(home, ".claude"))
  return out
}

// ---- What an account offers -------------------------------------------------

/** "claude-opus-5-5" -> { family: "opus", version: [5, 5] }. The date at the end of older ids is not a version. */
function parseModel(id) {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(id ?? "")
  return m ? { family: m[1], version: [Number(m[2]), Number(m[3] ?? 0)] } : undefined
}

/**
 * The newest model of each family in Claude Code's model list. Older versions stay reachable through the plain
 * OpenCode models, but only the newest gets per-account models, which keeps the model picker short.
 * @param {{ value: string, displayName?: string, resolvedModel?: string, supportedEffortLevels?: string[] }[]} models
 * @returns {Record<string, { modelID: string, name: string, efforts: string[] }>}
 */
export function latestPerFamily(models) {
  const best = {}
  for (const m of models) {
    const parsed = m.value === "default" ? undefined : parseModel(m.resolvedModel ?? m.value)
    if (!parsed) continue
    const [major, minor] = best[parsed.family]?.version ?? [-1, -1]
    if (parsed.version[0] < major || (parsed.version[0] === major && parsed.version[1] <= minor)) continue
    best[parsed.family] = { version: parsed.version, modelID: m.value, name: m.displayName ?? m.value, efforts: m.supportedEffortLevels ?? [] }
  }
  return Object.fromEntries(Object.entries(best).map(([family, { version, ...model }]) => [family, model]))
}

/**
 * Asks Claude Code what an account may use. Claude Code is started in its SDK mode and only answers control
 * requests; no prompt is sent, so this spends no usage.
 * @returns {Promise<{ signedIn: boolean, families: ReturnType<typeof latestPerFamily> }>}
 */
export function probeAccount(dir) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.env.OPENCODE_CLAUDE_PATH || "claude",
      ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands"],
      { env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, stdio: ["pipe", "pipe", "ignore"] },
    )
    child.stdout.setEncoding("utf8") // as text: a character split over two chunks must not be decoded in halves
    const pending = new Map()
    let buffer = ""
    let count = 0
    let done = false
    const finish = () => {
      done = true
      clearTimeout(timer)
      child.removeAllListeners("exit")
      child.kill()
    }
    const fail = (error) => {
      for (const p of pending.values()) p.reject(error)
      pending.clear()
      finish()
      reject(error)
    }
    const timer = setTimeout(() => fail(new Error("Claude Code did not answer in time")), PROBE_TIMEOUT_MS)
    const ask = (request) =>
      new Promise((res, rej) => {
        if (done) return rej(new Error("Claude Code is no longer running")) // nothing would answer
        const id = `probe-${++count}`
        pending.set(id, { resolve: res, reject: rej })
        child.stdin.write(JSON.stringify({ type: "control_request", request_id: id, request }) + "\n")
      })
    child.on("error", fail)
    child.on("exit", () => fail(new Error("Claude Code exited before answering")))
    child.stdin.on("error", () => {}) // a closed pipe is reported through "exit"
    child.stdout.on("data", (chunk) => {
      buffer += chunk
      for (let end; (end = buffer.indexOf("\n")) >= 0; ) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        const waiter = message.type === "control_response" && pending.get(message.response?.request_id)
        if (!waiter) continue
        pending.delete(message.response.request_id)
        if (message.response.subtype === "success") waiter.resolve(message.response.response)
        else waiter.reject(new Error(String(message.response.error ?? "request failed")))
      }
    })
    ;(async () => {
      const init = await ask({ subtype: "initialize" })
      const families = latestPerFamily(init.models ?? [])
      for (const model of Object.values(families)) {
        // The context window differs per account and model. Without it the model keeps the window of the
        // OpenCode model it is copied from.
        try {
          await ask({ subtype: "set_model", model: model.modelID })
          const usage = await ask({ subtype: "get_context_usage" })
          if (Number.isSafeInteger(usage?.rawMaxTokens) && usage.rawMaxTokens > 0) model.context = usage.rawMaxTokens
        } catch {}
      }
      return { signedIn: !!(init.account?.subscriptionType || init.account?.email), families }
    })()
      .then(resolve, reject)
      .finally(finish)
  })
}

function probeDue(account, probe, now) {
  if (!probe) return true
  if (now - probe.at > (probe.error ? PROBE_RETRY_MS : PROBE_TTL_MS)) return true
  try {
    // Claude Code rewrites the login file on sign-in and on token renewal. File times have fractions of a
    // millisecond and `at` has none, so a file written in the very millisecond of the check is not newer.
    return Math.floor(statSync(join(account.dir, ".credentials.json")).mtimeMs) > probe.at
  } catch {
    return false
  }
}

let probing
/**
 * Brings the stored model lists up to date. Cheap when nothing is due, so it can be called often.
 * @returns {Promise<boolean>} whether anything changed
 */
export function refreshProbes({ force = false, probe = probeAccount, log = () => {} } = {}) {
  probing ??= (async () => {
    const now = Date.now()
    const accounts = listAccounts()
    const before = readState().probes
    const due = accounts.filter((a) => force || probeDue(a, before[a.name], now))
    const gone = Object.keys(before).filter((name) => !accounts.some((a) => a.name === name))
    if (!due.length && !gone.length) return false

    // Every account is stored as soon as it has answered, so one that hangs does not hold back the others.
    const store = (change) => {
      const state = readState() // chats are routed while Claude Code runs: never write back an old copy
      change(state.probes)
      writeState(state)
    }
    if (gone.length) store((probes) => gone.forEach((name) => delete probes[name]))
    await Promise.all(
      due.map(async (account) => {
        // Dated by its start, also when it fails: a sign-in that finished meanwhile is newer and is asked about next.
        const started = Date.now()
        let result
        let failure
        if (!signedIn(readLogin(account.dir), now)) result = { at: started, signedIn: false, families: {} }
        else {
          try {
            result = { at: started, ...(await probe(account.dir)) }
          } catch (e) {
            failure = String(e?.message ?? e)
            log(`could not read the models of account ${account.name}: ${failure}`)
          }
        }
        store((probes) => {
          const stored = probes[account.name]
          // A request may have found the account signed out while Claude Code was answering. That is the newer fact.
          if (stored?.at > started) return
          // Keep what was known: one failed start of Claude Code must not remove an account's models.
          probes[account.name] = failure ? { signedIn: false, families: {}, ...stored, at: started, error: failure } : result
        })
      }),
    )
    return true
  })().finally(() => {
    probing = undefined
  })
  return probing
}

/**
 * The models to add to the Claude Agent provider.
 * @returns {{ id: string, family: string, account?: string, configDir?: string, modelID: string, name: string,
 *   efforts: string[], context?: number }[]} one per account and family, then one plain id per family
 */
export function claudeModels() {
  const { probes } = readState()
  const out = []
  const plain = new Map()
  for (const account of listAccounts()) {
    const probe = probes[account.name]
    if (!probe?.signedIn) continue
    for (const [family, model] of Object.entries(probe.families ?? {})) {
      out.push({ ...model, id: `${family}@${account.name}`, family, account: account.name, configDir: account.dir })
      if (!plain.has(family)) plain.set(family, { ...model, id: family, family })
    }
  }
  return [...out, ...plain.values()]
}

// ---- Which account a chat uses ----------------------------------------------

// A limit is stored under the account's name, or under "<account>/<family>" when it only covers that family, so
// a later limit on one family does not replace an earlier one on another.
const limitKey = (account, family) => (family ? `${account}/${family}` : account)
const limited = (state, account, family, now) =>
  [limitKey(account), limitKey(account, family)].some((key) => state.limited[key]?.until > now)

/** Highest percentage used on the windows that count for `family`; 0 when nothing is known. */
function usedPercent(entry, family, now) {
  let worst = 0
  for (const row of entry?.rows ?? []) {
    // Labels are "5h", "7d", "7d Opus": a window named after another family does not limit this one.
    const named = row.label.split(" ")[1]?.toLowerCase()
    if ((named && named !== family) || hasReset(row, now)) continue
    worst = Math.max(worst, row.used)
  }
  return worst
}

function choose(sessionID, family, state, now, { skipLimited, usable = () => true }) {
  const usage = readCache().providers
  const chat = state.sessions[sessionID]
  const sticky = chat?.families?.[family] ?? chat?.account
  let best
  for (const account of listAccounts()) {
    const probe = state.probes[account.name]
    if (!probe?.signedIn || !probe.families?.[family] || !signedIn(readLogin(account.dir), now)) continue
    if (!usable(`${family}@${account.name}`)) continue
    if (skipLimited && limited(state, account.name, family, now)) continue
    if (sticky === account.name) return account.name // a chat stays where it is
    const busy = Object.entries(state.sessions).filter(
      ([id, s]) => id !== sessionID && s.account === account.name && now - s.at < BUSY_MS,
    ).length
    const score = usedPercent(usage[`claude-agent@${account.name}`], family, now) + BUSY_PENALTY * busy
    if (!best || score < best.score) best = { name: account.name, score }
  }
  return best?.name
}

/** Whether an account can be used at all: signed in and not set aside as a whole. */
function available(state, name, now) {
  const account = listAccounts().find((a) => a.name === name)
  return !!account && !!state.probes[name]?.signedIn && signedIn(readLogin(account.dir), now) && !(state.limited[limitKey(name)]?.until > now)
}

/**
 * Remembers where a chat's requests for `family` go. A chat has one account. A family that account cannot serve
 * (only another account has it, or it is at its own limit here) gets an account of its own, and the chat keeps
 * its account for everything else: moving it would lose the prompt cache of its main model.
 */
function place(state, sessionID, family, account, now) {
  const chat = state.sessions[sessionID]
  if (!chat || !available(state, chat.account, now)) return void (state.sessions[sessionID] = { account, at: now })
  const families = { ...chat.families }
  if (chat.account === account) delete families[family]
  else families[family] = account
  state.sessions[sessionID] = { account: chat.account, at: now, ...(Object.keys(families).length ? { families } : {}) }
}

function prune(state, now) {
  for (const [id, s] of Object.entries(state.sessions)) if (now - s.at > SESSION_TTL_MS) delete state.sessions[id]
  for (const [name, limit] of Object.entries(state.limited)) if (limit.until <= now) delete state.limited[name]
  state.notices = state.notices.slice(-MAX_NOTICES)
}

const until = (ms) => {
  const m = Math.max(1, Math.round(ms / MIN))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return h < 24 ? `${h}h${String(m % 60).padStart(2, "0")}` : `${Math.floor(h / 24)}d${h % 24}h`
}

// The per-account models each chat was sent to by `routeModel`, as sessionID -> set of model ids. Only these may
// move to another account when theirs fails: a model the user picked with an account in its id stays on that
// account. It is a set because one chat has several requests at once: its title is made by another model than
// its replies, and one must not hide that the other was routed.
const routed = new Map()

/**
 * Chooses the account for a request to a plain Claude model and remembers it for the chat.
 * @param {string} modelID the model the session asked for, such as "opus" or "opus@home"
 * @param {(id: string) => boolean} [usable] whether a per-account model can be used right now
 * @returns {string | undefined} the per-account model to use instead, or undefined to leave the request alone
 */
export function routeModel(sessionID, modelID, now = Date.now(), usable) {
  if (modelID.includes("@")) {
    routed.get(sessionID)?.delete(modelID) // the user pinned this account
    return undefined
  }
  const state = readState()
  if (!Object.values(state.probes).some((probe) => probe.families?.[modelID])) return undefined
  // With every account at its limit the chat stays put, so the request fails with the real limit message.
  const account =
    choose(sessionID, modelID, state, now, { skipLimited: true, usable }) ??
    choose(sessionID, modelID, state, now, { skipLimited: false, usable })
  if (!account) return undefined
  place(state, sessionID, modelID, account, now)
  prune(state, now)
  writeState(state)
  const id = `${modelID}@${account}`
  routed.set(sessionID, (routed.get(sessionID) ?? new Set()).add(id))
  return id
}

/** What a failed request says about its account, or undefined when the failure is not the account's. */
function accountFailure(error, family, account, now) {
  if (error?.type === "provider.quota") {
    const wait = Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0 ? error.retryAfterMs : HOUR
    // A limit that names the family ("seven day opus") leaves the account's other families usable. So does one
    // that says to switch to another model: the seat pays for this family with credits, and those ran out
    // ("You're out of usage credits. Switch to another model to continue.", Fable on a standard seat).
    const own = new RegExp(`\\b${family}\\b|another model`, "i").test(error.message ?? "")
    return { until: now + wait, family: own ? family : undefined, reason: `hit its ${own ? `${family} ` : ""}limit`, detail: `resets in ${until(wait)}` }
  }
  if (/not logged in/i.test(error?.message ?? ""))
    return { signedOut: true, reason: "is signed out", detail: `sign in again with /santometplugin claude login ${account}` }
}

/**
 * Called when a request failed. If the failure is about an account that was chosen automatically, that account is
 * set aside and the chat moves to the next one.
 * @param {string} modelID the per-account model the failed request used
 * @param {{ type?: string, message?: string, retryAfterMs?: number }} error
 * @param {(id: string) => boolean} [usable] as for `routeModel`: the retry is routed with it, so a move to a model
 *   it rejects would come straight back to the failed account
 * @returns {boolean} whether the request should be retried now (it will be routed to the new account)
 */
export function failover(sessionID, modelID, error, now = Date.now(), usable) {
  if (!routed.get(sessionID)?.has(modelID)) return false
  const [family, from] = modelID.split("@")
  const failure = accountFailure(error, family, from, now)
  if (!failure) return false

  const state = readState()
  // A signed-out account is marked in its probe, not as a limit: the probe is repeated as soon as the login file
  // changes, so the account comes back by itself after a new sign-in.
  if (failure.signedOut) state.probes[from] = { families: {}, ...state.probes[from], signedIn: false, at: now }
  else state.limited[limitKey(from, failure.family)] = { until: failure.until, reason: failure.reason }
  // A chat whose own account is out as a whole gets a new one. In every other case it keeps its account, and
  // `place` gives this family another.
  if (state.sessions[sessionID]?.account === from && !available(state, from, now)) delete state.sessions[sessionID]
  const to = choose(sessionID, family, state, now, { skipLimited: true, usable })
  if (to) place(state, sessionID, family, to, now)
  state.notices.push({
    id: `${now}-${sessionID}`,
    at: now,
    variant: to ? "warning" : "error",
    text: to
      ? `Claude account "${from}" ${failure.reason} (${failure.detail}). This chat continues on "${to}".`
      : `Claude account "${from}" ${failure.reason} (${failure.detail}) and no other account offers ${family}.`,
  })
  prune(state, now)
  writeState(state)
  return !!to
}

/** Tells the sidebar that a form was opened or closed in a chat (see forms.ts). */
export function formChanged(sessionID, now = Date.now()) {
  const state = readState()
  state.notices.push({ id: `${now}-form-${state.notices.length}`, at: now, form: sessionID })
  prune(state, now)
  writeState(state)
}

/** Adds a message for the sidebar to show as a toast. `title` defaults to "Claude accounts". */
export function notify(text, variant = "info", now = Date.now(), title) {
  const state = readState()
  state.notices.push({ id: `${now}-${state.notices.length}`, at: now, variant, text, ...(title ? { title } : {}) })
  prune(state, now)
  writeState(state)
}
