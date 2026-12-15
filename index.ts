import { Plugin } from "@opencode/plugin"
import { listAccounts, refreshProbes } from "./accounts.mjs"
import { listAgyAccounts, refreshAgyProbes } from "./agy.mjs"
import { agyLogin, setupAgy } from "./agy.ts"
import { claudeLogin, setupClaude } from "./claude.ts"
import { setupCommand } from "./command.ts"
import { credentialsFor } from "./creds.mjs"
import { acquirePoller, constrained, describe, providers } from "./poller.mjs"

const GUIDANCE =
  "Subscription usage: work can run on ollama-cloud, openai and claude-agent, each with its own 5h/7d limits. " +
  "Before delegating to subagents or fanning out bulk work, call the `usage` tool once. It also shows the plan " +
  "and seat, which limit the models you may use. Avoid any provider at or above 80%. Do not poll it repeatedly. " +
  "Load the MultimodelCooperation skill for the playbook on which model to delegate to."

const ACCOUNTS =
  " claude-agent has several accounts: a plain model id such as claude-agent/opus runs on the account with the most " +
  "headroom, so add @<account> to a model id only when the user names an account."

const AGY =
  " The `agy` tool hands a task to Google's Antigravity agent (Gemini) on the user's agy accounts, as a head from " +
  "another lab. Its quota is small and is listed by the `usage` tool."

export default Plugin.define({
  id: "local.usage-panel",
  async setup(ctx) {
    const log = (msg: string) => console.log(`[usage-panel] ${msg}`)
    const { poller, release } = acquirePoller({ credentials: (id: string) => credentialsFor(ctx, id), log })
    const claude = await setupClaude(ctx, log)
    // agy usage is read rarely (poller.mjs), so it is read again whenever agy has just been used. A reading
    // from the last two minutes is not repeated, and one that was under way may be from before the task. So one
    // more follows when those are done and that floor has passed.
    let agyLater: ReturnType<typeof setTimeout> | undefined
    const readAgyUsage = () =>
      Promise.allSettled(
        Object.keys(providers())
          .filter((id) => id.startsWith("agy@"))
          .map((id) => poller.refresh(id, { mode: "active", force: true })),
      )
    const agyUsage = () => {
      clearTimeout(agyLater)
      void readAgyUsage().then(() => {
        clearTimeout(agyLater)
        agyLater = setTimeout(() => void readAgyUsage(), 130_000)
        agyLater.unref?.()
      })
    }
    const agy = await setupAgy(ctx, log, agyUsage)
    const command = await setupCommand(ctx, {
      claudeLogin: (sessionID, name) => claudeLogin(ctx, sessionID, name, log),
      agyLogin: (sessionID, name) => agyLogin(ctx, sessionID, name, log, agyUsage),
      async refresh() {
        await Promise.all([refreshProbes({ force: true, log }), refreshAgyProbes({ force: true, log })])
        await poller.refreshAll({ mode: "active", force: true })
      },
    })

    // Turn start/end drive refreshes; any other activity keeps slow background polling alive (it pauses after an hour).
    const abort = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: abort.signal })) {
          const sessionID = (event as any).data?.sessionID
          if (event.type === "session.execution.started" && sessionID) {
            poller.turnStarted(sessionID)
            claude.activity()
            agy.activity()
          } else if (
            sessionID &&
            (event.type === "session.execution.succeeded" ||
              event.type === "session.execution.failed" ||
              event.type === "session.execution.interrupted")
          )
            poller.turnEnded(sessionID)
          else poller.touch()
        }
      } catch (e) {
        // Without the stream, refreshes are no longer tied to turns. Say so instead of degrading silently.
        if (!abort.signal.aborted) console.log(`[usage-panel] event stream ended, usage will refresh less often: ${e}`)
      }
    })()

    const tool = await ctx.tool.transform((editor) => {
      editor.add({
        name: "usage",
        description:
          "Show current subscription usage (percent used and time to reset) for Ollama Cloud, OpenAI, Claude, Google (Antigravity) and the agy accounts. " +
          "Use it before delegating to subagents or choosing a model for large jobs, and prefer the provider with " +
          "the most headroom. Data is cached for several minutes to protect provider rate limits, so calling it " +
          "again soon returns the same numbers.",
        input: {
          type: "object",
          properties: {
            refresh: { type: "boolean", description: "Ask for fresher data; still rate limited to once per 2 minutes." },
          },
          additionalProperties: false,
        },
        execute: async (input: { refresh?: boolean }) => {
          poller.touch()
          // A model asking is mid-task, so use the short "active" gap (90s / 3min) instead of the idle one.
          await poller.refreshAll({ mode: "active", force: input?.refresh === true })
          return { content: describe() }
        },
      })
    })

    // Keep the static guidance cache-friendly; add the dynamic warning only while something is constrained.
    const hook = await ctx.session.hook("context", (event) => {
      poller.touch()
      const hot = constrained(80)
      const guidance = GUIDANCE + (listAccounts().length > 1 ? ACCOUNTS : "") + (listAgyAccounts().length ? AGY : "")
      event.system.push({
        type: "text",
        text: guidance + (hot.length ? `\nCurrently constrained: ${hot.join("; ")}.` : ""),
      })
    })

    return () => {
      release()
      claude.dispose()
      agy.dispose()
      clearTimeout(agyLater)
      void command.dispose()
      abort.abort()
      void tool.dispose()
      void hook.dispose()
    }
  },
})
