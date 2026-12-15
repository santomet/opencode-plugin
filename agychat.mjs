// agy as a model in OpenCode's model list.
//
// OpenCode reaches a model over HTTP. This is a small server on this machine that speaks the API OpenCode uses
// for "OpenAI-compatible" providers, and answers every turn of a chat by running agy (agy.mjs).
//
// agy stays an agent of its own, which is what Google's terms ask for: it gets the user's message and nothing
// else. OpenCode's system prompt and tools are left out, agy uses its own tools, and it keeps the conversation
// itself; OpenCode shows it. A chat stays on one account, because agy keeps conversations per account.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import { askAgy, listAgyAccounts, MAX_MINUTES, PROMPT_BYTES } from "./agy.mjs"
import { readAgyState, writeAgyState } from "./store.mjs"

const DAY = 24 * 60 * 60_000
const CHAT_TTL_MS = 14 * DAY
const HISTORY_BYTES = 60_000 // of earlier turns handed to a new agy conversation; the oldest are dropped first
const MAX_BODY = 50_000_000
// OpenCode agents that must not change files. A chat with them runs agy read-only.
const READ_ONLY_AGENTS = new Set(["plan", "explore"])

// ---- Models -----------------------------------------------------------------

// agy lists one model per reasoning effort: "gemini-4-hydrogen-high". OpenCode shows efforts as variants of one.
const EFFORT = /^(.+)-(none|low|medium|high|xhigh|max)$/
const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"]

/**
 * The models to offer: one per account and model, then one plain id per model that picks the account itself.
 * @returns {{ id: string, base: string, account?: string, name: string, efforts: string[] }[]}
 */
export function chatModels() {
  const { probes } = readAgyState()
  const out = []
  const plain = new Map()
  for (const account of listAgyAccounts()) {
    const probe = probes[account.name]
    if (!probe?.signedIn) continue
    const bases = new Map()
    for (const [id, name] of Object.entries(probe.models ?? {})) {
      const match = EFFORT.exec(id)
      const base = match ? match[1] : id
      const entry = bases.get(base) ?? { name: String(name).replace(/\s*\([^)]*\)\s*$/, ""), efforts: [] }
      if (match) entry.efforts.push(match[2])
      bases.set(base, entry)
    }
    for (const [base, entry] of bases) {
      out.push({ ...entry, efforts: sorted(entry.efforts), id: `${base}@${account.name}`, base, account: account.name })
      // The plain id offers every effort some account has; a turn then runs on an account that has the one chosen.
      const all = plain.get(base) ?? { ...entry, efforts: [], id: base, base }
      plain.set(base, { ...all, efforts: sorted([...new Set([...all.efforts, ...entry.efforts])]) })
    }
  }
  return [...out, ...plain.values()]
}

const sorted = (efforts) => efforts.toSorted((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b))

/** agy's own id for a model and effort. Without an effort: medium, or else the first one there is. */
const agyModel = (model, effort) =>
  model.efforts.length ? `${model.base}-${model.efforts.includes(effort) ? effort : model.efforts.includes("medium") ? "medium" : model.efforts[0]}` : model.base

// ---- A turn -----------------------------------------------------------------

/** The text of a message. OpenCode sends a string or a list of parts; what is not text is named, not sent. */
function textOf(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part) => (part?.type === "text" ? part.text : part?.type ? `[${part.type} left out]` : "")).join("\n")
}

/** The end of a text, in at most `bytes` bytes of UTF-8 and without half a character at its start. */
const tail = (text, bytes) => (Buffer.byteLength(text) <= bytes ? text : Buffer.from(text).subarray(-bytes).toString().replace(/^\uFFFD+/, ""))

/**
 * A short value that stands for a stretch of a chat: who spoke in which order, and what the user said. What agy
 * answered is left out, because OpenCode may not hand an answer back letter for letter.
 */
const print = (said) => createHash("sha256").update(JSON.stringify(said.map((m) => (m.role === "user" ? m.text : null)))).digest("hex").slice(0, 16)

/**
 * What a request asks: everything the user said since the last answer, and the turns before it as text.
 * @param {{ role: string, content: unknown }[]} messages as OpenCode sends them, system prompt included
 * @returns {{ prompt: string, history?: string, before: string, after: string }} `before` stands for the chat
 *   up to the new messages, `after` for the chat once they are answered (see `print`)
 */
export function turn(messages) {
  const said = (Array.isArray(messages) ? messages : [])
    .filter((m) => m?.role === "user" || m?.role === "assistant")
    .map((m) => ({ role: m.role, text: textOf(m.content).trim() }))
  // The last answer is where the new part begins, also when that answer is empty (a turn that failed).
  const before = said.findLastIndex((m) => m.role === "assistant") + 1
  const prompt = said.slice(before).map((m) => m.text).filter(Boolean).join("\n\n")
  const earlier = said.slice(0, before).filter((m) => m.text).map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.text}`).join("\n\n")
  const prints = { before: print(said.slice(0, before)), after: print([...said, { role: "assistant" }]) }
  if (!earlier) return { prompt, ...prints }
  // Prompt and history go to agy as one argument of limited size. The message comes first, history gets the rest.
  const room = Math.min(HISTORY_BYTES, PROMPT_BYTES - Buffer.byteLength(prompt) - 1000)
  if (room <= 0) return { prompt, ...prints }
  return {
    prompt,
    history: `This chat started before you joined it. What was said so far:\n\n${tail(earlier, room)}\n\nThe user's next message:`,
    ...prints,
  }
}

/** @param seen what the conversation holds: the chat up to and with the answer just given (see `print`) */
function remember(sessionID, account, conversation, seen, now) {
  const state = readAgyState()
  for (const [id, chat] of Object.entries(state.chats)) if (now - chat.at > CHAT_TTL_MS) delete state.chats[id]
  state.chats[sessionID] = { account, conversation, seen, at: now }
  writeAgyState(state)
}

// ---- The server -------------------------------------------------------------

const header = (req, name) => {
  const value = req.headers[name]
  return typeof value === "string" ? value : undefined
}

async function body(req) {
  req.setEncoding("utf8") // as text: a character split over two chunks must not be decoded in halves
  let text = ""
  for await (const chunk of req) {
    text += chunk
    if (text.length > MAX_BODY) throw new Error("request too large")
  }
  return JSON.parse(text)
}

/**
 * Starts the server on a free port of this machine only.
 * @param {{ ask?: typeof askAgy, after?: () => void }} [deps] `after` is called when a turn has ended
 * @returns {Promise<{ port: number, secret: string, close: () => void }>} `secret` is the API key to send
 */
export async function startGateway({ ask = askAgy, after = () => {} } = {}) {
  // Other programs on this machine can reach the port, so every request has to carry a key made here.
  const secret = randomBytes(24).toString("hex")
  const allowed = Buffer.from(`Bearer ${secret}`)
  // The turn each chat is in. A chat's turns are answered one after the other: each continues the conversation
  // the one before it left, and two at once would start two conversations and keep one of them.
  const turns = new Map()
  const inOrder = (sessionID, answer) => {
    const mine = (turns.get(sessionID) ?? Promise.resolve()).then(answer, answer)
    turns.set(sessionID, mine)
    return mine.finally(() => turns.get(sessionID) === mine && turns.delete(sessionID))
  }

  async function handle(req, res) {
    const given = Buffer.from(header(req, "authorization") ?? "")
    if (given.length !== allowed.length || !timingSafeEqual(given, allowed)) return refuse(res, 401, "wrong key")
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) return refuse(res, 404, "not found")
    const request = await body(req)
    const model = chatModels().find((m) => m.id === request.model)
    if (!model) return refuse(res, 400, `agy has no model "${request.model}". The accounts' models may have changed: /santometplugin refresh.`)
    const asked = turn(request.messages)
    if (!asked.prompt) return refuse(res, 400, "There is no new message to answer.")

    // Added by the plugin's request hook (agy.ts): which chat this is, where it works, and with which agent.
    const sessionID = header(req, "x-agy-session")
    const cwd = decodeURIComponent(header(req, "x-agy-cwd") ?? "")
    if (!sessionID || !cwd) return refuse(res, 400, "The request does not say which chat it belongs to, or in which folder.")
    // Only a chat's own turns belong to its agy conversation; other requests with its model are asked on the side.
    const primary = header(req, "x-agy-kind") === "primary"
    const abort = new AbortController()
    res.on("close", () => res.writableEnded || abort.abort(new Error("cancelled")))
    const task = {
      model: agyModel(model, header(req, "x-agy-variant")),
      account: model.account,
      write: primary && !READ_ONLY_AGENTS.has(header(req, "x-agy-agent")),
      cwd,
      minutes: MAX_MINUTES,
      signal: abort.signal,
    }
    const reply = () => answer(res, { request, asked, task, sessionID, primary })
    return primary ? inOrder(sessionID, reply) : reply()
  }

  async function answer(res, { request, asked, task, sessionID, primary }) {
    if (task.signal.aborted) return res.destroy() // stopped while an earlier turn of the chat was answered
    // The conversation holds the chat up to its last answer. If the chat has moved on since, with another model
    // or by undoing or redoing turns, it no longer matches, and the turn starts a new one from the chat as it is.
    const stored = primary ? readAgyState().chats[sessionID] : undefined
    const chat = stored?.seen === asked.before ? stored : undefined
    const stream = request.stream !== false
    let wrote = false
    const send = (delta, finish = null) => {
      if (!stream) return
      if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      const chunk = { id: "agy", object: "chat.completion.chunk", created: 0, model: request.model, choices: [{ index: 0, delta, finish_reason: finish }] }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    }
    try {
      const result = await ask({
        ...task,
        prompt: asked.prompt,
        history: asked.history,
        conversation: chat && { account: chat.account, id: chat.conversation },
        // What agy does is shown the way a model's thinking is; what it says is the answer. A client that wants
        // the answer in one piece is shown nothing on the way, so there is nothing to hand on.
        ...(stream && {
          onStep: (text) => send({ reasoning_content: `${text}\n` }),
          onText: (text) => {
            wrote = true
            send({ content: text })
          },
        }),
      })
      // The conversation now holds every message of the request and the answer to them.
      if (primary && result.conversation) remember(sessionID, result.account, result.conversation, asked.after, Date.now())
      if (!stream) {
        res.writeHead(200, { "content-type": "application/json" })
        const message = { role: "assistant", content: result.text }
        return res.end(JSON.stringify({ id: "agy", object: "chat.completion", created: 0, model: request.model, choices: [{ index: 0, message, finish_reason: "stop" }] }))
      }
      if (!wrote) send({ content: result.text })
      send({}, "stop")
      res.end("data: [DONE]\n\n")
    } catch (e) {
      if (task.signal.aborted) return res.destroy()
      const message = String(e?.message ?? e)
      // A 400 is not tried again by the client. Trying again would only start agy once more.
      if (!res.headersSent) return refuse(res, 400, message)
      // The answer has begun, so the reason can only follow it.
      send({ content: `\n\n[${message}]` }, "stop")
      res.end("data: [DONE]\n\n")
    } finally {
      after()
    }
  }

  const refuse = (res, status, message) => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { message, type: "agy" } }))
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => (res.headersSent ? res.destroy() : refuse(res, 400, String(e?.message ?? e))))
  })
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
  return { port: server.address().port, secret, close: () => server.close() }
}

// One server per process, however many project folders have the plugin loaded.
let shared

/** @returns {Promise<{ port: number, secret: string, release: () => void }>} */
export async function acquireGateway({ after = () => {} } = {}) {
  if (!shared) {
    const afters = new Set()
    shared = { afters, gateway: startGateway({ after: () => afters.forEach((call) => call()) }), users: 0 }
  }
  const mine = shared
  mine.users++
  mine.afters.add(after)
  const gateway = await mine.gateway
  let released = false
  return {
    port: gateway.port,
    secret: gateway.secret,
    release() {
      if (released) return
      released = true
      mine.afters.delete(after)
      if (--mine.users > 0) return
      gateway.close()
      if (shared === mine) shared = undefined
    },
  }
}
