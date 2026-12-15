// Wires the agy accounts (agy.mjs) into OpenCode: the `agy` tool, and signing in from inside OpenCode.
//
// agy is offered as a tool and not as a model. It runs its own agent with its own tools, which is the use
// Google's terms allow; a model in OpenCode's picker would make agy a bare model behind OpenCode's agent.

import { spawn } from "node:child_process"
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
import { closeForm, openForm } from "./forms.ts"
import { readAgyState } from "./store.mjs"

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

  return {
    activity: probe,
    dispose() {
      void tool.dispose()
    },
  }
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
