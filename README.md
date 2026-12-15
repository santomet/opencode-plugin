# opencode-plugin

A plugin for [OpenCode](https://opencode.ai) V2. It currently has one feature, the usage panel.

> I expect this plugin to be used by exactly one person: me. Welcome to the "build, don't buy" era.

It is built around my own accounts, providers and habits, and it will change whenever those do. Read it, fork
it, take ideas from it, but do not expect it to fit your setup or to stay stable.

## Usage panel

Shows how much of each subscription's rate limit is used (Ollama Cloud, OpenAI, Claude, Google Antigravity).

- **Sidebar** (`tui.tsx`): a bar per limit window with the time to reset.
- **`usage` tool** (`index.ts`): lets a model check headroom before it delegates work.
- **System prompt note** (`index.ts`): names any provider at or above 80%.

Only the server part calls the provider APIs. It polls rarely, backs off on errors, and writes
`~/.cache/opencode/usage-panel/usage.json`; the sidebar only reads that file.

| File | Role |
| --- | --- |
| `index.ts` | Server part: tool, system prompt hook, turn events |
| `tui.tsx` | Sidebar panel |
| `poller.mjs` | When to fetch: scheduling, backoff, text for models |
| `usage.mjs` | Provider API calls |
| `creds.mjs` | Read-only credential lookup |
| `store.mjs` | Cache file and cross-process lock |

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

Tested with Node 22. The tests replace the network and use a temporary cache directory.
