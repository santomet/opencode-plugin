# opencode-plugin

A plugin for [OpenCode](https://opencode.ai) V2 with two features: a usage panel and several Claude accounts.

> I expect this plugin to be used by exactly one person: me. Welcome to the "build, don't buy" era.

It is built around my own accounts, providers and habits, and it will change whenever those do. Read it, fork
it, take ideas from it, but do not expect it to fit your setup or to stay stable.

## Usage panel

Shows how much of each subscription's rate limit is used (Ollama Cloud, OpenAI, Claude, Google Antigravity).

- **Sidebar** (`tui.tsx`): a bar per limit window with the time to reset.
- **`usage` tool** (`index.ts`): lets a model check headroom before it delegates work.
- **System prompt note** (`index.ts`): names any provider at or above 80%.

Only the server part calls the provider APIs. It polls rarely, backs off on errors, and writes
`~/.cache/opencode/usage-panel/usage.json`; the sidebar only reads that file. Each Claude account has its own
block, and the account the open chat is on is marked with `▸`.

## Claude accounts

Uses several Claude subscriptions at the same time through OpenCode's Claude Agent provider.

An account is a Claude Code login folder named `~/.claude-<name>`. Every folder with a login is found by
itself; there is nothing to configure. `~/.claude` counts as the account `default` when it is a login of its
own and not a symlink to one of the others. The plugin reads a login only to ask for that account's usage. It never
renews or writes one: Claude Code owns those folders.

- **Sign in** with `/claude-login <name>` inside OpenCode. A new name adds an account. The browser opens, and a
  form shows the address in case it does not.
- **Pick an account** with a model such as `claude-agent/opus@home` ("Opus 5.5 · home"). It never leaves that
  account.
- **Let the plugin pick** with a plain model such as `claude-agent/opus` ("Opus 5.5 · auto"). A new chat or
  subagent starts on the account with the most headroom and stays there. Chats that start together spread
  over the accounts.
- **Limits**: when the account of an automatically placed chat hits its limit, the chat moves to the next
  account and a toast says so. Moving loses the prompt cache, so the next reply costs more.
- **Models differ per account.** Each account gets the newest model of every family it offers. A family that
  only some accounts have, such as Mythos, only runs on those.

Older model versions (`claude-agent/claude-opus-4-8`) are not routed and run on `~/.claude` as before.
A sign-in that is not finished leaves its `~/.claude-<name>` folder behind; it holds no login and is ignored.

Limits of this approach:

- Usage of an account that has not run for some hours cannot be read, because its token has expired and only
  Claude Code may renew it. Such an account counts as unused until it runs again.
- Routing relies on OpenCode's experimental `experimental.model.resolve` hook and on Claude Code's SDK control
  protocol, which can both change.
- Which account a chat is on is kept in one file, `~/.cache/opencode/usage-panel/claude.json`. Two OpenCode
  servers that write it in the same moment can lose one of the changes; the next request repairs it.
- Linux only: on macOS Claude Code keeps logins in the keychain, not in the folder.

## Files

| File | Role |
| --- | --- |
| `index.ts` | Server part: tool, system prompt hook, turn events |
| `claude.ts` | Claude accounts in OpenCode: models, routing hooks, `/claude-login` |
| `accounts.mjs` | Claude accounts: discovery, model lists, which account a chat uses |
| `tui.tsx` | Sidebar panel |
| `poller.mjs` | When to fetch: scheduling, backoff, text for models |
| `usage.mjs` | Provider API calls |
| `creds.mjs` | Read-only credential lookup |
| `store.mjs` | Cache and state files, cross-process lock |

The OpenAI, Claude and Antigravity endpoints are undocumented and can change without notice.

## Install

Add this directory to `plugins` in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": ["/path/to/opencode-plugin"]
}
```

Load only one copy: remove an older `~/.config/opencode/plugins/usage-panel` first.

## Test

```sh
npm test
```

Tested with Node 22. The tests replace the network, use a temporary home and cache directory, and never start
Claude Code.
