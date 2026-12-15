// agy accounts: several logins of Google's Antigravity CLI (agy) used side by side.
//
// An account is a folder, ~/.agy-<name>, whose .gemini subfolder holds an agy login. agy keeps its login in the
// system keyring and falls back to a file under ~/.gemini when it cannot reach the keyring. So agy is started
// inside bubblewrap, with the account's .gemini folder mounted over ~/.gemini and the keyring's address blocked:
// every account has a login of its own, and the rest of the home folder (git identity, toolchains) stays real.
// The fallback to a file is not documented and may change with an agy update.
//
// agy always runs unmodified, as an agent of its own with its own tools. Google's terms allow calling it as a
// tool from another harness and forbid using its login anywhere else, so nothing here reads a login file.

import { spawn } from "node:child_process"
import { mkdirSync, readdirSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { notify, validName } from "./accounts.mjs"
import { hasReset, readAgyState, readCache, writeAgyState } from "./store.mjs"
import { UsageError } from "./usage.mjs"

const MIN = 60_000
const HOUR = 60 * MIN
const PROBE_TTL_MS = 12 * HOUR // a model list changes rarely and asking takes agy about ten seconds
const PROBE_RETRY_MS = 10 * MIN
const ADMIN_TIMEOUT_MS = 60_000 // for agy's quick commands: models, usage
const LIMIT_MS = HOUR // how long an account that reported a limit is skipped; its usage decides after that
const BUSY_PENALTY = 10 // percent points per running task: parallel tasks spread out over the accounts
const KILL_GRACE_MS = 30_000 // agy stops a task by itself at its time limit; this is the wait before it is killed
export const DEFAULT_MINUTES = 15
export const MAX_MINUTES = 60
const TITLE = "agy accounts" // of the toasts

// ---- Accounts on disk -------------------------------------------------------

export const agyDir = (name) => join(homedir(), `.agy-${name}`)
const dataDir = (dir) => join(dir, ".gemini")

/** When agy last wrote the login in an account folder, or 0 when the folder holds none. Written at sign-in only. */
export function loginWritten(dir) {
  const folder = join(dataDir(dir), "antigravity-cli")
  let latest = 0
  try {
    for (const entry of readdirSync(folder))
      if (entry.startsWith("antigravity-oauth-token")) latest = Math.max(latest, Math.floor(statSync(join(folder, entry)).mtimeMs))
  } catch {}
  return latest
}

/**
 * Every ~/.agy-<name> folder that holds a login, by name.
 * @returns {{ name: string, dir: string }[]}
 */
export function listAgyAccounts() {
  const home = homedir()
  let entries
  try {
    entries = readdirSync(home)
  } catch {
    return []
  }
  const seen = new Set()
  const out = []
  for (const entry of entries.sort()) {
    if (!entry.startsWith(".agy-")) continue
    const name = entry.slice(".agy-".length)
    const dir = join(home, entry)
    if (!validName(name) || !loginWritten(dir)) continue
    try {
      const real = realpathSync(dir) // two names for one folder are one account
      if (seen.has(real)) continue
      seen.add(real)
    } catch {
      continue
    }
    out.push({ name, dir })
  }
  return out
}

// ---- Running agy for an account ---------------------------------------------

/**
 * The command that runs agy with an account's login.
 * @param {{ readOnly?: boolean }} [options] `readOnly` makes every file read-only for agy and for what it
 *   starts, /tmp included. Only agy's own folder stays writable, with a temporary folder in it.
 * @returns {{ command: string, args: string[] }}
 */
export function agyCommand(dir, args, { readOnly = false } = {}) {
  const data = join(homedir(), ".gemini")
  const scratch = join(data, "sandbox-tmp")
  return {
    command: "bwrap",
    args: [
      // Read-only also gets devices of its own, or /dev/shm would stay a writable shared folder.
      ...(readOnly ? ["--ro-bind", "/", "/", "--dev", "/dev"] : ["--dev-bind", "/", "/"]),
      // A process namespace of its own: when bubblewrap is killed, so is everything agy started.
      "--unshare-pid",
      "--proc",
      "/proc",
      "--die-with-parent",
      // Mounted after the filesystem, or a read-only home folder would cover the login.
      "--bind",
      dataDir(dir),
      data,
      // Programs need somewhere for temporary files. It is in memory and gone when the run ends.
      ...(readOnly ? ["--tmpfs", scratch, "--setenv", "TMPDIR", scratch] : []),
      "--setenv",
      "DBUS_SESSION_BUS_ADDRESS",
      "unix:path=/nonexistent",
      "--",
      "agy",
      ...args,
    ],
  }
}

/** Creates the folders `agyCommand` mounts: the account's own and the place in the home folder it is mounted on. */
export function prepareAgyDir(dir) {
  mkdirSync(dataDir(dir), { recursive: true, mode: 0o700 })
  mkdirSync(join(homedir(), ".gemini"), { recursive: true })
}

/**
 * Runs agy once and waits for it to end.
 * @param {{ readOnly?: boolean, cwd?: string, signal?: AbortSignal, timeoutMs?: number,
 *   onLine?: (line: string) => unknown }} [options] With `onLine`, stdout is handed over line by line instead of
 *   being collected, and a line it answers with "stop" ends the run.
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string, timedOut: boolean }>}
 */
export function runAgy(dir, args, { readOnly, cwd = homedir(), signal, timeoutMs = ADMIN_TIMEOUT_MS, onLine } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("cancelled"))
    prepareAgyDir(dir)
    const { command, args: argv } = agyCommand(dir, args, { readOnly })
    const child = spawn(command, argv, { cwd, stdio: ["ignore", "pipe", "pipe"] })
    // As text streams: a character that is split over two chunks must not be decoded in halves.
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    let stdout = ""
    let stderr = ""
    let pending = ""
    let timedOut = false
    const kill = () => child.kill("SIGKILL")
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)
    signal?.addEventListener("abort", kill, { once: true })
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", kill)
    }
    child.stdout.on("data", (chunk) => {
      if (!onLine) return void (stdout += chunk)
      pending += chunk
      for (let end; (end = pending.indexOf("\n")) >= 0; ) {
        const line = pending.slice(0, end)
        pending = pending.slice(end + 1)
        if (onLine(line) === "stop") kill()
      }
    })
    child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-8000)))
    child.on("error", (e) => {
      done()
      reject(new Error(`could not start ${command}: ${e.message}`))
    })
    child.on("close", (code) => {
      done()
      if (signal?.aborted) return reject(signal.reason ?? new Error("cancelled"))
      if (onLine && pending) onLine(pending)
      resolve({ code, stdout, stderr, timedOut })
    })
  })
}

// agy's own messages when a command needs a login. A task run without one starts a sign-in and waits for it.
const SIGNED_OUT = /not signed in|please sign in|authentication required/i
// agy's limit messages: "You've reached your quota limit.", "You have exhausted your quota on this model.",
// "5-hour usage limit reached", "model ... is out of quota", and the API's RESOURCE_EXHAUSTED and
// QUOTA_EXHAUSTED. None could be provoked while this was written. Other uses of the word, such as "Disk quota
// exceeded", are not the account's.
const QUOTA = /quota limit|exhausted your quota|out of quota|quota[ _]exhausted|usage limit reached|resource_exhausted/i

/** What agy said last on stderr, without its log lines ("W1215 14:45:34.06 1 file.go:699] ..."). */
const complaint = (stderr) =>
  stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^[IWEF]\d{4} /.test(line))
    .slice(-2)
    .join(" ")
    .replace(/^Error:\s*/, "")

// ---- What an account offers -------------------------------------------------

/** `agy models` prints one "<id>\t<name>" line per model. @returns {Record<string, string>} id -> name */
export function parseModels(text) {
  const models = {}
  for (const line of text.split("\n")) {
    const [id, name] = line.split("\t")
    if (name && /^\S+$/.test(id)) models[id] = name.trim()
  }
  return models
}

/**
 * Asks agy which models an account may use. This sends no prompt, so it spends no quota.
 * @returns {Promise<{ signedIn: boolean, models: Record<string, string> }>}
 */
export async function probeAgy(dir, run = runAgy) {
  const list = await run(dir, ["models"])
  if (list.code === 0) return { signedIn: true, models: parseModels(list.stdout) }
  if (SIGNED_OUT.test(list.stdout + list.stderr)) return { signedIn: false, models: {} }
  throw new Error(list.timedOut ? "agy did not answer in time" : complaint(list.stderr) || `agy exited with code ${list.code}`)
}

function probeDue(account, probe, now) {
  if (!probe) return true
  if (now - probe.at > (probe.error ? PROBE_RETRY_MS : PROBE_TTL_MS)) return true
  return loginWritten(account.dir) > probe.at // signed in since
}

let probing
/**
 * Brings the stored model lists up to date. Cheap when nothing is due, so it can be called often.
 * @returns {Promise<boolean>} whether anything changed
 */
export function refreshAgyProbes({ force = false, probe = probeAgy, log = () => {} } = {}) {
  probing ??= (async () => {
    const now = Date.now()
    const accounts = listAgyAccounts()
    const before = readAgyState().probes
    const due = accounts.filter((a) => force || probeDue(a, before[a.name], now))
    const gone = Object.keys(before).filter((name) => !accounts.some((a) => a.name === name))
    if (!due.length && !gone.length) return false

    // Every account is stored as soon as it has answered, on top of what is in the file by then.
    const store = (change) => {
      const state = readAgyState()
      change(state.probes)
      writeAgyState(state)
    }
    if (gone.length) store((probes) => gone.forEach((name) => delete probes[name]))
    await Promise.all(
      due.map(async (account) => {
        const started = Date.now()
        let result
        let failure
        try {
          result = { at: started, ...(await probe(account.dir)) }
        } catch (e) {
          failure = String(e?.message ?? e)
          log(`could not read the models of agy account ${account.name}: ${failure}`)
        }
        store((probes) => {
          const stored = probes[account.name]
          // A task may have found the account signed out while agy was answering. That is the newer fact.
          if (stored?.at > started) return
          // Keep what was known: one failed start of agy must not remove an account's models.
          // Dated by its start as well: a sign-in that finished while agy was failing is newer, and is asked about next.
          probes[account.name] = failure ? { signedIn: false, models: {}, ...stored, at: started, error: failure } : result
        })
      }),
    )
    return true
  })().finally(() => {
    probing = undefined
  })
  return probing
}

// ---- Usage ------------------------------------------------------------------

const WINDOWS = { weekly: "7d" } // the only window seen so far; others keep agy's own name

/**
 * The rows of the usage panel from `agy usage --json`.
 * @returns {{ label: string, used: number, resetsAt?: string }[]}
 */
export function usageRows(report) {
  const groups = report?.command?.data?.groups
  const rows = []
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const bucket of group.buckets ?? []) {
      const left = bucket.remaining_fraction
      if (typeof left !== "number" || !Number.isFinite(left)) continue
      const window = WINDOWS[bucket.window] ?? String(bucket.window ?? bucket.id ?? "?")
      rows.push({
        // With several groups each has its own limit, so the group is named: "7d Gemini".
        label: groups.length > 1 ? `${window} ${String(group.name ?? "").split(" ")[0]}`.trim() : window,
        used: Math.max(0, Math.min(100, (1 - left) * 100)),
        resetsAt: bucket.reset_time,
      })
    }
  }
  if (!rows.length) throw new UsageError("agy reported no usage")
  return rows
}

/** The usage of one account, for the poller. Asking sends no prompt, so it spends no quota. */
export async function fetchAgyUsage({ dir }, run = runAgy) {
  const result = await run(dir, ["usage", "--json"])
  if (result.code !== 0) {
    if (SIGNED_OUT.test(result.stdout + result.stderr)) throw new UsageError("signed out", { kind: "expired" })
    throw new UsageError(result.timedOut ? "timeout" : complaint(result.stderr) || `agy exited with code ${result.code}`)
  }
  let report
  try {
    report = JSON.parse(result.stdout)
  } catch {
    throw new UsageError("agy reported no usage")
  }
  return { rows: usageRows(report) }
}

/** Highest percentage used on any window of an account; 0 when nothing is known. */
export function agyUsed(entry, now) {
  let worst = 0
  for (const row of entry?.rows ?? []) if (!hasReset(row, now)) worst = Math.max(worst, row.used)
  return worst
}

// ---- Which account a task uses ----------------------------------------------

// Tasks in progress per account, in this process. Usage is read rarely, so tasks that start together would all
// see the same numbers and pile onto one account.
const running = new Map()

/**
 * The signed-in account with the most quota left that offers `model` (any account when no model is given).
 * @param {{ model?: string, exclude?: string[], skipLimited?: boolean }} [options]
 * @returns {string | undefined}
 */
export function chooseAgy({ model, exclude = [], skipLimited = true } = {}, now = Date.now()) {
  const state = readAgyState()
  const usage = readCache().providers
  let best
  for (const account of listAgyAccounts()) {
    const probe = state.probes[account.name]
    if (!probe?.signedIn || (model && !probe.models?.[model]) || exclude.includes(account.name)) continue
    if (skipLimited && state.limited[account.name]?.until > now) continue
    const score = agyUsed(usage[`agy@${account.name}`], now) + BUSY_PENALTY * (running.get(account.name) ?? 0)
    if (!best || score < best.score) best = { name: account.name, score }
  }
  return best?.name
}

/** Every model id some signed-in account offers. */
export function agyModels() {
  const { probes } = readAgyState()
  const ids = new Set()
  for (const account of listAgyAccounts()) if (probes[account.name]?.signedIn) for (const id of Object.keys(probes[account.name].models ?? {})) ids.add(id)
  return [...ids].sort()
}

const LOGIN_HINT = "The user can sign in with /santometplugin agy login <name>."

/** The account a task starts on, or an error that tells the calling model what it may ask for instead. */
function firstAccount(model, account, now) {
  const accounts = listAgyAccounts()
  const { probes } = readAgyState()
  const names = accounts.map((a) => a.name).join(", ")
  if (!accounts.length) throw new Error(`No agy account is signed in. ${LOGIN_HINT}`)
  const unknown = `No agy account offers the model "${model}". Models: ${agyModels().join(", ") || "none known yet"}.`
  if (account) {
    if (!accounts.some((a) => a.name === account)) throw new Error(`There is no agy account "${account}". Accounts: ${names}.`)
    if (!probes[account]?.signedIn) throw new Error(`agy account "${account}" is signed out. ${LOGIN_HINT}`)
    if (model && !probes[account].models?.[model]) throw new Error(`agy account "${account}" does not offer "${model}". ${unknown}`)
    return account
  }
  if (model && !agyModels().includes(model)) throw new Error(unknown)
  // With every account at its limit the task runs anyway, so it fails with agy's own limit message.
  const name = chooseAgy({ model }, now) ?? chooseAgy({ model, skipLimited: false }, now)
  if (!name) throw new Error(`No agy account is signed in (accounts: ${names}). ${LOGIN_HINT}`)
  return name
}

/** A short description of the tool agy is running, for the progress line: "run_command npm test". */
function step(update) {
  const first = Object.values(update.tool_info?.parameters ?? {}).find((value) => typeof value === "string")
  return `${update.tool_name}${first ? ` ${first.replace(/\s+/g, " ").slice(0, 80)}` : ""}`
}

/**
 * Runs one task on one account.
 * @returns {Promise<{ text: string } | { error: string, quota?: boolean, signedOut?: boolean, worked: boolean }>}
 *   `worked` says whether agy used a tool before it failed: from then on it may have changed something
 */
async function runTask(run, dir, { prompt, model, write, cwd, minutes, ms, signal, onStep }) {
  const args = [
    // A prompt that starts with "-" would be read as a flag.
    "-p",
    prompt.startsWith("-") ? ` ${prompt}` : prompt,
    "--output-format",
    "stream-json",
    // Without a terminal agy cannot ask, and a tool it would ask about ends the task with no answer. What the
    // task may change is decided here instead: nothing unless `write` is set (see agyCommand).
    "--dangerously-skip-permissions",
    "--print-timeout",
    `${Math.max(1, Math.ceil(ms / 1000))}s`,
  ]
  if (model) args.push("--model", model)
  let result
  let signedOut = false
  let worked = false
  const outcome = await run(dir, args, {
    readOnly: !write,
    cwd,
    signal,
    timeoutMs: ms + KILL_GRACE_MS,
    onLine(line) {
      let event
      try {
        event = JSON.parse(line)
      } catch {
        // Not an event: agy's own text. Without a login it prints a sign-in address and waits for a browser.
        if (SIGNED_OUT.test(line)) {
          signedOut = true
          return "stop"
        }
        return
      }
      if (event?.event === "result") result = event.result
      else if (event?.event === "step_update" && event.step_update?.step_type === "tool") {
        worked = true
        if (event.step_update.state === "ACTIVE") onStep?.(step(event.step_update))
      }
    },
  })
  // An answer is an answer, whatever else agy logged on the way.
  if (result?.status === "SUCCESS" && String(result.response ?? "").trim()) return { text: result.response.trim() }
  // Only a task that never started is signed out; later text about signing in is about something else.
  if (signedOut || (!result && SIGNED_OUT.test(outcome.stderr))) return { error: "is signed out", signedOut: true, worked }
  // Before the limit: a task that ran out of time may have logged a limit it recovered from on the way.
  if (outcome.timedOut || result?.status === "TIMEOUT") return { error: `did not finish within ${minutes} minutes`, worked }
  // The limit can be in the result or anywhere in agy's own log lines.
  if (QUOTA.test(`${result?.error ?? ""}\n${outcome.stderr}`)) return { error: "hit its limit", quota: true, worked }
  const said = [result?.error, complaint(outcome.stderr)].filter(Boolean).join(" ")
  return { error: `failed: ${said || (result ? `status ${result.status}, no answer` : `agy exited with code ${outcome.code}`)}`, worked }
}

/**
 * Hands a task to agy. Without `account` it runs on the account with the most quota left, and when that account
 * turns out to be at its limit or signed out, the task is started again on the next one. A task that may edit
 * files is only started again while agy has not used a tool: after that it would repeat what it already did.
 * The time limit covers all attempts together.
 * @param {{ prompt: string, model?: string, account?: string, write?: boolean, cwd: string, minutes?: number,
 *   signal?: AbortSignal, onStep?: (text: string) => void }} task
 * @returns {Promise<{ account: string, text: string, notes: string[] }>} `notes` says which accounts were left
 */
export async function askAgy(task, { run = runAgy, now = () => Date.now() } = {}) {
  const { model, account } = task
  const minutes = Math.max(1, Math.min(MAX_MINUTES, Math.round(task.minutes ?? DEFAULT_MINUTES)))
  const deadline = now() + minutes * MIN
  const tried = []
  const notes = []
  let name = firstAccount(model, account, now())
  for (;;) {
    running.set(name, (running.get(name) ?? 0) + 1)
    let outcome
    try {
      outcome = await runTask(run, agyDir(name), { ...task, minutes, ms: deadline - now() })
    } finally {
      running.set(name, running.get(name) - 1)
    }
    if ("text" in outcome) return { account: name, text: outcome.text, notes }
    if (!outcome.quota && !outcome.signedOut) throw new Error(`agy on account "${name}" ${outcome.error}`)

    // The failure is the account's: set it aside, and move on unless the caller asked for this account.
    tried.push(name)
    const state = readAgyState()
    for (const [key, limit] of Object.entries(state.limited)) if (limit.until <= now()) delete state.limited[key]
    // A signed-out account is marked in its probe: the probe is repeated as soon as its login is written again.
    if (outcome.signedOut) state.probes[name] = { models: {}, ...state.probes[name], signedIn: false, at: now() }
    else state.limited[name] = { until: now() + LIMIT_MS, reason: outcome.error }
    writeAgyState(state)
    const what = `agy account "${name}" ${outcome.error}`
    const stop = account
      ? `${what}.`
      : task.write && outcome.worked
        ? `${what} after it had started working. The task was not started again on another account, because it may already have changed files.`
        : deadline - now() < MIN
          ? `${what} and the time limit leaves no room to start again.`
          : undefined
    const next = stop ? undefined : chooseAgy({ model, exclude: tried }, now())
    if (!next) {
      const text = stop ?? `${what} and no other account ${model ? `offers ${model}` : "is available"}.`
      notify(text, "error", now(), TITLE)
      throw new Error(text)
    }
    notify(`${what}. The task was started again on "${next}".`, "warning", now(), TITLE)
    notes.push(`${what}; the task was started again on "${next}".`)
    name = next
  }
}
