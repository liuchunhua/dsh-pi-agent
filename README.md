# dsh-pi-agent

Run the [Pi coding agent](https://github.com/earendil-works/pi) ([`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)) as a **subagent engine** inside [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) ([`@deepseek-ai/dsh`](https://www.npmjs.com/package/@deepseek-ai/dsh)): a DSH `SubagentProvider` plugin that drives a headless `pi --mode rpc` child process, so the DSH `subagent` tool (and any `ctx.subagents.startActivation(...)` caller) can delegate tasks to Pi.

> **Looking for one of these?**
> - *"How do I delegate tasks to pi inside DeepSeek Harness?"* — you are in the right place.
> - *"Claude Code / Codex subagents inside DSH?"* — DSH already supports those natively; this plugin adds pi as an engine option the same way.
> - *"Give pi subagents a web-visible transcript?"* — `mirrorSession` mirrors every run into a real DSH session; with the bundled UI patch it opens from the subagent catalog like an in-process child.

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
- **Graceful abort** — `abort` stops the run without killing the process; the provider returns whatever assistant text the child had already produced, with `stopReason: 'aborted'`. A run cancelled before its prompt is sent never starts a child.
- **Pi-side failures reported** — Pi ends a failed turn exactly like a finished one; only the final assistant message carries the failure. A run that fails on Pi's side (retries exhausted) settles as `stopReason: 'error'` with Pi's error text in `diagnostic`, instead of passing earlier text off as the result. A run Pi retries or continues (auto-compaction) is awaited to its real end.
- **Startup failures surfaced** — a `pi` that cannot start (bad `piPath`, a wrapper that fails to launch) fails the run at once with the spawn error; the child's stderr and its exit line go to the host log.
- **Bounded teardown** — every run ends by closing the child's stdin and signalling its process group, SIGTERM first and SIGKILL if it does not exit within a short grace window. The signal goes to the group, so the Pi really running behind a wrapper script or a container is stopped even where the wrapper neither forwards signals nor passes on the end of stdin.
- **No waiting on nothing** — a command Pi never answers fails on its own deadline (`commandTimeoutMs`) instead of holding the run to its end; a command Pi cannot even parse fails with the reason; a task Pi hands to one of its extension commands (`disposition: "handled"` — no run follows) is reported as an error at once. Extension dialogs are declined automatically — nobody is at a terminal to answer them — and extension notices and errors go to the host log.
- **Inspectable transcript** — `mirrorSession` (default on): while the child runs, its RPC event stream is mirrored into a real DSH session (`turn/start`, `user/message`, `assistant/message` with token usage, `tool/call`, `tool/result`, `turn/end`). The run id *is* that session id, so a completed delegation can be replayed like any in-process transcript. Opening it from the subagent catalog takes the UI patch below. If the mirror cannot be created the run continues normally ("continues without it" warning in the host log).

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
| `commandTimeoutMs` | `number` | `30000` | How long pi may take to answer one RPC command; raise it for a pi whose extensions are slow to load |
| `mirrorSession` | `boolean` | `true` | Mirror the run into an inspectable DSH session |

To expose the model fields on the tool itself, set `modelSelection: true` on `tool-subagent` (requires the provider's `agentOptions` capability, which this provider declares). `outputSchema` is a seam-level capability: pass the schema to `ctx.subagents.startActivation(...)` from a tool or workflow that wants structured results.

### Wrapper scripts and containers

`piPath` may name a launcher script instead of the `pi` binary — [`bin/pi-docker`](bin/pi-docker) is one that runs pi in a container. A wrapper has to meet two expectations:

- **Plain pipes, no pseudo-terminal.** A tty's line discipline truncates input lines at 4096 bytes, and the `prompt` command carries the whole task on one line, so a longer task never arrives whole. Pi then answers that it could not parse the command, and the run fails at once with a diagnostic that says so — rather than hanging until `timeoutMs`. (`podman run -i` is right; adding `--tty`, or a compose service with `tty: true`, is not.)
- **Teardown has to reach pi.** The client closes the child's stdin and then signals its process group. Any wrapper with pipe stdio passes the end of stdin on, and the signal reaches whatever the wrapper started; a wrapper need not forward signals itself. (`exec`-ing the real command in the script is still the tidiest.)

Lines a wrapper prints to stdout that are not JSON (a banner, for instance) are reported to the host log and ignored.

A task that starts with one of pi's own slash commands is dispatched to that extension command instead of being run, and the delegation fails with a diagnostic saying so; the RPC `prompt` command has no switch for turning command expansion off.

### Opening pi transcripts in the DSH UI

The stock DSH web UI (through `dsh-v0.3.0-rc.4`) lists every external run in the subagent catalog as an inert row: it cannot be opened. [`release-dsh-v0.3.0-rc.1.patch`](release-dsh-v0.3.0-rc.1.patch) changes that in DSH's `ui-subagent` client package:

- an external run whose provider wrote a real child Session — which `mirrorSession` does for every pi run — is listed and opened like an in-process child: live/done status, timing, token totals, and click-through from the catalog and the activity feed;
- the sidebar chat of a child Session gains a parent/child breadcrumb that links back to its parent.

Without the patch the mirror still writes the transcript to the session store; only the click-through from the subagent panel is missing.

Apply it to a DSH source checkout, then rebuild the client from that checkout as usual:

```bash
git -C <deepseek-harness> apply <path-to-dsh-pi-agent>/release-dsh-v0.3.0-rc.1.patch
```

The patch was written against `release/dsh-v0.3.0-rc.1` and still applies cleanly on `release/dsh-v0.3.0-rc.4`.

## Requirements

- Node.js as required by your DSH release (`@deepseek-ai/dsh` 0.3.0-rc declares `^24.22.3 || >=26.13.1`)
- [`pi`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) (`npm i -g @earendil-works/pi-coding-agent`) on `PATH` (or pass `piPath`). Version 0.87 or newer is recommended: older versions do not emit `agent_settled`, so every run settles two seconds after it ends.
- [DSH](https://www.npmjs.com/package/@deepseek-ai/dsh) (`npm i -g @deepseek-ai/dsh`) with a profile exposing `sessions` and `subagents` services (the standard subagent assembly)
- Peer deps: `@deepseek-ai/cordis`, `@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-session`, `@deepseek-ai/dsh-subagent`

Related: the [pi ecosystem](https://github.com/earendil-works/pi) also has [pi-gui](https://github.com/minghinmatthewlam/pi-gui), [pi-hosts](https://github.com/hunvreus/pi-hosts), [pi-zentui](https://www.npmjs.com/package/pi-zentui); DSH natively bridges [Claude Code](https://www.npmjs.com/package/@deepseek-ai/dsh-subagent-claude-code) and [Codex](https://www.npmjs.com/package/@deepseek-ai/dsh-subagent-codex) as subagent engines — dsh-pi-agent adds **pi** as an engine the same way.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit against the DSH versions in devDependencies
npm test            # node:test against a scripted fake `pi --mode rpc` child
npm run build       # emits dist/, the only published directory
```

`npm test` compiles `src/` and `test/` into `.test-build/` first; nothing under it is published. The fake child lives in [`test/fixtures/fake-pi.mjs`](test/fixtures/fake-pi.mjs) and follows Pi's real event sequencing (`turn_end`, `agent_end`, `agent_settled`, retries) and shutdown behaviour, so the suite needs neither a Pi install nor network access.

`src/rpc-client.ts` ports parts of Pi's own RPC client (MIT); see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

## License

MIT
