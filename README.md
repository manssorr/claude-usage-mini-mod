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
- In the terminal, type `/usage-mini cancel` to stop a held prompt while it waits for a compaction.

## Options

| Option | Default | |
| --- | --- | --- |
| `cacheTtl` | `1h` | How long the prompt cache stays warm after each reply: `1h` or `5m`. Change it with `/plugin configure usage-mini@claude-usage-mini-mod`. |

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
