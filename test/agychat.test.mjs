import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, test } from "node:test"

// As in agy.test.mjs: a scratch home and cache directory, and nothing starts agy. The server under test is real
// and is spoken to over HTTP, the way OpenCode does.
const home = mkdtempSync(join(tmpdir(), "opencode-plugin-agychat-"))
process.env.HOME = home
process.env.XDG_CACHE_HOME = join(home, ".cache")
after(() => rmSync(home, { recursive: true, force: true }))

const { readAgyState, writeAgyState, writeCache, writeState } = await import("../store.mjs")
const { askAgy } = await import("../agy.mjs")
const { chatModels, startGateway, turn } = await import("../agychat.mjs")

const NOW = Date.now()
const MODELS = { "gemini-test-low": "Gemini Test (Low)", "gemini-test-high": "Gemini Test (High)", "gemini-test-medium": "Gemini Test (Medium)" }

function accounts(models) {
  const probes = {}
  for (const [name, offered] of Object.entries(models)) {
    const dir = join(home, `.agy-${name}`, ".gemini", "antigravity-cli")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "antigravity-oauth-token-unified"), "test")
    probes[name] = { at: Date.now(), signedIn: true, models: offered }
  }
  writeAgyState({ probes, limited: {} })
}

function usage(byAccount) {
  const providers = {}
  for (const [name, used] of Object.entries(byAccount))
    providers[`agy@${name}`] = { name, rows: [{ label: "7d", used, resetsAt: new Date(NOW + 48 * 3600_000).toISOString() }], fetchedAt: NOW }
  writeCache({ providers })
}

beforeEach(() => {
  for (const entry of readdirSync(home)) if (entry.startsWith(".agy")) rmSync(join(home, entry), { recursive: true, force: true })
  writeAgyState({})
  writeState({})
  writeCache({ providers: {} })
})

/** Starts the server with a stand-in for `askAgy` and returns a way to send it a chat request. */
async function gateway(t, ask) {
  const tasks = []
  const server = await startGateway({ ask: (task) => (tasks.push(task), ask(task)) })
  t.after(() => server.close())
  const post = (body, headers = {}) =>
    fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${server.secret}`,
        "x-agy-session": "ses_test",
        "x-agy-cwd": encodeURIComponent("/work/project dir"),
        "x-agy-kind": "primary",
        "x-agy-agent": "build",
        "x-agy-variant": "high",
        ...headers,
      },
      body: JSON.stringify({ model: "gemini-test", stream: true, messages: [{ role: "user", content: "hello" }], ...body }),
    })
  return { post, tasks, server }
}

/** The pieces of a streamed answer: what was thought, what was said. */
async function streamed(response) {
  const text = await response.text()
  const chunks = text.split("\n\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)))
  const deltas = chunks.flatMap((chunk) => chunk.choices.map((choice) => choice.delta))
  return {
    thought: deltas.map((d) => d.reasoning_content ?? "").join(""),
    said: deltas.map((d) => d.content ?? "").join(""),
    finished: chunks.some((chunk) => chunk.choices.some((choice) => choice.finish_reason === "stop")) && text.trimEnd().endsWith("data: [DONE]"),
  }
}

test("agy's models per effort are one model with the efforts as variants", () => {
  // agy lists "gemini-test-high" and so on. Listed like that, the picker would hold accounts x efforts entries.
  accounts({ home: MODELS, work: { "gemini-test-low": "Gemini Test (Low)", "other-model": "Other" } })
  const models = Object.fromEntries(chatModels().map((m) => [m.id, m]))
  assert.deepEqual(Object.keys(models).sort(), ["gemini-test", "gemini-test@home", "gemini-test@work", "other-model", "other-model@work"])
  assert.deepEqual(models["gemini-test@home"], { id: "gemini-test@home", base: "gemini-test", account: "home", name: "Gemini Test", efforts: ["low", "medium", "high"] })
  assert.deepEqual(models["gemini-test@work"].efforts, ["low"])
  assert.deepEqual(models["other-model"].efforts, [])
  // The id without an account offers what any account has, whichever account comes first by name. A turn with
  // "high" then runs on an account that has it.
  accounts({ home: { "gemini-test-low": "Gemini Test (Low)" }, work: MODELS })
  assert.deepEqual(chatModels().find((m) => m.id === "gemini-test").efforts, ["low", "medium", "high"])
})

test("a turn is what the user said since the last answer; the turns before it are history", () => {
  const messages = [
    { role: "system", content: "You are an AI agent running in OpenCode." },
    { role: "user", content: "first question" },
    { role: "assistant", content: "first answer", tool_calls: [] },
    { role: "tool", content: "tool output of another model" },
    { role: "user", content: [{ type: "text", text: "second question" }, { type: "image_url", image_url: { url: "data:..." } }] },
    { role: "user", content: "and one more thing" },
  ]
  const { prompt, history } = turn(messages)
  // OpenCode's system prompt and tool results are not for agy: it is an agent of its own with its own tools.
  assert.equal(prompt, "second question\n[image_url left out]\n\nand one more thing")
  assert.match(history, /User: first question\n\nAssistant: first answer\n\nThe user's next message:$/)
  assert.doesNotMatch(history, /OpenCode|tool output/)
  assert.equal(turn([{ role: "user", content: "hello" }]).prompt, "hello")
  assert.equal(turn([{ role: "user", content: "hello" }]).history, undefined)
})

test("a chat is recognised by what the user said in it, turn by turn", () => {
  // `after` of one turn has to be `before` of the next, or no chat would ever continue its conversation. What
  // the answer says is not part of it: OpenCode may hand an answer back with other spacing than agy wrote it.
  const first = [{ role: "user", content: "hello" }]
  const second = [...first, { role: "assistant", content: " whatever was answered\n" }, { role: "user", content: "more" }]
  assert.equal(turn(second).before, turn(first).after)
  // The same number of messages with another question in it is another chat: a turn was undone and asked anew.
  const redone = [{ role: "user", content: "hello, differently" }, second[1], second[2]]
  assert.notEqual(turn(redone).before, turn(first).after)
  assert.notEqual(turn(second).after, turn(second).before)
})

test("an answer that is empty still ends the turn before it", () => {
  // A turn that failed leaves an answer without text. Skipping it would hand "append X" to agy a second time,
  // as part of the next message.
  const { prompt } = turn([
    { role: "user", content: "append X to the log" },
    { role: "assistant", content: "" },
    { role: "user", content: "check it" },
  ])
  assert.equal(prompt, "check it")
})

test("history is cut to what fits next to the message, oldest first and never mid-character", () => {
  // Message and history reach agy as one argument, which Linux limits to 128 KiB. Too much history would fail
  // the very turn that needs it: the first one on another account.
  const old = "ž".repeat(50_000) // two bytes each
  const { history } = turn([{ role: "user", content: old }, { role: "assistant", content: "the last answer" }, { role: "user", content: "next" }])
  assert.ok(Buffer.byteLength(history) < 61_000)
  assert.match(history, /Assistant: the last answer\n\nThe user's next message:$/)
  assert.doesNotMatch(history, /\uFFFD/)
  // A message that fills the argument by itself leaves no room for history at all.
  assert.equal(turn([{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "x".repeat(119_500) }]).history, undefined)
})

test("a chat turn is answered by agy, in the chat's folder, and streamed as it is written", async (t) => {
  accounts({ home: MODELS })
  const { post, tasks } = await gateway(t, async (task) => {
    task.onStep("run_command npm test")
    task.onText("All tests ")
    task.onText("pass.")
    return { account: "home", text: "All tests pass.", notes: [], conversation: "conv-1" }
  })
  const answer = await streamed(await post())
  assert.deepEqual(answer, { thought: "run_command npm test\n", said: "All tests pass.", finished: true })
  const [task] = tasks
  assert.equal(task.prompt, "hello")
  assert.equal(task.cwd, "/work/project dir")
  // The variant chosen in OpenCode is agy's model for that effort.
  assert.equal(task.model, "gemini-test-high")
  assert.equal(task.write, true)
  assert.equal(task.account, undefined)
  assert.equal(task.conversation, undefined)
})

test("the next turn of a chat continues its agy conversation, on the account that holds it", async (t) => {
  // agy keeps the earlier turns. Without the conversation every turn would start from nothing, or would have to
  // resend the whole chat and pay for it again.
  accounts({ home: MODELS, work: MODELS })
  const { post, tasks } = await gateway(t, async () => ({ account: "work", text: "ok", notes: [], conversation: "conv-7" }))
  await (await post()).text()
  const { seen, ...chat } = readAgyState().chats.ses_test
  assert.deepEqual({ ...chat, at: 0 }, { account: "work", conversation: "conv-7", at: 0 })
  await (await post({ messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "ok" }, { role: "user", content: "and now?" }] })).text()
  assert.deepEqual(tasks[1].conversation, { account: "work", id: "conv-7" })
  assert.equal(tasks[1].prompt, "and now?")
  // Another chat has nothing to continue.
  await (await post({}, { "x-agy-session": "ses_other" })).text()
  assert.equal(tasks[2].conversation, undefined)
})

test("a chat that went on without agy starts a new conversation from the chat as it is", async (t) => {
  // Ask agy, discuss its answer with another model, come back with "implement that". agy's conversation ends at
  // its own answer: continuing it would leave out the discussion the new message refers to. The same holds when
  // turns were undone: the conversation still contains them.
  accounts({ home: MODELS })
  const { post, tasks } = await gateway(t, async () => ({ account: "home", text: "ok", notes: [], conversation: "conv-1" }))
  await (await post()).text()
  const elsewhere = [
    { role: "user", content: "hello" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "is that right?" },
    { role: "assistant", content: "another model: not quite, do B" },
    { role: "user", content: "implement that" },
  ]
  await (await post({ messages: elsewhere })).text()
  assert.equal(tasks[1].conversation, undefined)
  assert.equal(tasks[1].prompt, "implement that")
  assert.match(tasks[1].history, /another model: not quite, do B/)
  // From here the new conversation holds all of it, so the turn after that continues it again.
  await (await post({ messages: [...elsewhere, { role: "assistant", content: "ok" }, { role: "user", content: "thanks" }] })).text()
  assert.deepEqual(tasks[2].conversation, { account: "home", id: "conv-1" })

  // Undone turns: the chat is shorter than what the conversation holds.
  await (await post()).text()
  assert.equal(tasks[3].conversation, undefined)
})

test("a turn that was undone and asked again elsewhere is noticed, though the chat is as long as before", async (t) => {
  // Two turns with agy, the second undone and put to another model in other words, then back to agy. The chat
  // has as many messages as agy's conversation, but the conversation holds a turn the chat no longer has.
  accounts({ home: MODELS })
  const { post, tasks } = await gateway(t, async () => ({ account: "home", text: "ok", notes: [], conversation: "conv-1" }))
  const one = [{ role: "user", content: "hello" }, { role: "assistant", content: "ok" }]
  await (await post({ messages: [one[0]] })).text()
  await (await post({ messages: [...one, { role: "user", content: "do A" }] })).text()
  const redone = [...one, { role: "user", content: "do B instead" }, { role: "assistant", content: "another model did B" }, { role: "user", content: "go on" }]
  await (await post({ messages: redone })).text()
  assert.equal(tasks[1].conversation?.id, "conv-1")
  assert.equal(tasks[2].conversation, undefined)
  assert.match(tasks[2].history, /another model did B/)
})

test("a client that takes the answer in one piece has been shown nothing, so the turn may still move on", async (t) => {
  // askAgy does not start a turn again on another account once part of the answer was handed on. Without
  // streaming nothing is handed on, and it must not look as if it had been.
  accounts({ home: MODELS })
  const { post, tasks } = await gateway(t, async () => ({ account: "home", text: "whole answer", notes: [] }))
  const response = await post({ stream: false })
  assert.equal((await response.json()).choices[0].message.content, "whole answer")
  assert.equal(tasks[0].onText, undefined)
  await (await post()).text()
  assert.equal(typeof tasks[1].onText, "function")
})

test("turns of one chat are answered one after the other", async (t) => {
  // Each turn continues the conversation the turn before it left. Answered at once, both would start a
  // conversation of their own and one of the two would be forgotten.
  accounts({ home: MODELS })
  let active = 0
  let most = 0
  let count = 0
  const { post, tasks } = await gateway(t, async () => {
    most = Math.max(most, ++active)
    await new Promise((done) => setTimeout(done, 50))
    active--
    return { account: "home", text: "ok", notes: [], conversation: `conv-${++count}` }
  })
  const second = [{ role: "user", content: "hello" }, { role: "assistant", content: "ok" }, { role: "user", content: "more" }]
  const both = [post(), new Promise((done) => setTimeout(done, 10)).then(() => post({ messages: second }))]
  await Promise.all(both.map(async (response) => (await response).text()))
  assert.equal(most, 1)
  assert.deepEqual(tasks[1].conversation, { account: "home", id: "conv-1" })
  // Other chats do not wait for it.
  most = 0
  await Promise.all([post({}, { "x-agy-session": "ses_a" }), post({}, { "x-agy-session": "ses_b" })].map(async (response) => (await response).text()))
  assert.equal(most, 2)
})

test("a model with an account in its id keeps the chat on that account", async (t) => {
  accounts({ home: MODELS, work: MODELS })
  const { post, tasks } = await gateway(t, async () => ({ account: "work", text: "ok", notes: [] }))
  await (await post({ model: "gemini-test@work" }, { "x-agy-variant": "" })).text()
  assert.equal(tasks[0].account, "work")
  // Without a variant: medium, not whatever agy would pick by itself.
  assert.equal(tasks[0].model, "gemini-test-medium")
})

test("agents that must not change files chat with a read-only agy", async (t) => {
  // In OpenCode the plan agent cannot edit. agy does not know OpenCode's agents, so the sandbox has to.
  accounts({ home: MODELS })
  const { post, tasks } = await gateway(t, async () => ({ account: "home", text: "ok", notes: [] }))
  await (await post({}, { "x-agy-agent": "plan" })).text()
  await (await post({}, { "x-agy-agent": "build" })).text()
  assert.deepEqual(tasks.map((task) => task.write), [false, true])
})

test("a request that is not a turn of the chat neither joins nor replaces its conversation", async (t) => {
  // OpenCode also sends side requests with the chat's model. Their text must not end up in the conversation, and
  // their answer must not become the conversation the chat continues.
  accounts({ home: MODELS })
  writeAgyState({ ...readAgyState(), chats: { ses_test: { account: "home", conversation: "conv-1", at: Date.now() } } })
  const { post, tasks } = await gateway(t, async () => ({ account: "home", text: "ok", notes: [], conversation: "conv-side" }))
  await (await post({}, { "x-agy-kind": "generate" })).text()
  assert.equal(tasks[0].conversation, undefined)
  assert.equal(tasks[0].write, false)
  assert.equal(readAgyState().chats.ses_test.conversation, "conv-1")
})

test("a failure is shown in the chat: as an error before the answer began, after it otherwise", async (t) => {
  accounts({ home: MODELS })
  let begin = false
  const { post } = await gateway(t, async (task) => {
    if (begin) task.onText("Half an ans")
    throw new Error('agy account "home" hit its limit and no other account is available.')
  })
  const early = await post()
  assert.equal(early.status, 400)
  assert.match((await early.json()).error.message, /"home" hit its limit/)
  begin = true
  const late = await streamed(await post())
  assert.match(late.said, /^Half an ans\n\n\[agy account "home" hit its limit/)
  assert.equal(late.finished, true)
})

test("only OpenCode can use the server: a request without the key is refused", async (t) => {
  // The port is open to every program on the machine, and a request runs an agent that may edit files.
  accounts({ home: MODELS })
  const { post, tasks } = await gateway(t, async () => ({ account: "home", text: "ok", notes: [] }))
  for (const authorization of ["", "Bearer wrong", "Bearer "]) assert.equal((await post({}, { authorization })).status, 401)
  assert.equal(tasks.length, 0)
  assert.equal((await post({ model: "gemini-nope" })).status, 400)
  assert.equal((await post({}, { "x-agy-session": "" })).status, 400)
  assert.equal(tasks.length, 0)
})

test("stopping the chat stops agy", async (t) => {
  accounts({ home: MODELS })
  let signal
  const { post } = await gateway(t, (task) => {
    signal = task.signal
    task.onText("working")
    return new Promise((_, reject) => task.signal.addEventListener("abort", () => reject(task.signal.reason)))
  })
  const response = await post()
  await response.body.cancel() // what OpenCode does when the user interrupts
  for (let i = 0; i < 100 && !signal.aborted; i++) await new Promise((done) => setTimeout(done, 20))
  assert.equal(signal.aborted, true)
})

// ---- askAgy with a conversation ----------------------------------------------

const result = (text, conversation) => JSON.stringify({ event: "result", result: { status: "SUCCESS", response: text, conversation_id: conversation } })
const error = (message) => JSON.stringify({ event: "result", result: { status: "ERROR", error: message } })

/** Stands in for agy: `replies(account, args)` gives the lines a run prints. */
function agent(replies) {
  const runs = []
  const run = async (dir, args, options) => {
    const account = dir.slice(dir.lastIndexOf(".agy-") + 5)
    runs.push({ account, args })
    const lines = replies(account, args)
    for (const line of lines) options.onLine(line)
    return { code: lines.some((line) => line.includes('"ERROR"')) ? 1 : 0, stdout: "", stderr: "", timedOut: false }
  }
  return { run, runs }
}
const flag = (run, name) => (run.args.includes(name) ? run.args[run.args.indexOf(name) + 1] : undefined)
const CHAT = { prompt: "and now?", history: "EARLIER TURNS", cwd: home, conversation: { account: "work", id: "conv-7" } }

test("a chat stays on its account and continues the conversation there, with only the new message", async () => {
  // "home" has more quota left, but the conversation is on "work". Moving would lose what agy knows of the chat.
  accounts({ home: MODELS, work: MODELS })
  usage({ home: 0, work: 50 })
  const stand = agent(() => [result("ok", "conv-7")])
  const answer = await askAgy(CHAT, { run: stand.run })
  assert.deepEqual([answer.account, answer.conversation], ["work", "conv-7"])
  assert.equal(flag(stand.runs[0], "--conversation"), "conv-7")
  assert.equal(flag(stand.runs[0], "-p"), "and now?")
})

test("on another account the chat starts a new conversation that begins with what was said so far", async () => {
  accounts({ home: MODELS, work: MODELS })
  const stand = agent((account) => (account === "work" ? [error("You've reached your quota limit.")] : [result("ok", "conv-new")]))
  const answer = await askAgy(CHAT, { run: stand.run })
  assert.deepEqual([answer.account, answer.conversation], ["home", "conv-new"])
  assert.equal(flag(stand.runs[1], "--conversation"), undefined)
  assert.equal(flag(stand.runs[1], "-p"), "EARLIER TURNS\n\nand now?")

  // The account is still at its limit for the turn after that: the chat does not go back to fail there again.
  const next = agent(() => [result("ok", "conv-new")])
  await askAgy(CHAT, { run: next.run })
  assert.deepEqual(next.runs.map((r) => r.account), ["home"])
})

test("when agy no longer has the conversation, the turn starts a new one on the same account", async () => {
  // agy's conversations can be cleaned up. The chat must go on, not fail on every turn from then on.
  accounts({ work: MODELS })
  const stand = agent((account, args) => (args.includes("--conversation") ? [error('conversation "conv-7" not found')] : [result("ok", "conv-new")]))
  const answer = await askAgy(CHAT, { run: stand.run })
  assert.deepEqual(stand.runs.map((r) => [r.account, flag(r, "--conversation"), flag(r, "-p")]), [
    ["work", "conv-7", "and now?"],
    ["work", undefined, "EARLIER TURNS\n\nand now?"],
  ])
  assert.equal(answer.conversation, "conv-new")
  assert.deepEqual(readAgyState().limited, {})
})

test("a lost conversation is only a reason to start again before agy has done anything", async () => {
  // Starting again repeats the turn. That is free while agy has only said that it does not know the
  // conversation, and it is a second edit once it has used a tool.
  accounts({ work: MODELS })
  const tool = JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "write_file", tool_info: { parameters: {} } } })
  const stand = agent(() => [tool, error('conversation "conv-7" not found')])
  await assert.rejects(askAgy({ ...CHAT, write: true }, { run: stand.run }), /"work" failed: conversation "conv-7" not found/)
  assert.equal(stand.runs.length, 1)
})

test("an answer that has begun is not followed by a second answer from another account", async () => {
  // What agy wrote is already in the chat. A second account would answer from the start, and the chat would
  // show the half answer with a whole one behind it.
  accounts({ home: MODELS, work: MODELS })
  const delta = JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "The cause is" } })
  const stand = agent((account) => (account === "work" ? [delta, error("You've reached your quota limit.")] : [result("ok", "c")]))
  await assert.rejects(askAgy({ ...CHAT, onText: () => {} }, { run: stand.run }), /"work" hit its limit in the middle of its answer\./)
  assert.deepEqual(stand.runs.map((r) => r.account), ["work"])
  // A caller that only takes the final answer has shown nothing yet, so it still moves on.
  writeAgyState({ ...readAgyState(), limited: {} })
  const quiet = agent((account) => (account === "work" ? [delta, error("You've reached your quota limit.")] : [result("ok", "c")]))
  assert.equal((await askAgy(CHAT, { run: quiet.run })).account, "home")
})

test("a message too long for one argument is refused with the reason, before anything is started", async () => {
  accounts({ work: MODELS })
  const stand = agent(() => [result("ok", "c")])
  await assert.rejects(askAgy({ prompt: "x".repeat(130_000), cwd: home }, { run: stand.run }), /too long for agy: 130 kB, and it takes 120 kB/)
  assert.equal(stand.runs.length, 0)
})

test("the answer is handed on while it is written", async () => {
  accounts({ work: MODELS })
  const delta = (text) => JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: text } })
  const tool = JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: join(home, "src", "a.js") } } } })
  const stand = agent(() => [delta("Look"), tool, delta("ing done."), result("Looking done.", "c")])
  const seen = []
  await askAgy({ prompt: "x", cwd: home, onText: (text) => seen.push(text), onStep: (text) => seen.push(`[${text}]`) }, { run: stand.run })
  // A file in the project is named by its path there, which is short enough to read in the progress line.
  assert.deepEqual(seen, ["Look", "[read_file src/a.js]", "ing done."])
})
