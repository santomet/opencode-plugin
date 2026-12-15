// Wires the Claude accounts (accounts.mjs) into OpenCode: per-account models, the automatic choice of an account for
// the plain model ids, moving a chat on when its account hits a limit, and signing in from inside OpenCode.

import { spawn } from "node:child_process"
import { mkdirSync, statSync } from "node:fs"
import { join } from "node:path"
import {
  accountDir,
  claudeModels,
  failover,
  listAccounts,
  notify,
  readLogin,
  refreshProbes,
  routeModel,
  signedIn,
  validName,
} from "./accounts.mjs"
import { readState, STATE_PATH } from "./store.mjs"

const PROVIDER = "claude-agent"
const LOGIN_TIMEOUT_MS = 10 * 60_000
const LOGIN_URL_TIMEOUT_MS = 30_000
const WATCH_MS = 3_000

/** @returns `activity` to call when a turn starts, and `dispose` */
export async function setupClaude(ctx: any, log: (msg: string) => void) {
  // The per-account models this plugin instance has registered. A request is only sent to a model in here: between
  // a sign-in and the reload that registers its models, routing to it would fail as "model unavailable".
  let registered = new Set<string>()
  const usable = (id: string) => registered.has(id)
  let offered = "" // the model list the last registration was made from

  // An account that has never been asked for its models has none to register. On a first start, wait for the
  // answer (a few seconds) so the first request is routed like every later one. Afterwards the stored answer
  // is used and this is skipped.
  const known = readState().probes
  if (listAccounts().some((a: { name: string }) => !known[a.name]))
    await refreshProbes({ log }).catch((e: unknown) => log(`could not check the Claude accounts: ${e}`))

  const models = await ctx.model.transform((editor: any) => {
    registered = new Set()
    const wanted = claudeModels()
    offered = JSON.stringify(wanted)
    const existing = editor.list(PROVIDER)
    if (!existing.length) return // Claude Agent is not connected
    for (const model of wanted) {
      const own = editor.get(PROVIDER, model.id)
      if (own && !model.account) {
        // OpenCode's own model for this family: requests to it are routed, so only the name changes.
        editor.update(PROVIDER, model.id, (draft: any) => {
          draft.name = `${model.name} · auto`
        })
        continue
      }
      // Start from one of OpenCode's Claude models, so capabilities and defaults stay what OpenCode decided.
      const template = structuredClone(editor.get(PROVIDER, model.modelID) ?? editor.get(PROVIDER, model.family) ?? existing[0])
      editor.update(PROVIDER, model.id, (draft: any) => {
        for (const key of Object.keys(template)) if (key !== "id") draft[key] = template[key]
        draft.modelID = model.modelID
        draft.name = `${model.name} · ${model.account ?? "auto"}`
        draft.status = "active"
        draft.enabled = true
        draft.variants = model.efforts.map((effort: string) => ({ id: effort, settings: { effort } }))
        if (model.context) draft.limit = { ...draft.limit, context: model.context }
        if (model.configDir) draft.settings = { ...draft.settings, configDir: model.configDir }
      })
      if (model.account) registered.add(model.id)
    }
  })

  const resolve = await ctx.session.hook(
    "experimental.model.resolve",
    (event: any) => {
      const id = routeModel(event.sessionID, event.model.id, Date.now(), usable)
      if (id) event.model = { ...event.model, id }
    },
    { providerID: PROVIDER },
  )

  // OpenCode does not retry a quota error by itself. When another account can take the chat, retry at once: the
  // retry resolves the model again, which routes it to the new account.
  const retry = await ctx.session.hook(
    "retry",
    (event: any) => {
      if (failover(event.sessionID, event.model.id, event.error, Date.now(), usable)) event.decision = { retry: true, delay: 0 }
    },
    { providerID: PROVIDER },
  )

  const command = await ctx.command.transform((editor: any) => {
    editor.add({
      name: "claude-login",
      description: "Sign in to a Claude account: /claude-login <name>. A new name adds an account.",
      execute: ({ sessionID, prompt }: any) => login(ctx, sessionID, String(prompt?.text ?? "").trim(), log),
    })
  })

  // OpenCode runs one instance of this plugin per project folder, and other OpenCode servers share the state
  // file. An account that signs in is noticed by one of them only, so no instance waits to be told: each looks
  // at the state file and registers again when the models it should offer are not the ones it registered.
  let seen = 0
  let reloading = false
  const watch = setInterval(() => {
    let written = 0
    try {
      written = statSync(STATE_PATH).mtimeMs
    } catch {}
    if (written === seen || reloading) return
    seen = written
    if (JSON.stringify(claudeModels()) === offered) return
    reloading = true
    void ctx.model
      .reload()
      .catch((e: unknown) => log(`could not reload the Claude models: ${e}`))
      .finally(() => (reloading = false))
  }, WATCH_MS)
  watch.unref?.()
  const probe = () => void refreshProbes({ log }).catch((e: unknown) => log(`could not check the Claude accounts: ${e}`))
  probe()

  return {
    activity: probe,
    dispose() {
      clearInterval(watch)
      for (const registration of [models, resolve, retry, command]) void registration.dispose()
    },
  }
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/**
 * Runs `claude auth login` for the account's folder. Claude Code opens the browser itself and finishes when the
 * browser comes back to it. A form shows the sign-in address in case no browser opened, and takes the code the
 * page shows when the browser cannot reach this machine.
 */
async function login(ctx: any, sessionID: string, name: string, log: (msg: string) => void) {
  if (!validName(name)) {
    const known = listAccounts().map((a: { name: string }) => a.name).join(", ") || "none yet"
    throw new Error(`Usage: /claude-login <account>, with a name of letters, digits, "-" and "_". Accounts: ${known}.`)
  }
  const dir = accountDir(name)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // Claude Code writes the login file when a sign-in succeeds. An account that was signed in before still looks
  // signed in after a sign-in that failed, so success is the file having been written, not its content alone.
  const written = () => {
    try {
      return statSync(join(dir, ".credentials.json")).mtimeMs
    } catch {
      return 0
    }
  }
  const before = written()

  const child = spawn(process.env.OPENCODE_CLAUDE_PATH || "claude", ["auth", "login"], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: dir },
    stdio: ["pipe", "pipe", "pipe"],
  })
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
  let codeSent = false
  try {
    const url = () => /https:\/\/\S+/.exec(output)?.[0]
    for (const end = Date.now() + LOGIN_URL_TIMEOUT_MS; !url() && !exited && Date.now() < end; ) await sleep(200)
    if (startError) throw new Error(`Could not start Claude Code: ${startError.message}`)

    if (!exited && url()) {
      const form = await ctx.session.form.create({
        sessionID,
        title: `Sign in to Claude account "${name}"`,
        fields: [
          {
            key: "code",
            type: "string",
            title: "Code from the sign-in page (leave empty if the page shows none)",
            description: `Sign in in the browser window that opened. If none opened, open this address: ${url()}`,
          },
        ],
      })
      formID = form.id
    }

    while (!exited && Date.now() < deadline) {
      await sleep(1000)
      if (!formID || codeSent) continue
      const detail = await ctx.session.form.get({ sessionID, formID })
      if (detail.state?.status === "cancelled") throw new Error(`Sign-in to Claude account "${name}" was cancelled.`)
      if (detail.state?.status !== "answered") continue
      // An empty answer means the browser finished the sign-in, so Claude Code is about to exit by itself.
      const code = String(detail.state.answer?.code ?? "").trim()
      if (code) child.stdin.write(code + "\n")
      codeSent = true
      formID = undefined
    }
    if (written() === before || !signedIn(readLogin(dir))) {
      // Whatever Claude Code said after its "Paste code here if prompted >" line, if anything.
      const tail = output.slice(output.lastIndexOf(">") + 1).replace(/https:\/\/\S+/g, "").trim().split("\n").slice(-3).join(" ")
      throw new Error(`Sign-in to Claude account "${name}" did not finish${tail ? `: ${tail}` : "."}`)
    }
  } catch (e) {
    notify(String((e as Error)?.message ?? e), "error")
    throw e
  } finally {
    child.kill()
    if (formID) await ctx.session.form.cancel({ sessionID, formID, message: "Sign-in finished" }).catch(() => {})
  }

  // A check that started before the sign-in finished may still be running, and it would report the old state.
  await refreshProbes({ log }).catch(() => {})
  await refreshProbes({ force: true, log })
  const offered = claudeModels()
    .filter((m: { account?: string }) => m.account === name)
    .map((m: { family: string }) => m.family)
  notify(`Signed in to Claude account "${name}"${offered.length ? `: ${offered.join(", ")}` : ""}.`, "success")
}
