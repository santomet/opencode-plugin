// The plugin's one command, /santometplugin. Without arguments it opens a menu; with arguments it does one thing.

import { listAccounts, notify } from "./accounts.mjs"
import { listAgyAccounts } from "./agy.mjs"
import { closeForm, openForm } from "./forms.ts"
import { readAgyState, readState } from "./store.mjs"

const NAME = "santometplugin"
const MENU_TIMEOUT_MS = 10 * 60_000
const USAGE =
  `Usage: /${NAME} opens a menu. Or: /${NAME} claude login <account>, /${NAME} agy login <account>, ` +
  `/${NAME} refresh (read usage and the accounts' models again).`

type Actions = {
  claudeLogin: (sessionID: string, name: string) => Promise<void>
  agyLogin: (sessionID: string, name: string) => Promise<void>
  refresh: () => Promise<void>
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** One line per kind of account for the menu: `Claude: home, work (signed out). agy: none yet.` */
function accounts() {
  const list = (found: { name: string }[], probes: Record<string, { signedIn?: boolean }>) =>
    found.map((a) => (probes[a.name]?.signedIn === false ? `${a.name} (signed out)` : a.name)).join(", ") || "none yet"
  return `Claude: ${list(listAccounts(), readState().probes)}. agy: ${list(listAgyAccounts(), readAgyState().probes)}.`
}

/** Asks what to do. @returns the same words the command takes as arguments, or undefined when cancelled */
async function menu(ctx: any, sessionID: string): Promise<string[] | undefined> {
  // An account can be picked from the ones that exist, or typed: a new name adds an account.
  const account = (key: string, action: string, found: { name: string }[]) => ({
    key,
    type: "string",
    title: "Account",
    description: "Pick an account to sign in again, or type a new name to add one.",
    custom: true,
    ...(found.length ? { options: found.map((a) => ({ value: a.name, label: a.name })) } : {}),
    when: [{ key: "action", op: "eq", value: action }],
  })
  const form = await openForm(ctx, sessionID, {
    title: NAME,
    fields: [
      {
        key: "action",
        type: "string",
        required: true,
        title: "Action",
        description: `Accounts. ${accounts()}`,
        options: [
          { value: "claude login", label: "Sign in to a Claude account" },
          { value: "agy login", label: "Sign in to an agy account (Gemini)" },
          { value: "refresh", label: "Read usage and the accounts' models again" },
        ],
      },
      account("claude", "claude login", listAccounts()),
      account("agy", "agy login", listAgyAccounts()),
    ],
  })
  for (const end = Date.now() + MENU_TIMEOUT_MS; Date.now() < end; ) {
    await sleep(500)
    const detail = await ctx.session.form.get({ sessionID, formID: form.id })
    if (detail.state?.status === "cancelled") return undefined
    if (detail.state?.status !== "answered") continue
    const answer = detail.state.answer ?? {}
    const action = String(answer.action ?? "")
    const name = String(answer[action.split(" ")[0]] ?? "").trim()
    return [...action.split(" "), ...(name ? [name] : [])]
  }
  await closeForm(ctx, sessionID, form.id, "No answer")
  return undefined
}

export async function setupCommand(ctx: any, actions: Actions) {
  const run = async (sessionID: string, words: string[]): Promise<void> => {
    if (!words.length) {
      const chosen = await menu(ctx, sessionID)
      return chosen ? run(sessionID, chosen) : undefined
    }
    const [what, verb, name, ...rest] = words
    if (what === "refresh" && !verb) {
      await actions.refresh()
      return notify("The accounts' models were read again. Usage was asked for again; readings from the last 2 minutes and providers that are backing off are kept.", "success", Date.now(), NAME)
    }
    if (verb === "login" && !rest.length) {
      // Without a name the sign-in itself answers, with the accounts that exist.
      if (what === "claude") return actions.claudeLogin(sessionID, name ?? "")
      if (what === "agy") return actions.agyLogin(sessionID, name ?? "")
    }
    throw new Error(USAGE)
  }
  return ctx.command.transform((editor: any) => {
    editor.add({
      name: NAME,
      description: "This plugin's actions: sign in to a Claude or agy account, refresh usage. Without arguments it opens a menu.",
      execute: ({ sessionID, prompt }: any) => run(sessionID, String(prompt?.text ?? "").trim().split(/\s+/).filter(Boolean)),
    })
  })
}
