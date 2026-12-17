# dsh-pi-agent

Run the [Pi coding agent](https://github.com/earendil-works/pi) ([`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)) as a **subagent engine** inside [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) ([`@deepseek-ai/dsh`](https://www.npmjs.com/package/@deepseek-ai/dsh)): a DSH `SubagentProvider` plugin that drives a headless `pi --mode rpc` child process, so the DSH `subagent` tool (and any `ctx.subagents.startActivation(...)` caller) can delegate tasks to Pi.

> **Looking for one of these?**
> - *"How do I delegate tasks to pi inside DeepSeek Harness?"* — you are in the right place.
> - *"Claude Code / Codex subagents inside DSH?"* — DSH already supports those natively; this plugin adds pi as an engine option the same way.
> - *"Give pi subagents a web-visible transcript?"* — `mirrorSession` mirrors every run into a real DSH session, openable from the session list like an in-process child.

```
DSH subagent tool / startActivation
        │
dsh-pi-agent  (this plugin: provider + rpc client + transcript mirror)
        │  spawn + JSONL over stdio
        │  commands: set_model / prompt / abort
        ▼
pi --mode rpc   (the Pi agent loop, one-shot, in its own process)
```

Each delegation spawns a fresh headless child in the parent session's working directory: bare Pi system prompt, its own tools (`read`/`bash`/`edit`/`write`), its own `AGENTS.md` discovery. Nothing from the parent conversation, persona, or tool surface crosses the process boundary — `inheritsParentContext: false`, zero prompt collision. The main DSH loop stays untouched: this plugin never calls `ctx.agents.setFactory`.

## Why

Pi is a minimal harness: a ~300-token system prompt, four tools, and zero mid-session injections. DSH is a plugin-based platform: durable sessions, policies, approval chains, and a full prompt-assembly registry. This plugin gives you **DSH's engineering shell around Pi's clean engine** for delegated tasks: the model inside the child sees exactly what it would see running `pi` directly in the same working directory — no extra prompt sections, no extra tools, no hidden reminders.

## What the provider supports

- **Per-run model routing** — `capabilities.agentOptions`: when the delegating call (or this provider's `model` config) names a `provider/model`, the child is re-routed via Pi's `set_model` before the prompt; an unknown route degrades to Pi's default with a warning in the host log.
- **Structured output** — `capabilities.outputSchema`: when the caller supplies an `outputSchema`, the instruction to answer with one JSON value (plus the schema) rides along with the task, and the child's final JSON reply is validated locally against the seam's enforced schema subset (`type`, `properties`/`required`/`additionalProperties`, `items`, `enum`/`const`, exactly-one `oneOf`). A valid reply yields `SubagentResult.structured`; an invalid one settles the run as `stopReason: 'error'` with the violations in `diagnostic`.
- **Graceful abort** — `abort` stops the run without killing the process; the provider returns whatever assistant text the child had already produced, with `stopReason: 'aborted'`.
- **Bounded teardown** — every run ends with SIGTERM, escalating to SIGKILL if the child does not exit within a short grace window.
- **Inspectable transcript** — `mirrorSession` (default on): while the child runs, its RPC event stream is mirrored into a real DSH session (`turn/start`, `user/message`, `assistant/message` with token usage, `tool/call`, `tool/result`, `turn/end`). The run id *is* that session id, so a completed delegation can be opened from the session list and replayed like any in-process transcript. If the mirror cannot be created the run continues normally ("continues without it" warning in the host log).

## Install

```bash
npm install dsh-pi-agent
```

The package is on the npm registry ([dsh-pi-agent](https://www.npmjs.com/package/dsh-pi-agent)). Mount it from any DSH profile (see [dsh-pi](https://github.com/Micheleww/dsh-pi) for a ready-made web profile).

## Usage

Mount in the profile patch layer (`cordis.patch.yml`):

```yaml
- insert:
    - id: subagent-pi
      name: 'dsh-pi-agent'
      config:
        providerName: pi
        piPath: 'pi'                  # or an absolute path (e.g. a wrapper)
        model: 'provider/model'        # omit for pi's configured default
        timeoutMs: 600000
        mirrorSession: true

    - id: tool-subagent-pi
      name: '@deepseek-ai/dsh-tool-subagent'
      config:
        provider: pi                  # pi engine, separate tool name
        toolName: subagent_pi
        modelSelection: false
        maxDepth: 'provider-managed'
```

The bundle adds a **second** delegation tool (`subagent_pi`) bound to pi; the preset's native `subagent` (DSH `spawn`/`fork` engines) is left untouched. The model picks `subagent` for DSH-native children and `subagent_pi` for pi children — no preset override needed, because a distinct tool name never collides with the preset's delegation group.

### Config

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `providerName` | `string` | `'pi'` | Provider name on `ctx.subagents` (unique per mounted instance) |
| `piPath` | `string` | `'pi'` | Pi executable; resolved from `PATH` (or a wrapper script) |
| `cwd` | `string` | parent session's cwd | Working directory override for children |
| `model` | `string` | — | Provider-level model route (`provider/model`) |
| `args` | `string[]` | — | Extra pi CLI args (e.g. `--append-system-prompt <file>` injects a system prompt into every child) |
| `timeoutMs` | `number` | `600000` | Maximum wall-clock time for one run |
| `mirrorSession` | `boolean` | `true` | Mirror the run into an inspectable DSH session |

To expose the model fields on the tool itself, set `modelSelection: true` on `tool-subagent` (requires the provider's `agentOptions` capability, which this provider declares). `outputSchema` is a seam-level capability: pass the schema to `ctx.subagents.startActivation(...)` from a tool or workflow that wants structured results.

## Requirements

- Node.js ≥ 20
- [`pi`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) (`npm i -g @earendil-works/pi-coding-agent`) on `PATH` (or pass `piPath`)
- [DSH](https://www.npmjs.com/package/@deepseek-ai/dsh) (`npm i -g @deepseek-ai/dsh`) with a profile exposing `sessions` and `subagents` services (the standard subagent assembly)
- Peer deps: `@deepseek-ai/cordis`, `@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-session`, `@deepseek-ai/dsh-subagent`

Related: the [pi ecosystem](https://github.com/earendil-works/pi) also has [pi-gui](https://github.com/minghinmatthewlam/pi-gui), [pi-hosts](https://github.com/hunvreus/pi-hosts), [pi-zentui](https://www.npmjs.com/package/pi-zentui); DSH natively bridges [Claude Code](https://www.npmjs.com/package/@deepseek-ai/dsh-subagent-claude-code) and [Codex](https://www.npmjs.com/package/@deepseek-ai/dsh-subagent-codex) as subagent engines — dsh-pi-agent adds **pi** as an engine the same way.

## License

MIT
