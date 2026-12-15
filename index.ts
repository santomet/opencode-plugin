import { Plugin } from "@opencode/plugin"
import { credentialsFor } from "./creds.mjs"
import { acquirePoller, constrained, describe } from "./poller.mjs"

const GUIDANCE =
  "Subscription usage: work can run on ollama-cloud, openai and claude-agent, each with its own 5h/7d limits. " +
  "Before delegating to subagents or fanning out bulk work, call the `usage` tool once. It also shows the plan " +
  "and seat, which limit the models you may use. Avoid any provider at or above 80%. Do not poll it repeatedly. " +
  "Load the MultimodelCooperation skill for the playbook on which model to delegate to."

export default Plugin.define({
  id: "local.usage-panel",
  async setup(ctx) {
    const { poller, release } = acquirePoller({
      credentials: (id: string) => credentialsFor(ctx, id),
      log: (msg: string) => console.log(`[usage-panel] ${msg}`),
    })

    // Turn start/end drive refreshes; any other activity keeps slow background polling alive (it pauses after an hour).
    const abort = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: abort.signal })) {
          const sessionID = (event as any).data?.sessionID
          if (event.type === "session.execution.started" && sessionID) poller.turnStarted(sessionID)
          else if (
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
          "Show current subscription usage (percent used and time to reset) for Ollama Cloud, OpenAI, Claude and Google (Antigravity). " +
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
      event.system.push({
        type: "text",
        text: hot.length ? `${GUIDANCE}\nCurrently constrained: ${hot.join("; ")}.` : GUIDANCE,
      })
    })

    return () => {
      release()
      abort.abort()
      void tool.dispose()
      void hook.dispose()
    }
  },
})
