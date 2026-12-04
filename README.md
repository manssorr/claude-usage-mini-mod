# usage-mini

A Claude Code mod that puts a small band above the prompt box.

![The usage-mini band above the prompt box in the Claude desktop app: 5h and 7d limits, context fill, and cache time left](docs/band.png)

- Shows the 5-hour and 7-day plan limits, the context fill, and the prompt cache state.
- Cold-cache guard: when the prompt cache is cold (no reply for 1 hour, or 5 minutes with the `5m` option) and the context is 50k tokens or more, the mod holds your prompt before it goes out. Resending a large cold context costs much more than a warm one. A resumed session is guarded too: the mod reads the age of its last reply.
- In the desktop app, the band gives you four choices. In the terminal, a question dialog gives the same four choices (arrow keys and Enter):
  - **Compact & send**: compact the session with your prompt in mind, then send the prompt.
  - **Edit compact prompt**: put a `/compact` line in the box so you can change it. The held prompt goes out after the compaction.
  - **Send anyway**: send the prompt now. The box is cleared.
  - **Cancel**: drop the hold.
- Model switch: each model has its own cache. When the cache is warm and the context is large, `/model` asks first and shows the engine's cost estimate. A send on a new model with no cache is held like a cold send. A switch back inside the cache life stays warm.
- Effort switch: on a model that takes effort for the whole request, a new effort level writes the whole conversation to the cache again. When the cache is warm, the mod asks: keep the old level for this turn, or use the new one. If the new level kept the cache, the mod learns that and does not ask again on that model.
- Receipts: after a cold send, a line says what it paid. A rewrite while the cache looked warm (tools, system prompt) is reported too.
- Keepwarm (off by default): a ping reads the cache a little before it goes cold, up to 3 pings per break at `1h` (6 at `5m`). Each ping costs tokens.

## Commands

| Command | |
| --- | --- |
| `/usage-mini` or `/usage-mini stats` | Cache state, and the cache tokens read and written this session. |
| `/usage-mini cancel` | Stop a held prompt while it waits for a compaction. |
| `/usage-mini test` | Hold the next send as if the cache were cold, to try the dialog. |
| `/usage-mini keepwarm on` / `off` | Turn keepwarm on or off for this session. |

## Options

| Option | Default | |
| --- | --- | --- |
| `cacheTtl` | `1h` | How long the prompt cache stays warm after each request: `1h` or `5m`. |
| `guardTokens` | `50000` | The guard holds a cold send only when it writes at least this many tokens. `0` turns the guard off. |
| `display` | `band` | `band`: the row above the prompt. `status`: the status line, with no row. |
| `keepwarm` | `off` | `on`: keepwarm pings in every session. |

Change an option with `/plugin configure usage-mini@claude-usage-mini-mod`.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install usage-mini --marketplace manssorr/claude-usage-mini-mod
```

Answer `y` to add the marketplace, then press Enter to pick the user scope.

From a shell:

```bash
claude plugin install usage-mini --marketplace manssorr/claude-usage-mini-mod
```

In the Claude desktop app, where `/plugin` does not run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `manssorr/claude-usage-mini-mod`, then **Add plugin**.

## Test

```bash
claude plugin test .
```
