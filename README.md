# opencode-plugin

A plugin for [OpenCode](https://opencode.ai) V2 with three features: a usage panel, several Claude accounts,
and several accounts of Google's Antigravity CLI (`agy`), as models to chat with and as a tool.

> I expect this plugin to be used by exactly one person: me. Welcome to the "build, don't buy" era.

It is built around my own accounts, providers and habits, and it will change whenever those do. Read it, fork
it, take ideas from it, but do not expect it to fit your setup or to stay stable.

## Usage panel

Shows how much of each subscription's rate limit is used (Ollama Cloud, OpenAI, Claude, Google Antigravity,
and each `agy` account).

- **Sidebar** (`tui.tsx`): a bar per limit window with the time to reset.
- **`usage` tool** (`index.ts`): lets a model check headroom before it delegates work.
- **System prompt note** (`index.ts`): names any provider at or above 80%.

Only the server part calls the provider APIs. It polls rarely, backs off on errors, and writes
`~/.cache/opencode/usage-panel/usage.json`; the sidebar only reads that file. Each Claude account has its own
block, and the account the open chat is on is marked with `▸`. Each `agy` account has a block too.

## The command

`/santometplugin` is the one command for everything here.

- `/santometplugin` opens a menu.
- `/santometplugin claude login <name>` signs in to a Claude account.
- `/santometplugin agy login <name>` signs in to an `agy` account.
- `/santometplugin refresh` reads usage and the accounts' model lists again.

For both sign-ins, a new name adds an account and an existing name signs it in again. A sign-in that is not
finished leaves its account folder behind; it holds no login and is ignored.

The menu and the sign-in forms were tried in the terminal UI only. OpenCode 2.5.1 does not tell the terminal UI
about a form that a plugin opens, so the sidebar part of this plugin has to be loaded for them to appear.

## Claude accounts

Uses several Claude subscriptions at the same time through OpenCode's Claude Agent provider.

An account is a Claude Code login folder named `~/.claude-<name>`. Every folder with a login is found by
itself; there is nothing to configure. `~/.claude` counts as the account `default` when it is a login of its
own and not a symlink to one of the others. The plugin reads a login only to ask for that account's usage. It never
renews or writes one: Claude Code owns those folders.

- **Sign in** with `/santometplugin claude login <name>` inside OpenCode. The browser opens, and a form shows
  the address in case it does not.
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

Limits of this approach:

- Usage of an account that has not run for some hours cannot be read, because its token has expired and only
  Claude Code may renew it. Such an account counts as unused until it runs again.
- Routing relies on OpenCode's experimental `experimental.model.resolve` hook and on Claude Code's SDK control
  protocol, which can both change.
- Which account a chat is on is kept in one file, `~/.cache/opencode/usage-panel/claude.json`. Two OpenCode
  servers that write it in the same moment can lose one of the changes; the next request repairs it.
- Linux only: on macOS Claude Code keeps logins in the keychain, not in the folder.

## agy accounts

Uses several Google accounts with the Antigravity CLI, in two ways: as models in the model list, and through a
tool, `agy`, that other models can call.

Either way `agy` runs as an agent of its own, with its own tools. Google's terms forbid using an Antigravity
login in another client, or the CLI as a bare model behind another agent's loop, and allow wrapping the
unmodified CLI in another interface or calling it as a tool or subagent. The plugin never reads a login.

An account is a folder named `~/.agy-<name>`. Every folder with a login is found by itself.

- **Sign in** with `/santometplugin agy login <name>`. The browser opens Google's sign-in page, and a form takes
  the code the page ends with. The form shows the address in case no browser opened. When `agy` asks for more
  after the code, a form shows what it said and takes the answer.
- **Chat** with a model of the provider "Antigravity CLI": `agy/gemini-4-hydrogen` ("Gemini 4 Hydrogen · auto")
  picks the account, `agy/gemini-4-hydrogen@home` stays on one. Reasoning efforts are variants, such as
  `agy/gemini-4-hydrogen#high`.
- **The tool** takes a `prompt`, and optionally `model`, `account`, `write` and `timeout_minutes`. The answer
  ends with a line that names the account it ran on.
- **Read-only by default.** `agy` reads files and runs commands, but every file is read-only for it and for
  what it starts, `/tmp` included; temporary files go to a private folder in memory. `write: true` lifts that.
  Commands still run, so a read-only task can reach the network.
- **Account choice**: a task runs on the account with the most quota left; tasks that start together spread
  over the accounts. `account` keeps a task on one account.
- **Limits**: when the chosen account is at its limit or signed out, the task is started again on the next
  account, a toast says so, and the account is skipped for an hour. A task with `write` is only started again
  while `agy` has not used a tool yet; after that it fails with the reason, because a second run would repeat
  what the first already did. The time limit covers all attempts together.
- **Permissions**: the tool asks OpenCode for the action `agy` with the resource `read` or `write`, so a rule can
  ask or deny: `{ "action": "agy", "resource": "write", "effect": "ask" }`. OpenCode allows both by default.

A chat with one of these models is unlike a chat with any other model, because OpenCode only shows it:

- `agy` gets what you write and nothing else. OpenCode's system prompt, tools, skills, MCP servers and
  permissions play no part; `agy` uses its own tools and its own handling of `AGENTS.md`.
- What `agy` does shows up as the model's thinking, what it says as the answer. Its file changes are not in
  OpenCode's list of edits and cannot be undone from OpenCode.
- `agy` keeps the conversation, one per chat. A chat therefore stays on its account. When that account is at
  its limit, the next turn starts a new conversation on another account, beginning with the chat so far as text.
- It can edit files, except with OpenCode's `plan` and `explore` agents, where it runs read-only.
- Titles and summaries are made by the plugin from the messages, so they cost no quota. Images are left out.

How this works: OpenCode reaches models over HTTP, so the plugin runs a small server on this machine
(`127.0.0.1`, a random port) that answers each turn by running `agy`. Requests need a key that is made at start
and that only OpenCode is given.

How the accounts are kept apart: `agy` stores its login in the system keyring, one for all accounts. The plugin
starts it inside [bubblewrap](https://github.com/containers/bubblewrap) with the account's `.gemini` folder
mounted over `~/.gemini` and the keyring out of reach, and `agy` then keeps the login in that folder. The rest
of the home folder stays as it is, so git and the toolchains work. Plain `agy` in a terminal is not affected.

Limits of this approach:

- `agy` falling back to a login file when it cannot reach the keyring is not documented and can change.
- `agy` is run with `--dangerously-skip-permissions`, because without a terminal it cannot ask and ends a task
  with no answer instead. What a task may change is decided by the read-only mount alone.
- A task that is started again on another account starts from the beginning: conversations are per account.
- The accounts' state is kept in one file, `~/.cache/opencode/usage-panel/agy.json`. Two OpenCode servers that
  write it in the same moment can lose one of the changes, as with the Claude accounts.
- An account whose usage is not known yet counts as unused when a task picks its account.
- The limit messages of `agy` could not be provoked. Recognising them rests on the texts in its binary.
- Usage is read at most every 30 minutes and after each task, because asking starts `agy` for ten seconds or
  more.
- Linux only, and needs `bwrap` and `agy` on the `PATH`.

## Files

| File | Role |
| --- | --- |
| `index.ts` | Server part: `usage` tool, system prompt hook, turn events |
| `command.ts` | The `/santometplugin` command and its menu |
| `claude.ts` | Claude accounts in OpenCode: models, routing hooks, sign-in |
| `accounts.mjs` | Claude accounts: discovery, model lists, which account a chat uses |
| `agy.ts` | agy accounts in OpenCode: the `agy` tool, the models, sign-in |
| `agy.mjs` | agy accounts: discovery, sandboxed runs, model lists, usage, which account a task uses |
| `agychat.mjs` | agy as models: the local server that answers a chat turn by running agy |
| `forms.ts` | Opening a form in a chat so that the terminal UI shows it |
| `tui.tsx` | Sidebar panel, toasts |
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
Claude Code, `agy` or bubblewrap.
