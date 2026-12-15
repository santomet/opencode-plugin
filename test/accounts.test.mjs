import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, test } from "node:test"

// Accounts are found under the home directory and state lives in the cache directory, so both point at a scratch
// directory before the modules are imported. Nothing here touches real logins or starts Claude Code.
const home = mkdtempSync(join(tmpdir(), "opencode-plugin-accounts-"))
process.env.HOME = home
process.env.XDG_CACHE_HOME = join(home, ".cache")
after(() => rmSync(home, { recursive: true, force: true }))

const { readState, writeCache, writeState } = await import("../store.mjs")
const { claudeModels, failover, latestPerFamily, listAccounts, refreshProbes, routeModel } = await import("../accounts.mjs")
const { constrained, describe } = await import("../poller.mjs")

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const NOW = Date.now()

const model = (modelID, name) => ({ modelID, name, efforts: ["medium", "high"] })
const BASIC = { opus: model("opus", "Opus 5.5"), sonnet: model("sonnet", "Sonnet 5.5") }
const WITH_MYTHOS = { ...BASIC, mythos: model("claude-mythos-5-2", "Mythos 5.2") }
const WITH_FABLE = { ...BASIC, fable: model("fable", "Fable 5.2") }

/** Creates the login folder of an account, the way `claude auth login` leaves it. */
function login(name, { expired = false } = {}) {
  const dir = join(home, `.claude-${name}`)
  mkdirSync(dir, { recursive: true })
  const oauth = { accessToken: "test", refreshToken: "test", refreshTokenExpiresAt: NOW + (expired ? -DAY : 30 * DAY) }
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: oauth }))
  return dir
}

/** Accounts that are signed in and whose model lists are known, as after a probe. */
function accounts(families) {
  const probes = {}
  for (const [name, offered] of Object.entries(families)) {
    login(name)
    probes[name] = { at: Date.now(), signedIn: true, families: offered }
  }
  writeState({ ...readState(), probes })
}

/** Usage as the poller caches it: percent used on the 5h window, or explicit rows. */
function usage(byAccount) {
  const providers = {}
  for (const [name, used] of Object.entries(byAccount)) {
    const rows = Array.isArray(used) ? used : [{ label: "5h", used }]
    providers[`claude-agent@${name}`] = { name: `Claude · ${name}`, rows, note: "plan team, premium seat", fetchedAt: NOW }
  }
  writeCache({ providers })
}

const quota = (message = "You've hit your 5-hour limit", retryAfterMs = 2 * HOUR) => ({ type: "provider.quota", message, retryAfterMs })
const notices = () => readState().notices.map((n) => n.text)

let chat = 0
const newChat = () => `ses_test_${++chat}`

beforeEach(() => {
  for (const entry of readdirSync(home)) if (entry.startsWith(".claude")) rmSync(join(home, entry), { recursive: true, force: true })
  writeState({})
  writeCache({ providers: {} })
})

test("an account is a ~/.claude-<name> folder that holds a login", () => {
  login("work")
  login("home")
  mkdirSync(join(home, ".claude-worktrees")) // Claude Code and other tools keep unrelated folders with this prefix
  symlinkSync(join(home, ".claude-work"), join(home, ".claude-alias")) // a second name for one login is not a second account
  assert.deepEqual(listAccounts().map((a) => a.name).sort(), ["alias", "home"])
})

test("~/.claude is an account only when it is a separate login next to named accounts", () => {
  const plain = join(home, ".claude")
  const loginAt = (dir) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { refreshToken: "test" } }))
  }
  // Alone it is not an account: with one login there is nothing to choose, and nothing may change.
  loginAt(plain)
  assert.deepEqual(listAccounts(), [])
  // Requests that are not routed run on ~/.claude, so next to named accounts its usage must stay visible.
  login("home")
  assert.deepEqual(listAccounts().map((a) => [a.name, a.dir]), [["home", join(home, ".claude-home")], ["default", plain]])
  // As a symlink to the account in use (the old way of switching) it is that account, not a second one.
  rmSync(plain, { recursive: true })
  symlinkSync(join(home, ".claude-home"), plain)
  assert.deepEqual(listAccounts().map((a) => a.name), ["home"])
})

test("only the newest model of each family gets per-account models", () => {
  const families = latestPerFamily([
    { value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5" },
    { value: "opus", displayName: "Opus 5.5", resolvedModel: "claude-opus-5-5", supportedEffortLevels: ["high"] },
    { value: "claude-opus-4-8", displayName: "Opus 4.8", resolvedModel: "claude-opus-4-8" },
    { value: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", resolvedModel: "claude-haiku-4-5-20251001" },
    { value: "haiku", displayName: "Haiku 5.5", resolvedModel: "claude-haiku-5-5" },
    // The date at the end of an id is not a version: Sonnet 5 of 2026-03-01 is older than Sonnet 5.5.
    { value: "sonnet", displayName: "Sonnet 5.5", resolvedModel: "claude-sonnet-5-5" },
    { value: "claude-sonnet-5-20260301", displayName: "Sonnet 5", resolvedModel: "claude-sonnet-5-20260301" },
    { value: "claude-mythos-5-1", displayName: "Mythos 5.1", resolvedModel: "claude-mythos-5-1" },
    { value: "claude-mythos-5-2", displayName: "Mythos 5.2", resolvedModel: "claude-mythos-5-2" },
  ])
  assert.deepEqual(
    Object.fromEntries(Object.entries(families).map(([family, m]) => [family, m.modelID])),
    { opus: "opus", haiku: "haiku", sonnet: "sonnet", mythos: "claude-mythos-5-2" },
  )
  assert.deepEqual(families.opus, { modelID: "opus", name: "Opus 5.5", efforts: ["high"] })
})

test("every signed-in account gets a model per family it offers, and each family one plain id", () => {
  accounts({ home: BASIC, work: WITH_MYTHOS })
  login("old", { expired: true })
  writeState({ ...readState(), probes: { ...readState().probes, old: { at: NOW, signedIn: false, families: {} } } })
  const ids = claudeModels().map((m) => m.id)
  assert.deepEqual(ids, ["opus@home", "sonnet@home", "opus@work", "sonnet@work", "mythos@work", "opus", "sonnet", "mythos"])
  assert.equal(claudeModels().find((m) => m.id === "mythos@work").configDir, join(home, ".claude-work"))
})

test("a new chat starts on the account with the most headroom and stays there", () => {
  accounts({ home: BASIC, work: BASIC })
  usage({ home: 70, work: 20 })
  const id = newChat()
  assert.equal(routeModel(id, "opus", NOW), "opus@work")
  // Moving a running chat to another account throws away its prompt cache, so it stays even when another account
  // now looks better.
  usage({ home: 5, work: 60 })
  assert.equal(routeModel(id, "opus", NOW + MIN), "opus@work")
  assert.equal(routeModel(newChat(), "opus", NOW + MIN), "opus@home")
})

test("chats that start together spread over the accounts", () => {
  // Parallel subagents all see the same usage numbers. Without counting the chats already placed, every one of
  // them would land on the same account.
  accounts({ home: BASIC, work: BASIC })
  usage({ home: 10, work: 12 })
  const placed = [newChat(), newChat(), newChat(), newChat()].map((id) => routeModel(id, "opus", NOW))
  assert.deepEqual(placed.sort(), ["opus@home", "opus@home", "opus@work", "opus@work"])
})

test("a family goes only to accounts that offer it", () => {
  accounts({ home: BASIC, work: WITH_MYTHOS })
  usage({ home: 1, work: 90 })
  assert.equal(routeModel(newChat(), "mythos", NOW), "mythos@work")
  // A chat that sits on an account without the family moves for that request instead of failing.
  const id = newChat()
  assert.equal(routeModel(id, "opus", NOW), "opus@home")
  assert.equal(routeModel(id, "mythos", NOW), "mythos@work")
})

test("a usage window named after another family does not count", () => {
  accounts({ home: BASIC, work: BASIC })
  usage({ home: [{ label: "5h", used: 10 }, { label: "7d Opus", used: 100 }], work: 40 })
  assert.equal(routeModel(newChat(), "sonnet", NOW), "sonnet@home")
  assert.equal(routeModel(newChat(), "opus", NOW), "opus@work")
})

test("only plain ids of known families are routed, and never to a signed-out account", () => {
  accounts({ home: BASIC, work: BASIC })
  usage({ home: 50, work: 0 })
  login("work", { expired: true })
  assert.equal(routeModel(newChat(), "opus", NOW), "opus@home")
  assert.equal(routeModel(newChat(), "opus@work", NOW), undefined) // the user pinned an account
  assert.equal(routeModel(newChat(), "claude-opus-4-8", NOW), undefined) // an older version has no per-account models
  // A per-account model that OpenCode has not registered yet cannot be used, however good its account looks.
  usage({ home: 50, work: 0 })
  login("work")
  assert.equal(routeModel(newChat(), "opus", NOW, (candidate) => candidate !== "opus@work"), "opus@home")
})

test("a chat whose account hits its limit moves to the next account, which the user is told", () => {
  accounts({ home: BASIC, work: BASIC })
  usage({ home: 10, work: 30 })
  const id = newChat()
  assert.equal(routeModel(id, "opus", NOW), "opus@home")

  assert.equal(failover(id, "opus@home", quota(), NOW), true)
  assert.equal(routeModel(id, "opus", NOW), "opus@work")
  assert.match(notices().at(-1), /"home" hit its limit \(resets in 2h00\)\. This chat continues on "work"\./)

  // Until the limit resets, new chats avoid the account although its cached usage still looks low.
  assert.equal(routeModel(newChat(), "opus", NOW + HOUR), "opus@work")
  assert.equal(routeModel(newChat(), "opus", NOW + 2 * HOUR + MIN), "opus@home")
})

test("a limit on one family leaves the account's other families in use", () => {
  accounts({ home: BASIC, work: BASIC })
  usage({ home: 10, work: 30 })
  const id = newChat()
  routeModel(id, "opus", NOW)
  assert.equal(failover(id, "opus@home", quota("Claude Code subscription limit reached (seven day opus).", 5 * DAY), NOW), true)
  assert.equal(routeModel(newChat(), "opus", NOW), "opus@work")
  assert.equal(routeModel(newChat(), "sonnet", NOW), "sonnet@home")

  // A later, shorter limit on another family must not replace the first: Opus stays away for its five days.
  const other = newChat()
  routeModel(other, "sonnet", NOW)
  assert.equal(failover(other, "sonnet@home", quota("Claude Code subscription limit reached (seven day sonnet).", HOUR), NOW), true)
  assert.equal(routeModel(newChat(), "sonnet", NOW + 2 * HOUR), "sonnet@home")
  assert.equal(routeModel(newChat(), "opus", NOW + 2 * HOUR), "opus@work")
})

test("a family the seat cannot pay for is set aside without locking the account out", () => {
  // Seen on a standard seat: Claude Code offers Fable, but the seat pays for it with usage credits. Out of
  // credits, the request fails as a limit that resets weeks later. The account's plan is untouched, so its
  // other families must stay in use, and Fable must go to the accounts that do include it.
  accounts({ home: WITH_FABLE, work: WITH_FABLE })
  usage({ home: 0, work: 30 })
  const id = newChat()
  assert.equal(routeModel(id, "fable", NOW), "fable@home")
  const error = quota("You're out of usage credits. Switch to another model to continue. Resets at 1/1/2027, 1:00:00 AM GMT+1.", 16 * DAY)
  assert.equal(failover(id, "fable@home", error, NOW), true)
  assert.equal(routeModel(id, "fable", NOW), "fable@work")
  assert.match(notices().at(-1), /"home" hit its fable limit \(resets in 16d0h\)/)
  assert.equal(routeModel(newChat(), "fable", NOW + DAY), "fable@work")
  assert.equal(routeModel(newChat(), "opus", NOW + DAY), "opus@home")
})

test("one request for a model only another account has does not move the chat", () => {
  // A chat on "home" asks Mythos one question, which only "work" has. If that moved the chat, its next Opus
  // request would start on "work" without the prompt cache the chat has built on "home".
  accounts({ home: BASIC, work: WITH_MYTHOS })
  usage({ home: 10, work: 50 })
  const id = newChat()
  assert.equal(routeModel(id, "opus", NOW), "opus@home")
  assert.equal(routeModel(id, "mythos", NOW), "mythos@work")
  assert.equal(routeModel(id, "opus", NOW), "opus@home")
  assert.equal(readState().sessions[id].account, "home")
})

test("a family at its limit on the chat's account goes to one other account, and stays there", () => {
  // The chat keeps its account for everything else. The family that cannot run there must not be placed anew
  // on every request: with three accounts it would hop between the other two as their usage moves, and lose
  // its prompt cache each time.
  accounts({ home: BASIC, work: BASIC, spare: BASIC })
  usage({ home: 10, work: 30, spare: 40 })
  const id = newChat()
  assert.equal(routeModel(id, "opus", NOW), "opus@home")
  assert.equal(failover(id, "opus@home", quota("You've hit your limit for seven day opus"), NOW), true)
  assert.equal(routeModel(id, "opus", NOW), "opus@work")
  usage({ home: 10, work: 60, spare: 40 })
  assert.equal(routeModel(id, "opus", NOW + MIN), "opus@work")
  assert.equal(routeModel(id, "sonnet", NOW + MIN), "sonnet@home")

  // That other account running out as a whole moves the family on, and still not the chat.
  assert.equal(failover(id, "opus@work", quota(), NOW + MIN), true)
  assert.equal(routeModel(id, "opus", NOW + MIN), "opus@spare")
  assert.equal(routeModel(id, "sonnet", NOW + MIN), "sonnet@home")
})

test("a sign-out found while Claude Code was answering is not undone by that answer", async () => {
  // A request finds the account signed out while a check of its models is running. The check began earlier and
  // still says "signed in"; if it won, new chats would be sent to the dead account again.
  accounts({ home: BASIC })
  const probe = async () => {
    const state = readState()
    state.probes.home = { ...state.probes.home, signedIn: false, at: Date.now() + 1 }
    writeState(state)
    return { signedIn: true, families: BASIC }
  }
  await refreshProbes({ force: true, probe })
  assert.equal(readState().probes.home.signedIn, false)
})

test("a sign-in that finishes while a check is failing is asked about again", async () => {
  // Dated by its end, the failed check would look newer than the login and hide it until the next retry.
  const dir = login("home")
  writeState({ ...readState(), probes: { home: { at: Date.now() - HOUR, signedIn: false, families: {}, error: "old" } } })
  const failing = async () => {
    await new Promise((done) => setTimeout(done, 20))
    const now = new Date()
    utimesSync(join(dir, ".credentials.json"), now, now) // the sign-in finishes here
    await new Promise((done) => setTimeout(done, 20))
    throw new Error("Claude Code did not answer in time")
  }
  await refreshProbes({ probe: failing })
  const asked = []
  await refreshProbes({ probe: async (d) => (asked.push(d), { signedIn: true, families: BASIC }) })
  assert.deepEqual(asked, [dir])
  assert.equal(readState().probes.home.signedIn, true)
})

test("with every account set aside after a limit, Claude is reported as constrained", () => {
  // The last usage reading can be low or old. Saying nothing would send the next delegation into the failure.
  accounts({ home: BASIC, work: BASIC })
  usage({ home: 10, work: 20 })
  const until = NOW + HOUR
  writeState({ ...readState(), limited: { home: { until, reason: "hit its limit" }, work: { until, reason: "hit its limit" } } })
  assert.deepEqual(constrained(80, NOW), ["Claude (claude-agent): every account is at its limit"])
  // The MultimodelCooperation skill reads the percentage from the line that names the provider.
  assert.match(describe(NOW).split("\n").find((line) => line.includes('"claude-agent"')), /100% used/)
})

test("a chat's title request does not stop its replies from moving", () => {
  // OpenCode makes the title of a chat with a small model while the reply is being made with the chosen one.
  // Both are routed for the same chat, and the reply must still count as routed when its account runs out.
  accounts({ home: BASIC, work: BASIC })
  usage({ home: 10, work: 30 })
  const id = newChat()
  assert.equal(routeModel(id, "opus", NOW), "opus@home")
  assert.equal(routeModel(id, "sonnet", NOW), "sonnet@home")
  assert.equal(failover(id, "opus@home", quota(), NOW), true)
  assert.equal(routeModel(id, "opus", NOW), "opus@work")
})

test("a chat is not moved to a model that cannot be used, which would retry in a circle", () => {
  // The retry after a move is routed again. If the move went to a model that routing then rejects, the retry
  // would land on the failed account and fail the same way, again and again.
  accounts({ home: BASIC, work: BASIC })
  usage({ home: 10, work: 30 })
  const registered = (candidate) => !candidate.endsWith("@work")
  const id = newChat()
  assert.equal(routeModel(id, "opus", NOW, registered), "opus@home")
  assert.equal(failover(id, "opus@home", quota(), NOW, registered), false)
})

test("a pinned account is never left, and other failures do not move a chat", () => {
  accounts({ home: BASIC, work: BASIC })
  usage({ home: 10, work: 30 })
  const pinned = newChat()
  routeModel(pinned, "opus@home", NOW)
  assert.equal(failover(pinned, "opus@home", quota(), NOW), false)

  // A chat that was placed automatically and is then pinned by the user to that same account stays, too.
  const later = newChat()
  assert.equal(routeModel(later, "opus", NOW), "opus@home")
  routeModel(later, "opus@home", NOW)
  assert.equal(failover(later, "opus@home", quota(), NOW), false)

  const id = newChat()
  routeModel(id, "opus", NOW)
  assert.equal(failover(id, "opus@home", { type: "provider.unknown", message: "Anthropic is overloaded (529)." }, NOW), false)
  assert.equal(routeModel(id, "opus", NOW), "opus@home")
  assert.deepEqual(notices(), [])
})

test("with every account at its limit the chat is not retried and the limit error stays visible", () => {
  accounts({ home: BASIC, work: WITH_MYTHOS })
  const id = newChat()
  assert.equal(routeModel(id, "mythos", NOW), "mythos@work")
  assert.equal(failover(id, "mythos@work", quota(), NOW), false)
  assert.match(notices().at(-1), /"work" hit its limit .* no other account offers mythos/)
  // The next request still goes somewhere, so the user sees the real limit message instead of a routing error.
  assert.equal(routeModel(id, "mythos", NOW), "mythos@work")
})

test("an account that Claude Code reports as signed out is set aside until it is signed in again", async () => {
  accounts({ home: BASIC, work: BASIC })
  usage({ home: 10, work: 30 })
  const id = newChat()
  routeModel(id, "opus", NOW)
  const error = { type: "provider.unknown", message: "Claude Code is not logged in. Run `claude auth login` in a terminal." }
  const failedAt = Date.now()
  assert.equal(failover(id, "opus@home", error, failedAt), true)
  assert.equal(routeModel(id, "opus", failedAt), "opus@work")
  assert.match(notices().at(-1), /"home" is signed out/)
  assert.equal(routeModel(newChat(), "opus", failedAt), "opus@work")

  // A new sign-in, by any way, rewrites the login file. That alone must bring the account back: nobody should
  // have to wait out a timer after signing in.
  const probe = async () => ({ signedIn: true, families: BASIC })
  assert.equal(await refreshProbes({ probe }), false)
  const file = join(home, ".claude-home", ".credentials.json")
  utimesSync(file, new Date(failedAt + MIN), new Date(failedAt + MIN))
  assert.equal(await refreshProbes({ probe }), true)
  assert.equal(routeModel(newChat(), "opus", failedAt + MIN), "opus@home")
})

test("model lists are read from Claude Code once per account and survive a failed read", async () => {
  login("home")
  login("work")
  login("old", { expired: true })
  const asked = []
  const probe = async (dir) => {
    asked.push(dir.split("-").at(-1))
    return { signedIn: true, families: dir.endsWith("work") ? WITH_MYTHOS : BASIC }
  }

  assert.equal(await refreshProbes({ probe }), true)
  // A signed-out account is not asked: starting Claude Code for it cannot tell anything new.
  assert.deepEqual(asked.sort(), ["home", "work"])
  assert.equal(readState().probes.old.signedIn, false)
  assert.ok(claudeModels().some((m) => m.id === "mythos@work"))

  // Nothing is due right after, so calling this on every turn starts no processes.
  assert.equal(await refreshProbes({ probe }), false)
  assert.equal(asked.length, 2)

  // Claude Code failing to start once must not remove an account's models from the picker.
  const failing = async () => {
    throw new Error("spawn failed")
  }
  assert.equal(await refreshProbes({ force: true, probe: failing }), true)
  assert.ok(claudeModels().some((m) => m.id === "mythos@work"))
})

test("the usage tool reports each account, and Claude counts as constrained only when every account is", () => {
  accounts({ home: BASIC, work: WITH_MYTHOS })
  usage({ home: 95, work: 40 })
  const text = describe(NOW)

  // The MultimodelCooperation skill reads the first line that names the provider id in quotes: the highest
  // "N% used" on it is the provider's usage, and "premium seat" allows Fable. With several accounts that line must
  // describe the account a plain model id would use, or the skill would call Claude constrained at 95%.
  const line = text.split("\n").find((l) => l.includes('"claude-agent"'))
  assert.deepEqual([...line.matchAll(/(\d+)% used/g)].map((m) => m[1]), ["40"])
  assert.match(line, /premium seat/)
  assert.match(text, /account "home": models opus, sonnet; 5h 95% used/)
  assert.match(text, /account "work": models opus, sonnet, mythos; 5h 40% used/)
  assert.deepEqual(constrained(80, NOW), [])

  usage({ home: 95, work: 85 })
  assert.deepEqual(constrained(80, NOW), ['Claude (claude-agent) on every account, least used "work" 5h at 85%'])
})
