import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, test } from "node:test"

// Accounts are found under the home directory and state lives in the cache directory, so both point at a scratch
// directory before the modules are imported. Nothing here starts agy or bubblewrap: every run is a stand-in.
// The two tests of `runAgy` itself start a script named bwrap from the scratch directory instead.
const home = mkdtempSync(join(tmpdir(), "opencode-plugin-agy-"))
process.env.HOME = home
process.env.XDG_CACHE_HOME = join(home, ".cache")
after(() => rmSync(home, { recursive: true, force: true }))

const { readAgyState, readState, writeAgyState, writeCache, writeState } = await import("../store.mjs")
const { agyCommand, askAgy, chooseAgy, fetchAgyUsage, listAgyAccounts, parseModels, refreshAgyProbes, runAgy, usageRows } = await import("../agy.mjs")
const { constrained, describe, providers } = await import("../poller.mjs")
const { credentialsFor } = await import("../creds.mjs")

const MIN = 60_000
const HOUR = 60 * MIN
const NOW = Date.now()
const SOON = new Date(NOW + 48 * HOUR).toISOString()

const LOW = "gemini-test-low"
const HIGH = "gemini-test-high"
const BOTH = { [LOW]: "Test (Low)", [HIGH]: "Test (High)" }

/** Creates the folder of an account, the way `agy login` leaves it. */
function login(name) {
  const dir = join(home, `.agy-${name}`, ".gemini", "antigravity-cli")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "antigravity-oauth-token-unified"), "test")
  return join(home, `.agy-${name}`)
}

/** Accounts that are signed in and whose model lists are known, as after a probe. */
function accounts(models) {
  const probes = {}
  for (const [name, offered] of Object.entries(models)) {
    login(name)
    probes[name] = { at: Date.now(), signedIn: true, models: offered }
  }
  writeAgyState({ probes, limited: {} })
}

/** Usage as the poller caches it: percent used on the weekly window. */
function usage(byAccount) {
  const providers = {}
  for (const [name, used] of Object.entries(byAccount))
    providers[`agy@${name}`] = { name: `agy · ${name}`, rows: [{ label: "7d", used, resetsAt: SOON }], fetchedAt: NOW }
  writeCache({ providers })
}

const answer = (text) => ({ lines: [JSON.stringify({ event: "result", result: { status: "SUCCESS", response: text } })] })
const failed = (error) => ({ lines: [JSON.stringify({ event: "result", result: { status: "ERROR", error } })], code: 1 })
const OUT_OF_QUOTA = failed("You've reached your quota limit. Resets in 3 days.")
/** agy reporting that it uses one of its tools. */
const TOOL = JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "write_file", tool_info: { parameters: { Path: "notes.txt" } } } })

/**
 * Stands in for agy: `replies` says, per account, what a task there ends with. Records which account every task
 * ran on and with which options.
 */
function agent(replies) {
  const runs = []
  const run = async (dir, args, options) => {
    const account = dir.slice(dir.lastIndexOf(".agy-") + ".agy-".length)
    runs.push({ account, args, readOnly: options.readOnly, cwd: options.cwd })
    const reply = await (typeof replies[account] === "function" ? replies[account]() : replies[account])
    for (const line of reply.lines ?? []) if (options.onLine(line) === "stop") break
    return { code: reply.code ?? 0, stdout: "", stderr: reply.stderr ?? "", timedOut: false }
  }
  return { run, runs, on: () => runs.map((r) => r.account) }
}

const ask = (task, stand, deps) => askAgy({ prompt: "review this", cwd: home, ...task }, { run: stand.run, ...deps })
const notices = () => readState().notices

beforeEach(() => {
  for (const entry of readdirSync(home)) if (entry.startsWith(".agy")) rmSync(join(home, entry), { recursive: true, force: true })
  writeAgyState({})
  writeState({})
  writeCache({ providers: {} })
})

test("an account is a ~/.agy-<name> folder that holds an agy login", () => {
  login("work")
  login("home")
  mkdirSync(join(home, ".agy-empty", ".gemini"), { recursive: true }) // a sign-in that was never finished
  symlinkSync(join(home, ".agy-work"), join(home, ".agy-alias")) // a second name for one login is not a second account
  assert.deepEqual(listAgyAccounts().map((a) => a.name).sort(), ["alias", "home"])
})

test("agy sees the account's login in place of ~/.gemini, and the rest of the home folder as it is", () => {
  const { command, args } = agyCommand(join(home, ".agy-work"), ["models"])
  assert.equal(command, "bwrap")
  const bind = args.indexOf(join(home, ".agy-work", ".gemini"))
  assert.deepEqual(args.slice(bind - 1, bind + 2), ["--bind", join(home, ".agy-work", ".gemini"), join(home, ".gemini")])
  // The keyring holds one login for all accounts. Only with it out of reach does agy use the folder's own.
  assert.ok(args.join(" ").includes("--setenv DBUS_SESSION_BUS_ADDRESS unix:path=/nonexistent"))
  assert.deepEqual(args.slice(-2), ["agy", "models"])
})

test("a read-only run cannot change files: nothing is writable but agy's own folder", () => {
  // The tool tells the calling model that a task changes nothing unless `write` is set. agy itself is told to
  // approve every tool, so these mounts are the only thing that keeps the promise.
  const login = join(home, ".agy-work", ".gemini")
  const args = agyCommand(join(home, ".agy-work"), ["-p", "x"], { readOnly: true }).args
  const text = args.join(" ")
  assert.ok(text.startsWith("--ro-bind / / --dev /dev "))
  // The only writable mounts are agy's folder and the temporary folder inside it. A writable /tmp or the
  // host's /dev (with /dev/shm) would be places a "read-only" task could still change.
  const writable = args.flatMap((arg, i) => (["--bind", "--dev-bind"].includes(arg) ? [args[i + 2]] : arg === "--tmpfs" ? [args[i + 1]] : []))
  assert.deepEqual(writable, [join(home, ".gemini"), join(home, ".gemini", "sandbox-tmp")])
  assert.ok(text.includes(`--setenv TMPDIR ${join(home, ".gemini", "sandbox-tmp")}`))
  // Mounted after the read-only filesystem, or that would cover the login.
  assert.ok(text.indexOf(`--bind ${login}`) > text.indexOf("--ro-bind / /"))

  const free = agyCommand(join(home, ".agy-work"), ["-p", "x"]).args.join(" ")
  assert.ok(free.startsWith("--dev-bind / / "))
  assert.ok(!free.includes("--ro-bind") && !free.includes("TMPDIR"))
})

test("a task is read-only unless the caller asks for write access", async () => {
  accounts({ work: BOTH })
  const stand = agent({ work: answer("done") })
  await ask({}, stand)
  await ask({ write: true }, stand)
  assert.deepEqual(stand.runs.map((r) => r.readOnly), [true, false])
  // Without a terminal agy cannot ask for approval and ends the task with no answer instead.
  assert.ok(stand.runs.every((r) => r.args.includes("--dangerously-skip-permissions")))
})

test("usage is the share of the quota that is gone, per window", () => {
  const bucket = (left, window = "weekly") => ({ id: "x", window, remaining_fraction: left, reset_time: SOON })
  const report = (groups) => ({ command: { data: { groups } } })
  assert.deepEqual(usageRows(report([{ name: "Gemini Models", buckets: [bucket(0.75)] }])), [{ label: "7d", used: 25, resetsAt: SOON }])
  // Groups have separate limits, so with several of them a row says which group it is.
  const two = usageRows(report([{ name: "Gemini Models", buckets: [bucket(1)] }, { name: "Other Models", buckets: [bucket(0, "daily")] }]))
  assert.deepEqual(two.map((r) => [r.label, r.used]), [["7d Gemini", 0], ["daily Other", 100]])
  // No numbers must not read as "nothing used": the panel shows the error and keeps the last good rows.
  assert.throws(() => usageRows(report([{ name: "Gemini Models", buckets: [{ window: "weekly" }] }])), /no usage/)
  assert.throws(() => usageRows({}), /no usage/)
})

test("usage of a signed-out account is reported as such, not as a broken agy", async () => {
  const run = async () => ({ code: 1, stdout: "", stderr: "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n" })
  await assert.rejects(fetchAgyUsage({ dir: login("work") }, run), (e) => e.message === "signed out" && e.kind === "expired")
})

test("the model list is read from agy's own output", () => {
  assert.deepEqual(parseModels(`Fetching available models...\n${LOW}\tTest (Low)\n${HIGH}\tTest (High)\n`), BOTH)
})

test("a task starts on the account with the most quota left", async () => {
  accounts({ home: BOTH, work: BOTH })
  usage({ home: 60, work: 20 })
  const stand = agent({ home: answer("from home"), work: answer("from work") })
  const result = await ask({}, stand)
  assert.equal(result.account, "work")
  assert.equal(result.text, "from work")
})

test("tasks that start together spread over the accounts", async () => {
  // Several heads are asked at once. Usage is read rarely, so all of them see the same numbers; without counting
  // the tasks in progress they would all land on one account and use up its small quota.
  accounts({ home: BOTH, work: BOTH })
  usage({ home: 5, work: 0 })
  let release
  const gate = new Promise((done) => (release = done))
  const slow = () => gate.then(() => answer("ok"))
  const stand = agent({ home: slow, work: slow })
  const tasks = [ask({}, stand), ask({}, stand)]
  await new Promise((done) => setImmediate(done))
  assert.deepEqual(stand.on().sort(), ["home", "work"])
  release()
  await Promise.all(tasks)
})

test("a task that has ended no longer counts as load on its account", async () => {
  // "work" is the emptier account by less than one running task counts for. If a finished or failed task kept
  // counting, every later task would go to "home".
  accounts({ home: BOTH, work: BOTH })
  usage({ home: 5, work: 0 })
  const stand = agent({ work: answer("ok") })
  await ask({}, stand)
  assert.equal(chooseAgy({}), "work")
  const broken = { run: async () => Promise.reject(new Error("could not start bwrap")) }
  await assert.rejects(ask({}, broken), /could not start bwrap/)
  assert.equal(chooseAgy({}), "work")
})

test("when an account is at its limit, the task starts again on the next one and the user is told", async () => {
  accounts({ home: BOTH, work: BOTH })
  usage({ home: 10, work: 40 })
  const stand = agent({ home: OUT_OF_QUOTA, work: answer("done") })
  const result = await ask({}, stand)
  assert.deepEqual(stand.on(), ["home", "work"])
  assert.equal(result.account, "work")
  // The calling model has to know: the first account may have changed files before it ran out.
  assert.match(result.notes.join(" "), /"home" hit its limit.*started again on "work"/)
  assert.match(notices().at(-1).text, /agy account "home" hit its limit\. The task was started again on "work"\./)
  assert.equal(notices().at(-1).title, "agy accounts")

  // The cached usage still shows "home" as the emptier account. It must not be tried again for a while.
  await ask({}, stand)
  assert.deepEqual(stand.on(), ["home", "work", "work"])
  assert.ok(readAgyState().limited.home.until > Date.now())
})

test("a task for a named account stays there, even at its limit", async () => {
  // Naming an account is the user's decision about whose quota a task uses.
  accounts({ home: BOTH, work: BOTH })
  const stand = agent({ home: OUT_OF_QUOTA, work: answer("done") })
  await assert.rejects(ask({ account: "home" }, stand), /agy account "home" hit its limit\./)
  assert.deepEqual(stand.on(), ["home"])
})

test("a task that may edit files is not started again once agy has used a tool", async () => {
  // The second account would get the whole prompt again and repeat what the first already did: append the same
  // line twice, apply the same migration twice.
  accounts({ home: BOTH, work: BOTH })
  usage({ home: 10, work: 40 })
  const midway = { ...OUT_OF_QUOTA, lines: [TOOL, ...OUT_OF_QUOTA.lines] }
  const stand = agent({ home: midway, work: answer("done") })
  await assert.rejects(ask({ write: true }, stand), /"home" hit its limit after it had started working\. The task was not started again/)
  assert.deepEqual(stand.on(), ["home"])
  assert.equal(notices().at(-1).variant, "error")
  // The account is still set aside for the tasks that follow.
  assert.ok(readAgyState().limited.home.until > Date.now())

  // A read-only task changed nothing, so it moves on even then.
  writeAgyState({ ...readAgyState(), limited: {} })
  assert.equal((await ask({}, stand)).account, "work")
})

test("a task that may edit files moves on when the limit shows before agy has done anything", async () => {
  accounts({ home: BOTH, work: BOTH })
  usage({ home: 10, work: 40 })
  const stand = agent({ home: OUT_OF_QUOTA, work: answer("done") })
  assert.equal((await ask({ write: true }, stand)).account, "work")
})

test("the time limit covers all attempts together", async () => {
  // The caller asked for 15 minutes. Without this, every account the task moves to would get 15 more.
  accounts({ home: BOTH, work: BOTH })
  usage({ home: 10, work: 40 })
  let clock = Date.now()
  const after = (minutes) => () => ((clock += minutes * MIN), OUT_OF_QUOTA)
  const limit = (run) => run.args[run.args.indexOf("--print-timeout") + 1]

  const stand = agent({ home: after(13), work: answer("done") })
  await ask({ minutes: 15 }, stand, { now: () => clock })
  assert.deepEqual(stand.runs.map(limit), ["900s", "120s"])

  writeAgyState({ ...readAgyState(), limited: {} })
  const late = agent({ home: after(14.5), work: answer("done") })
  await assert.rejects(ask({ minutes: 15 }, late, { now: () => clock }), /time limit leaves no room to start again/)
  assert.deepEqual(late.on(), ["home"])
})

test("only agy's own limit messages count as the account's limit", async () => {
  // A wrong guess costs twice: a healthy account is set aside for an hour, and the task runs again elsewhere.
  accounts({ home: BOTH, work: BOTH })
  usage({ home: 0, work: 50 })
  const stand = agent({ home: failed("write /var/tmp/x: Disk quota exceeded"), work: answer("done") })
  await assert.rejects(ask({}, stand), /"home" failed: write \/var\/tmp\/x: Disk quota exceeded/)
  assert.deepEqual(readAgyState().limited, {})

  // A task that ran out of time is reported as that, even if agy logged a limit it got past on the way.
  const slow = { lines: [JSON.stringify({ event: "result", result: { status: "TIMEOUT" } })], code: 1, stderr: "W1215 10:00:00.000000 1 client.go:10] RESOURCE_EXHAUSTED, retrying\n" }
  await assert.rejects(ask({}, agent({ home: slow, work: answer("done") })), /"home" did not finish within 15 minutes/)
  assert.deepEqual(readAgyState().limited, {})

  // The limit may only be in agy's log lines, which are otherwise left out of error messages.
  const logged = { lines: [], code: 1, stderr: "E1215 10:00:00.000000 1 client.go:10] rpc error: code = ResourceExhausted desc = RESOURCE_EXHAUSTED\n" }
  const moved = agent({ home: logged, work: answer("done") })
  assert.equal((await ask({}, moved)).account, "work")
})

test("an answer is an answer, whatever agy logged on the way", async () => {
  // Treating it as a lost login would throw the answer away, mark the account signed out and spend a second
  // account's quota on the same task.
  accounts({ home: BOTH, work: BOTH })
  usage({ home: 0, work: 50 })
  const noisy = { ...answer("the review"), stderr: "W1215 10:00:00.000000 1 mcp.go:10] server x: authentication required\n" }
  const stand = agent({ home: noisy, work: answer("other") })
  const result = await ask({}, stand)
  assert.deepEqual([result.account, result.text], ["home", "the review"])
  assert.equal(readAgyState().probes.home.signedIn, true)

  // The same log line next to a task that started and then failed: the login worked, the task did not.
  const broken = agent({ home: { ...failed("model returned an empty response"), stderr: noisy.stderr }, work: answer("other") })
  await assert.rejects(ask({}, broken), /"home" failed: model returned an empty response/)
  assert.equal(readAgyState().probes.home.signedIn, true)
})

test("with every account at its limit the task fails with the reason", async () => {
  accounts({ home: BOTH, work: BOTH })
  const stand = agent({ home: OUT_OF_QUOTA, work: OUT_OF_QUOTA })
  await assert.rejects(ask({}, stand), /hit its limit and no other account is available/)
  assert.equal(stand.runs.length, 2)
  assert.equal(notices().at(-1).variant, "error")
})

test("a failure that is not the account's is reported and not repeated elsewhere", async () => {
  // Starting again costs quota on a second account and may repeat changes; only a limit or a lost login is a
  // reason to believe another account does better.
  accounts({ home: BOTH, work: BOTH })
  usage({ home: 0, work: 50 })
  const stand = agent({ home: failed("model returned an empty response"), work: answer("done") })
  await assert.rejects(ask({}, stand), /agy on account "home" failed: model returned an empty response/)
  assert.deepEqual(stand.on(), ["home"])
  assert.deepEqual(readAgyState().limited, {})
})

test("an account whose login is gone is set aside until it is signed in again", async () => {
  accounts({ home: BOTH, work: BOTH })
  usage({ home: 0, work: 50 })
  // Without a login agy prints a sign-in address and waits for a browser.
  const waiting = { lines: ["Authentication required. Please visit the URL to log in:", "  https://accounts.example/auth"] }
  const stand = agent({ home: waiting, work: answer("done") })
  const result = await ask({}, stand)
  assert.equal(result.account, "work")
  assert.equal(readAgyState().probes.home.signedIn, false)
  assert.equal(chooseAgy({}), "work")
  assert.match((await credentialsFor({}, "agy@home")).unavailable, /signed out: \/santometplugin agy login home/)

  // agy writes the login file at sign-in. A newer file is the signal to ask the account again.
  const file = join(home, ".agy-home", ".gemini", "antigravity-cli", "antigravity-oauth-token-unified")
  const later = new Date(Date.now() + MIN)
  utimesSync(file, later, later)
  const asked = []
  await refreshAgyProbes({ probe: async (dir) => (asked.push(dir), { signedIn: true, models: BOTH }) })
  assert.deepEqual(asked, [join(home, ".agy-home")])
  assert.equal(chooseAgy({}), "home")
})

test("text about signing in that appears once agy is at work is not the account's", async () => {
  // agy says that it has no login before anything else. Later the same words can come from a command it ran, and
  // must not stop the task and mark a working account as signed out.
  accounts({ home: BOTH })
  const late = { lines: [TOOL, "git: authentication required for https://example.test/repo.git", ...answer("pushed nothing").lines] }
  const result = await ask({}, agent({ home: late }))
  assert.equal(result.text, "pushed nothing")
  assert.equal(readAgyState().probes.home.signedIn, true)
})

test("a model that only some accounts offer runs only there", async () => {
  accounts({ home: { [LOW]: "Test (Low)" }, work: BOTH })
  usage({ home: 0, work: 90 })
  const stand = agent({ home: answer("home"), work: answer("work") })
  assert.equal((await ask({ model: HIGH }, stand)).account, "work")
  assert.deepEqual(stand.runs[0].args.slice(-2), ["--model", HIGH])
  // The error names what can be asked for, so the calling model can correct itself.
  await assert.rejects(ask({ model: "gemini-nope" }, stand), new RegExp(`No agy account offers the model "gemini-nope". Models: ${HIGH}, ${LOW}`))
  await assert.rejects(ask({ account: "home", model: HIGH }, stand), /"home" does not offer/)
  await assert.rejects(ask({ account: "nobody" }, stand), /no agy account "nobody". Accounts: home, work/)
  assert.equal(stand.runs.length, 1)
})

test("a sign-out found while agy was answering is not undone by that answer", async () => {
  // A task finds the account signed out while a check of its models is still running. The check started
  // earlier and still says "signed in"; if it won, the next task would go to the dead account again.
  accounts({ work: BOTH })
  const probe = async () => {
    const state = readAgyState()
    state.probes.work = { ...state.probes.work, signedIn: false, at: Date.now() + 1 }
    writeAgyState(state)
    return { signedIn: true, models: BOTH }
  }
  await refreshAgyProbes({ force: true, probe })
  assert.equal(readAgyState().probes.work.signedIn, false)
})

test("a sign-in that finishes while a check is failing is asked about again", async () => {
  // The check started before the sign-in and then failed. Dated by its end it would look newer than the login,
  // and the account would stay as it was until the next retry, ten minutes later.
  const dir = login("work")
  writeAgyState({ probes: { work: { at: Date.now() - HOUR, signedIn: false, models: {}, error: "old" } }, limited: {} })
  const file = join(dir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified")
  const failing = async () => {
    await new Promise((done) => setTimeout(done, 20))
    const now = new Date()
    utimesSync(file, now, now) // the sign-in finishes here
    await new Promise((done) => setTimeout(done, 20))
    throw new Error("agy did not answer in time")
  }
  await refreshAgyProbes({ probe: failing })
  const asked = []
  await refreshAgyProbes({ probe: async (d) => (asked.push(d), { signedIn: true, models: BOTH }) })
  assert.deepEqual(asked, [dir])
  assert.equal(readAgyState().probes.work.signedIn, true)
})

test("one failed start of agy does not remove an account's models", async () => {
  accounts({ work: BOTH })
  await refreshAgyProbes({ force: true, probe: async () => Promise.reject(new Error("agy did not answer in time")) })
  const probe = readAgyState().probes.work
  assert.deepEqual(probe.models, BOTH)
  assert.equal(probe.signedIn, true)
  assert.match(probe.error, /did not answer/)
})

test("the usage text shows every agy account, and agy counts as constrained only when all accounts are", () => {
  accounts({ home: BOTH, work: BOTH })
  usage({ home: 95, work: 30 })
  const text = describe(NOW)
  assert.match(text, /Antigravity CLI \(the `agy` tool, not a model provider\): 2 accounts\..*Most quota left: account "work", 7d 30% used/)
  assert.match(text, new RegExp(`account "home": models ${LOW}, ${HIGH}; 7d 95% used`))
  // The MultimodelCooperation skill finds a provider's line by its quoted id and reads "(\d+)% used" from it.
  // The agy lines must not be taken for one of those providers.
  const agyLines = text.split("\n").filter((line) => /agy|account "(home|work)"/.test(line))
  for (const id of ["ollama-cloud", "openai", "claude-agent", "google"]) assert.ok(agyLines.every((line) => !line.includes(`"${id}"`)))
  // The tool avoids the full account by itself, so there is nothing to warn the model about.
  assert.deepEqual(constrained(80), [])

  usage({ home: 95, work: 85 })
  assert.deepEqual(constrained(80), ['Antigravity CLI (agy) on every account, least used "work" at 85%'])

  // Every account set aside after a limit error: no account can take a task, whatever the last reading says.
  // Saying nothing would send the calling model straight into the failure.
  usage({ home: 10, work: 20 })
  writeAgyState({ ...readAgyState(), limited: { home: { until: NOW + HOUR, reason: "hit its limit" }, work: { until: NOW + HOUR, reason: "hit its limit" } } })
  assert.deepEqual(constrained(80, NOW), ["Antigravity CLI (agy): every account is at its limit"])
  assert.match(describe(NOW), /Antigravity CLI .*Every account is at its limit: 100% used/)
})

test("agy usage is read rarely: asking starts agy, and the numbers only move when agy runs", () => {
  accounts({ work: BOTH })
  const def = providers()["agy@work"]
  assert.equal(def.name, "agy · work")
  assert.ok(def.activeMs >= 30 * MIN && def.idleMs >= 30 * MIN)
  // The other providers are still there, in their usual form.
  assert.ok(providers()["claude-agent"] && providers().openai)
})

// ---- runAgy itself, with a script in place of bubblewrap ----------------------

/** Puts a script named bwrap first on the PATH. It acts on its last argument, as if that were agy's. */
function fakeBwrap(t, script) {
  const bin = mkdtempSync(join(home, "bin-"))
  writeFileSync(join(bin, "bwrap"), `#!/bin/bash\ncase "\${@: -1}" in\n${script}\nesac\n`)
  chmodSync(join(bin, "bwrap"), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  t.after(() => (process.env.PATH = path))
}

test("output arrives whole: a character split over two chunks, and a last line without a line end", async (t) => {
  // agy's answer is one JSON line that can be far longer than one read from the pipe. Decoding each read on its
  // own turns a split "é" into two broken characters, and the JSON still parses, so nobody would notice.
  fakeBwrap(t, `split) printf '{"response":"caf\\xc3'; sleep 0.3; printf '\\xa9"}' ;;`)
  const lines = []
  const result = await runAgy(login("work"), ["split"], { onLine: (line) => void lines.push(line) })
  assert.equal(result.code, 0)
  assert.deepEqual(lines.map((line) => JSON.parse(line).response), ["café"])
})

test("a cancelled run is killed at once, and so is one whose output says to stop", async (t) => {
  // A cancelled tool call must not leave an agent working for the rest of its time limit.
  fakeBwrap(t, `hang) echo started; exec sleep 30 ;;`)
  const started = Date.now()
  const stopped = await runAgy(login("work"), ["hang"], { onLine: () => "stop" })
  assert.notEqual(stopped.code, 0)

  const abort = new AbortController()
  const run = runAgy(login("work"), ["hang"], { signal: abort.signal, onLine: () => abort.abort(new Error("cancelled by the user")) })
  await assert.rejects(run, /cancelled by the user/)
  assert.ok(Date.now() - started < 10_000)
})
