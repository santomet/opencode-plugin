// Read-only credential lookup. Tokens are never refreshed or written here.

import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { accountDir, readLogin, signedIn } from "./accounts.mjs"
import { agyDir, loginWritten } from "./agy.mjs"
import { readAgyState } from "./store.mjs"
import { UsageError } from "./usage.mjs"

const DATA = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")

function sqlite(query) {
  return new Promise((resolve) => {
    execFile("sqlite3", ["-readonly", join(DATA, "opencode", "opencode.db"), query], { timeout: 10_000 }, (err, out) =>
      resolve(err ? undefined : out.trim()),
    )
  })
}

/** Fallback when the plugin API cannot resolve a connection: OpenCode's credential table, then legacy auth.json. */
async function storedCredential(integration) {
  const out = await sqlite(
    `select value from credential where integration_id='${integration}' order by time_updated desc limit 1`,
  )
  if (out) {
    try {
      return JSON.parse(out)
    } catch {}
  }
  try {
    return JSON.parse(await readFile(join(DATA, "opencode", "auth.json"), "utf8"))[integration]
  } catch {}
}

const usable = (value) =>
  value && typeof value === "object" && (value.key || value.apiKey || value.access || value.accessToken)

async function opencodeCredential(ctx, integration) {
  try {
    const connection = await ctx.integration.connection.active(integration)
    const value = connection && (await ctx.integration.connection.resolve(connection))
    if (usable(value)) return value
  } catch {}
  return storedCredential(integration)
}

// "Sign in with ChatGPT" (token sharing) issues a token for api.openai.com that cannot read plan usage:
// chatgpt.com/backend-api/wham/usage answers it with 401, and /v1/models and /v1/responses carry no rate-limit
// headers or events (checked 2026-11-16; tracked upstream as openai/codex#54219). Only the legacy Codex sign-ins
// ("Codex browser" / "Codex device code") can, and their numbers are the same plan limits token sharing draws on.
const OPENAI_SHARING = "chatgpt-token-sharing"
// Kept short because the sidebar shows it. The model check of the MultimodelCooperation skill
// (reference/check.js) matches "exposes no usage data".
const OPENAI_NO_USAGE = "ChatGPT sign-in exposes no usage data"

// Saved credentials found to be token-sharing ones. They are not resolved again, because resolving makes OpenCode
// refresh a token that is close to expiry, and this poller has no use for it.
const sharingIDs = new Set()

/**
 * OpenCode keeps several saved OpenAI connections and uses the active one. Usage may be read with any of them, so
 * a legacy sign-in that is saved but not active still works; OpenCode refreshes its token when it is resolved.
 * @returns a credential that can read usage, `{ unavailable }` when only token sharing is connected, else undefined
 */
async function openaiCredential(ctx) {
  let connections
  try {
    const info = await ctx.integration.get({ integrationID: "openai" })
    connections = (info?.data ?? info)?.connections
  } catch {}
  if (!Array.isArray(connections)) {
    const stored = await storedCredential("openai")
    return stored?.methodID === OPENAI_SHARING ? { unavailable: OPENAI_NO_USAGE } : stored
  }

  let sharing = false
  let failed = false
  for (const connection of connections) {
    if (connection.type !== "credential") continue
    if (sharingIDs.has(connection.id)) {
      sharing = true
      continue
    }
    let value
    try {
      value = await ctx.integration.connection.resolve(connection)
    } catch {
      failed = true // usually a sign-in whose refresh token no longer works
      continue
    }
    if (value?.methodID === OPENAI_SHARING) {
      sharingIDs.add(connection.id)
      sharing = true
    } else if (value?.type === "oauth" && usable(value)) return value
  }
  if (failed) throw new UsageError("OpenCode could not refresh a saved OpenAI sign-in", { kind: "expired" })
  return sharing ? { unavailable: OPENAI_NO_USAGE } : undefined
}

/**
 * The "Claude Agent" integration signs in through Claude Code, so its token lives in a Claude Code config folder:
 * ~/.claude, or ~/.claude-<account> for one of several accounts (accounts.mjs).
 */
function claudeToken(account) {
  const oauth = readLogin(account ? accountDir(account) : join(homedir(), ".claude"))
  if (account && !signedIn(oauth)) return { unavailable: `signed out: /santometplugin claude login ${account}` }
  if (!oauth?.accessToken) return undefined
  if (oauth.expiresAt && oauth.expiresAt < Date.now())
    throw new UsageError("token expired (Claude Code refreshes it when used)", { kind: "expired" })
  return { token: oauth.accessToken, plan: oauth.subscriptionType, tier: oauth.rateLimitTier }
}

/**
 * @returns the argument object for the provider's fetcher, `{ unavailable: reason }` when the connection cannot
 *   report usage at all, or undefined when not connected
 */
export async function credentialsFor(ctx, id) {
  if (id.startsWith("agy@")) {
    // agy reads its own login (agy.mjs); the fetcher only needs to know which account folder to run it for.
    const name = id.slice("agy@".length)
    if (!loginWritten(agyDir(name))) return undefined
    if (readAgyState().probes[name]?.signedIn === false) return { unavailable: `signed out: /santometplugin agy login ${name}` }
    return { dir: agyDir(name) }
  }
  if (id === "claude-agent") return claudeToken()
  if (id.startsWith("claude-agent@")) return claudeToken(id.slice("claude-agent@".length))
  if (id === "google") {
    const connection = await ctx.integration.connection.active("google")
    if (!connection) return undefined
    const c = await ctx.integration.connection.resolve(connection)
    if (!c || c.methodID !== "antigravity") return { unavailable: "no active Antigravity sign-in" }
    if (!c.access || (c.expires && c.expires <= Date.now()))
      throw new UsageError("Antigravity sign-in needs refreshing", { kind: "expired" })
    // The auth plugin packs refreshToken|projectId|managedProjectId; only the project goes in the request.
    const [, project, managed] = (c.refresh ?? "").split("|")
    return { access: c.access, project: managed || project || undefined }
  }
  const c = await (id === "openai" ? openaiCredential(ctx) : opencodeCredential(ctx, id))
  if (!c) return undefined
  if (c.unavailable) return c
  if (id === "ollama-cloud") {
    const key = c.key ?? c.apiKey
    return key ? { key } : undefined
  }
  if (id === "openai") {
    const access = c.access ?? c.accessToken
    if (!access) return undefined
    if (c.expires && c.expires < Date.now())
      throw new UsageError("token expired (OpenCode refreshes it when OpenAI is used)", { kind: "expired" })
    return { access, accountId: c.metadata?.accountID ?? c.accountID ?? c.accountId }
  }
}
