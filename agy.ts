// Wires the agy accounts (agy.mjs) into OpenCode: the `agy` tool, agy as models in the model list (agychat.mjs),
// and signing in from inside OpenCode.
//
// Either way agy runs its own agent with its own tools, which is the use Google's terms allow. Its models in
// the list are therefore unlike the others: OpenCode's tools, system prompt and agents play no part in a chat
// with them, OpenCode only shows it.

import { Model, Provider } from "@opencode/plugin"
import { spawn } from "node:child_process"
import { statSync } from "node:fs"
import { join } from "node:path"
import { notify, validName } from "./accounts.mjs"
import {
  agyCommand,
  agyDir,
  askAgy,
  DEFAULT_MINUTES,
  listAgyAccounts,
  loginWritten,
  MAX_MINUTES,
  prepareAgyDir,
  refreshAgyProbes,
} from "./agy.mjs"
import { acquireGateway, chatModels } from "./agychat.mjs"
import { closeForm, openForm } from "./forms.ts"
import { AGY_STATE_PATH, readAgyState } from "./store.mjs"

const PROVIDER = "agy"
const WATCH_MS = 3_000
const TITLE_CHARS = 60
const SUMMARY_CHARS = 20_000

const LOGIN_TIMEOUT_MS = 10 * 60_000
const LOGIN_URL_TIMEOUT_MS = 60_000 // agy can take ten seconds and more to start
const TITLE = "agy accounts" // of the toasts

const DESCRIPTION =
  "Hand a task or a question to Google's Antigravity agent (a Gemini model). It works in this project's directory " +
  "as an agent of its own, with its own tools, and returns its final answer. It does not see this conversation: " +
  "put everything it needs into `prompt`. Use it as a head from another lab: for a review, a second opinion or " +
  "research in the code. By default it reads files and runs commands but cannot change any file, /tmp " +
  "included (temporary files go to $TMPDIR); set `write` to let it edit files. It runs on the user's agy account with the most quota left. Quotas are " +
  "small, so do not use it for trivial questions. The `usage` tool lists the accounts, their models and quota."

/**
 * @param usageChanged called after a task or a sign-in, when the accounts' usage should be read again
 * @returns `activity` to call when a turn starts, and `dispose`
 */
export async function setupAgy(ctx: any, log: (msg: string) => void, usageChanged: () => void) {
  const probe = () => void refreshAgyProbes({ log }).catch((e: unknown) => log(`could not check the agy accounts: ${e}`))
  probe()

  const tool = await ctx.tool.transform((editor: any) => {
    editor.add({
      name: "agy",
      description: DESCRIPTION,
      input: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "The task or question, with all the context it needs." },
          write: { type: "boolean", description: "Let the agent create and change files. Default false: read-only." },
          model: { type: "string", description: "A model id the `usage` tool lists for the agy accounts. Default: agy's own choice." },
          account: { type: "string", description: "Run on this account only. Set it only when the user names an account." },
          timeout_minutes: {
            type: "integer",
            minimum: 1,
            maximum: MAX_MINUTES,
            description: `Time limit for the task. Default ${DEFAULT_MINUTES}.`,
          },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      execute: async (input: any, context: any) => {
        const prompt = String(input?.prompt ?? "").trim()
        if (!prompt) throw new Error("`prompt` is empty.")
        const write = input.write === true
        // Its own permission action, so a rule can ask or deny: { "action": "agy", "resource": "write", ... }.
        await ctx.permission.assert({
          sessionID: context.sessionID,
          agent: context.agent,
          source: { type: "tool", messageID: context.messageID, id: context.id },
          action: "agy",
          resources: [write ? "write" : "read"],
          save: [write ? "write" : "read"],
        })
        // An account that signed in a moment ago has no model list yet. Cheap when nothing is due.
        await refreshAgyProbes({ log }).catch((e: unknown) => log(`could not check the agy accounts: ${e}`))
        const session = await ctx.session.get({ sessionID: context.sessionID }).catch(() => undefined)
        const cwd = session?.location?.directory ? join(session.location.directory, session.subpath ?? "") : ctx.location.directory
        const started = Date.now()
        try {
          const { account, text, notes } = await askAgy({
            prompt,
            write,
            cwd,
            model: input.model || undefined,
            account: input.account || undefined,
            minutes: input.timeout_minutes,
            signal: context.signal,
            onStep: (status: string) => void Promise.resolve(context.progress?.({ status })).catch(() => {}),
          })
          const facts = [`agy account "${account}"`, write ? "could edit files" : "read-only", `${Math.round((Date.now() - started) / 1000)}s`]
          return { content: `${text}\n\n[${facts.join(", ")}${notes.length ? `. ${notes.join(" ")}` : ""}]` }
        } finally {
          usageChanged()
        }
      },
    })
  })

  // ---- agy in the model list ----

  const gateway = await acquireGateway({ after: usageChanged })
  const providerID = Provider.ID.make(PROVIDER)
  let offered = "" // the model list the last registration was made from
  const provider = await ctx.provider.transform((editor: any) => {
    const models = chatModels()
    offered = JSON.stringify(models)
    if (!models.length) return // no account is signed in
    editor.add({
      info: {
        ...Provider.Info.empty(providerID),
        name: "Antigravity CLI",
        activation: "enabled",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${gateway.port}/v1`, apiKey: gateway.secret },
      },
      models: models.map((model: any) => {
        const base = Model.Info.default(providerID, Model.ID.make(model.id))
        return {
          ...base,
          name: `${model.name} · ${model.account ?? "auto"}`,
          variants: model.efforts.map((effort: string) => ({ id: effort, settings: {} })),
          // agy sees text only and keeps its own context, so OpenCode has nothing to count or to compact.
          capabilities: { ...base.capabilities, input: ["text"] },
          limit: { ...base.limit, context: 1_000_000 },
        }
      }),
    })
  })

  // The request itself does not say which chat it is for; the server that answers it needs to know (agychat.mjs).
  const request = await ctx.session.hook(
    "http.request",
    async (event: any) => {
      event.request.headers.set("x-agy-session", event.sessionID)
      // Without the chat's own folder the request is refused. Any other folder would be the wrong place to edit.
      const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined)
      if (session?.location?.directory) event.request.headers.set("x-agy-cwd", encodeURIComponent(join(session.location.directory, session.subpath ?? "")))
      event.request.headers.set("x-agy-kind", String(event.kind))
      event.request.headers.set("x-agy-agent", String(event.agent ?? ""))
      event.request.headers.set("x-agy-variant", String(event.model?.variant ?? ""))
    },
    { providerID: PROVIDER },
  )
  // OpenCode asks the chat's model for a title and, in a long chat, for a summary of it. Each would start agy
  // and spend quota, so they are made here from the messages.
  const title = await ctx.session.hook(
    "title",
    (event: any) => {
      event.result = said(event.messages).find((m) => m.role === "user")?.text.split("\n")[0].slice(0, TITLE_CHARS) || "agy"
    },
    { providerID: PROVIDER },
  )
  const compaction = await ctx.session.hook(
    "compaction",
    (event: any) => {
      const text = said(event.messages).map((m) => `${m.role}: ${m.text}`).join("\n\n")
      event.result = { summary: `agy holds this chat in a conversation of its own. The last of what was said:\n\n${text.slice(-SUMMARY_CHARS)}` }
    },
    { providerID: PROVIDER },
  )

  // As for the Claude accounts (claude.ts): each plugin instance registers again when the models it should offer
  // are not the ones it registered, whoever noticed the change.
  let seen = 0
  let reloading = false
  const watch = setInterval(() => {
    let written = 0
    try {
      written = statSync(AGY_STATE_PATH).mtimeMs
    } catch {}
    if (written === seen || reloading) return
    seen = written
    if (JSON.stringify(chatModels()) === offered) return
    reloading = true
    void ctx.provider
      .reload()
      .catch((e: unknown) => log(`could not reload the agy models: ${e}`))
      .finally(() => (reloading = false))
  }, WATCH_MS)
  watch.unref?.()

  return {
    activity: probe,
    dispose() {
      clearInterval(watch)
      gateway.release()
      for (const registration of [tool, provider, request, title, compaction]) void registration.dispose()
    },
  }
}

/** The user and assistant texts in the messages a hook gets, whichever of OpenCode's message shapes they have. */
function said(messages: any): { role: string; text: string }[] {
  const text = (content: any): string =>
    typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n") : ""
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m?.role === "user" || m?.role === "assistant")
    .map((m) => ({ role: m.role, text: text(m.content ?? m.parts ?? m.text).trim() }))
    .filter((m) => m.text)
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/**
 * Runs `agy login --no-browser` for the account's folder. agy prints a sign-in address and waits for the code
 * that Google's page shows at the end. A form offers the address to open and takes the code.
 */
export async function agyLogin(ctx: any, sessionID: string, name: string, log: (msg: string) => void, usageChanged: () => void) {
  if (!validName(name)) {
    const known = listAgyAccounts().map((a: { name: string }) => a.name).join(", ") || "none yet"
    throw new Error(`Usage: /santometplugin agy login <account>, with a name of letters, digits, "-" and "_". Accounts: ${known}.`)
  }
  const dir = agyDir(name)
  prepareAgyDir(dir)
  // agy writes the login file when a sign-in succeeds, so success is that file having been written.
  const before = loginWritten(dir)

  const { command, args } = agyCommand(dir, ["login", "--no-browser"])
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] })
  let output = ""
  child.stdout.on("data", (chunk) => (output += chunk))
  child.stderr.on("data", (chunk) => (output += chunk))
  child.stdin.on("error", () => {})
  let exited = false
  let startError: Error | undefined
  child.on("exit", () => (exited = true))
  child.on("error", (e) => {
    startError = e
    exited = true
  })

  const deadline = Date.now() + LOGIN_TIMEOUT_MS
  let formID: string | undefined
  try {
    // The address counts once the whitespace after it has arrived: before that it may be half of it.
    const url = () => /(https:\/\/\S+)\s/.exec(output)?.[1]
    for (const end = Date.now() + LOGIN_URL_TIMEOUT_MS; !url() && !exited && Date.now() < end; ) await sleep(200)
    if (startError) throw new Error(`Could not start ${command}: ${startError.message}`)
    // Without an address there is nothing to offer, and agy would be waited for until the time limit.
    if (!exited && !url()) throw new Error(`Sign-in to agy account "${name}" did not start: agy printed no sign-in address.`)

    if (!exited) {
      const form = await openForm(ctx, sessionID, {
        title: `Sign in to agy account "${name}"`,
        fields: [
          // A link field: the client opens the address in the browser, or copies it.
          { key: "page", type: "external", url: url(), title: "Sign in", description: "Sign in with Google. The page ends by showing a code." },
          { key: "code", type: "string", required: true, title: "Code", description: "Paste the code the sign-in page showed." },
        ],
      })
      formID = form.id
    }

    while (!exited && Date.now() < deadline) {
      await sleep(1000)
      if (!formID) continue
      const detail = await ctx.session.form.get({ sessionID, formID })
      if (detail.state?.status === "cancelled") throw new Error(`Sign-in to agy account "${name}" was cancelled.`)
      if (detail.state?.status !== "answered") continue
      child.stdin.write(String(detail.state.answer?.code ?? "").trim() + "\n")
      formID = undefined
    }
    if (loginWritten(dir) <= before) {
      // agy's own reason, such as: Error: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."
      const reason = /^Error:\s*(.+)$/m.exec(output)?.[1]
      throw new Error(`Sign-in to agy account "${name}" did not finish${reason ? `: ${reason}` : "."}`)
    }
  } catch (e) {
    notify(String((e as Error)?.message ?? e), "error", Date.now(), TITLE)
    throw e
  } finally {
    child.kill("SIGKILL")
    if (formID) await closeForm(ctx, sessionID, formID, "Sign-in finished")
  }

  // A check that started before the sign-in finished may still be running, and it reports the old state. The
  // one after it sees that the login is newer than that answer and asks this account again.
  await refreshAgyProbes({ log }).catch(() => {})
  await refreshAgyProbes({ log })
  const models = Object.keys(readAgyState().probes[name]?.models ?? {})
  notify(`Signed in to agy account "${name}"${models.length ? `: ${models.join(", ")}` : ""}.`, "success", Date.now(), TITLE)
  usageChanged()
}
