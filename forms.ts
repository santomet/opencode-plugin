// Forms that this plugin opens in a chat.
//
// OpenCode 2.5.1 sends the events of a form that a server plugin opens without a location, and the terminal UI
// only receives events of its location: the form exists but is never shown. So every form opened or closed here
// is also announced through the notices file, and the sidebar (tui.tsx) asks OpenCode for the chat's forms again.

import { formChanged } from "./accounts.mjs"

/** @param form the title and fields. @returns the created form, with its `id` */
export async function openForm(ctx: any, sessionID: string, form: { title: string; fields: object[] }) {
  const created = await ctx.session.form.create({ sessionID, ...form })
  formChanged(sessionID)
  return created
}

/** Withdraws a form that has not been answered. */
export async function closeForm(ctx: any, sessionID: string, formID: string, message: string) {
  await ctx.session.form.cancel({ sessionID, formID, message }).catch(() => {})
  formChanged(sessionID)
}
