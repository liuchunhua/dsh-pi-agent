# dsh-pi-agent

Run the [Pi coding agent](https://github.com/earendil-works/pi) ([`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)) as a **subagent engine** inside [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) ([`@deepseek-ai/dsh`](https://www.npmjs.com/package/@deepseek-ai/dsh)): a DSH `SubagentProvider` plugin that drives a headless `pi --mode rpc` child process, so the DSH `subagent` tool (and any `ctx.subagents.startActivation(...)` caller) can delegate tasks to Pi.

> **Looking for one of these?**
> - *"How do I delegate tasks to pi inside DeepSeek Harness?"* — you are in the right place.
> - *"Claude Code / Codex subagents inside DSH?"* — DSH already supports those natively; this plugin adds pi as an engine option the same way.
> - *"Run pi in a container, set up by nothing but an image name — and let the model choose the image, the mounts or the model per task?"* — [`container`](#running-pi-in-a-container) and [`profiles`](#profiles-settings-the-model-picks-per-call), below.
> - *"Give pi subagents a web-visible transcript?"* — `mirrorSession` mirrors every run into a real DSH session; with the bundled UI patch it opens from the subagent catalog like an in-process child.

```
DSH subagent tool / startActivation
        │
dsh-pi-agent  (this plugin: provider + rpc client + transcript mirror)
        │  spawn + JSONL over stdio: `pi` itself, or `<runtime> run … <image>`
        │  commands: set_model / set_thinking_level / prompt / abort
        ▼
pi --mode rpc   (the Pi agent loop, one-shot: in its own process, or in a container of its own)
```

Each delegation spawns a fresh headless child in the delegating call's working directory (the cwd DSH resolves for the call, which is not necessarily the parent session's initial one): bare Pi system prompt, its own tools (`read`/`bash`/`edit`/`write`), its own `AGENTS.md` discovery. Nothing from the parent conversation, persona, or tool surface crosses the process boundary — `inheritsParentContext: false`, zero prompt collision. The main DSH loop stays untouched: this plugin never calls `ctx.agents.setFactory`.

## Why

Pi is a minimal harness: a ~300-token system prompt, four tools, and zero mid-session injections. DSH is a plugin-based platform: durable sessions, policies, approval chains, and a full prompt-assembly registry. This plugin gives you **DSH's engineering shell around Pi's clean engine** for delegated tasks: the model inside the child sees exactly what it would see running `pi` directly in the same working directory — no extra prompt sections, no extra tools, no hidden reminders.

## What the provider supports

- **Per-run model routing** — `capabilities.agentOptions`: when the delegating call (or this provider's `model` config, or a profile's) names a `provider/model`, the child is re-routed via Pi's `set_model` before the prompt; an unknown route degrades to Pi's default with a warning in the host log. A thinking level follows as `set_thinking_level`.
- **Model parameters reported as Pi applied them** — Pi clamps a thinking level to what the selected model supports (one defined without `reasoning` has `off` only) and answers `success` all the same. The provider reads the level back, so a level Pi did not apply is a warning in the host log instead of a silent `off`.
- **Profiles the model picks** — `capabilities.agentPreset`, where `profiles` is configured: a profile is a named set of model and container settings the deployment wrote, and a delegation names one with `agent_preset` — the one argument DSH's delegation tool passes through to a provider. The model picks between images, mounts, networks, models and thinking levels, and changes nothing else.
- **Container mode** — with `container` configured, the provider starts a container runtime in place of `piPath`: one run is one container of the named image, the working directory mounted at its own path. No wrapper script, no compose file — the image is the setup.
- **Graceful abort** — `dispose()` and the delegating call's abort signal both stop the run through Pi's `abort` command first (a run cancelled before its prompt goes out never starts one); teardown then escalates SIGTERM → SIGKILL over the child's whole process group, so neither a wedged child nor a wrapper script around pi can outlive it.
- **Pi-side failures reported** — Pi ends a failed turn exactly like a finished one; only the final assistant message carries the failure. A run that fails on Pi's side (retries exhausted) settles as `stopReason: 'error'` with Pi's error text in `diagnostic`, instead of passing earlier text off as the result. A run Pi retries or continues (auto-compaction) is awaited to its real end.
- **Startup failures surfaced** — a `pi` that cannot start (bad `piPath`, a wrapper that fails to launch) fails the run at once with the spawn error; the child's stderr and its exit line go to the host log.
- **Bounded teardown** — every run ends by closing the child's stdin and signalling its process group, SIGTERM first and SIGKILL if it does not exit within a short grace window. The signal goes to the group, so the Pi really running behind a wrapper script or a container is stopped even where the wrapper neither forwards signals nor passes on the end of stdin. A SIGKILL ends the runtime's own process and not what it started, so a container the plugin started is then removed by the name the plugin gave it.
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
| `piPath` | `string` | `'pi'` | Pi executable; resolved from `PATH` (or a wrapper script). Not read when `container` is configured |
| `cwd` | `string` | — | Working directory override; omitted, the child starts in the delegating call's working directory — the cwd DSH resolves for that call, not the parent session's initial one |
| `model` | `string` | — | Model route (`provider/model`) for every run; a profile's model, or one the call names itself, wins |
| `thinkingLevel` | `string` | — | Pi thinking level for every run (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`); a profile's level, or a reasoning effort the call names, wins. Omit for pi's own default |
| `args` | `string[]` | — | Extra pi CLI args (e.g. `--append-system-prompt <file>` injects a system prompt into every child) |
| `timeoutMs` | `number` | `600000` | Maximum wall-clock time for one run |
| `commandTimeoutMs` | `number` | `30000` | How long pi may take to answer one RPC command; raise it for a pi whose extensions are slow to load |
| `mirrorSession` | `boolean` | `true` | Mirror the run into an inspectable DSH session |
| `container` | `object` | — | Run pi in a container the plugin starts: [Running pi in a container](#running-pi-in-a-container) |
| `profiles` | `object` | — | Named model and container settings the model picks per call: [Profiles](#profiles-settings-the-model-picks-per-call) |

To expose the model fields on the tool itself, set `modelSelection: true` on `tool-subagent` (requires the provider's `agentOptions` capability, which this provider declares). Those fields name routes DSH knows — they are checked against the host's model-selection setting, or the parent's own route — so a provider only pi knows cannot be picked that way: put model parameters on a [profile](#profiles-settings-the-model-picks-per-call) instead. `agentOptions` carries `provider`, `model` and `reasoningEffort` only — Pi RPC 1.11.0 has no output-limit command, so a delegation that also sets `maxTokens` is refused at once with an error naming it, rather than being ignored.

### Wrapper scripts and containers

`piPath` may name a launcher script instead of the `pi` binary — [`bin/pi-docker`](bin/pi-docker) is one that runs pi in a container. For a container the plugin starts and configures itself, see [Running pi in a container](#running-pi-in-a-container) below. A wrapper has to meet two expectations:

- **Plain pipes, no pseudo-terminal.** A tty's line discipline truncates input lines at 4096 bytes, and the `prompt` command carries the whole task on one line, so a longer task never arrives whole. Pi then answers that it could not parse the command, and the run fails at once with a diagnostic that says so — rather than hanging until `timeoutMs`. (`podman run -i` is right; adding `--tty`, or a compose service with `tty: true`, is not.)
- **Teardown has to reach pi.** The client closes the child's stdin and then signals its process group. Any wrapper with pipe stdio passes the end of stdin on, and the signal reaches whatever the wrapper started; a wrapper need not forward signals itself. (`exec`-ing the real command in the script is still the tidiest.)

Lines a wrapper prints to stdout that are not JSON (a banner, for instance) are reported to the host log and ignored.

A task that starts with one of pi's own slash commands is dispatched to that extension command instead of being run, and the delegation fails with a diagnostic saying so; the RPC `prompt` command has no switch for turning command expansion off.

### Running pi in a container

With `container` configured, every run starts the image instead of `piPath`:

```yaml
- insert:
    - id: subagent-pi
      name: 'dsh-pi-agent'
      config:
        providerName: pi
        mirrorSession: true
        container:
          image: localhost/pi:1.10.0     # the setup: an image whose entrypoint is pi
          network: host
          memory: 6g
          envFile: ['/srv/pi/.env']      # for keys pi reads from its environment

    # (the delegation tool as above: tool-subagent bound to provider `pi`)
```

One run is one container, started with a command line of this shape — the host log carries the exact one for every run:

```
podman run --rm -i --pull never --name dsh-pi-<id> \
  --label dsh-pi-agent=pi --label dsh-pi-agent.run=<run id> \
  -v <cwd>:<cwd> -w <cwd> \
  -v ~/.pi/agent/auth.json:/root/.pi/agent/auth.json     # and models.json, trust.json, skills: those that exist
  [-v host:container[:options] …] [-e NAME …] [--env-file FILE …] \
  [--network MODE] [--memory LIMIT] [--shm-size SIZE] [--cpus N] [extraArgs …] \
  <image> --mode rpc --no-session [args]
```

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `image` | `string` | — (required) | Image to run. Its entrypoint takes pi's flags (`--mode rpc …`), as a pi image's does |
| `command` | `string[]` | the image's entrypoint | What runs in place of the entrypoint: `['pi']` for an image whose entrypoint is something else. Further items are arguments, given before pi's own flags |
| `runtime` | `string` | first of `podman`, `docker` on `PATH` | The runtime's executable: a name on `PATH`, or a path |
| `agentDir` | `string \| false` | `'/root/.pi/agent'` | Where inside the container the host's pi agent directory is mounted: `auth.json`, `models.json`, `trust.json` and `skills`, whichever exist. `false` mounts none of them |
| `mounts` | `string[]` | — | Extra bind mounts, `host[:container[:options]]`. `~` expands on the host side; without a container path, a mount lands at its host path. The host path has to exist and be a file or a directory |
| `env` | `object` | — | Variables for pi, by name and value. They reach the container through the runtime's environment, never on its command line — where any process of the same user could read them |
| `envFile` | `string[]` | — | Files the runtime reads `KEY=VALUE` lines from (`--env-file`) |
| `passEnv` | `string[]` | — | Host variables passed through by name; one that is unset on the host is not passed |
| `network` | `string` | the runtime's default | `--network` mode, e.g. `host` or `none` |
| `memory` | `string` | — | `--memory` limit, e.g. `6g` |
| `shmSize` | `string` | — | `--shm-size`, e.g. `1g` |
| `cpus` | `number` | — | `--cpus` limit |
| `pull` | `string` | `'never'` | `--pull` policy. `never`: the image has to be stored locally, and one that is not fails the run at once with a plain error. `missing`: the runtime fetches it. `always`: the runtime checks for a newer one |
| `extraArgs` | `string[]` | — | Raw `run` flags, placed just before the image, for what the keys above do not cover (`--device`, `--security-opt`, …) |

**The working directory** is bind-mounted at its own path, so a path pi reports inside the container is the same one on the host and the parent session can open what the child wrote. With rootless podman the container's root is the user running it, so what the child writes is that user's on the host; a rootful daemon leaves it root's.

**Credentials** come from where a host pi keeps them: `auth.json`, `models.json`, `trust.json` and `skills` of the host's pi agent directory (`~/.pi/agent`, or `PI_CODING_AGENT_DIR`) are mounted into the container. `settings.json` is left out on purpose — it sets up a host pi (extensions, key bindings, the default provider) for a container that may not have what it needs; where the default provider matters, name the model with `model`, or a profile's. A key pi reads from its environment — an `apiKey` in `models.json` that refers to a variable, a token kept outside the agent directory — has to be passed explicitly: `envFile`, `env` or `passEnv`. "No API key found" from a run that has the files mounted is this.

**Teardown.** `--rm` removes the container once pi exits, which covers the ordinary path: the runtime passes the SIGTERM on to pi, and pi exits. A SIGKILL ends the runtime's own process and not what it started, so at that point the plugin removes the container by the name it gave it — `podman rm -f -t 0`, because podman's plain `rm -f` would first offer a container that has just ignored a SIGTERM another 10 s before the SIGKILL (docker's and nerdctl's `rm -f` kill at once). A removal that fails is a warning in the host log. Every container carries the label `dsh-pi-agent=<provider name>`: `podman ps -a --filter label=dsh-pi-agent` shows what is still around.

**Runtimes.** The plugin refuses to load when no runtime is found — a host without one is a deployment mistake, not a run's failure. When DSH runs as a service, the `PATH` that counts is the service's; name a path in `runtime` where it differs. Only podman is exercised by this repository's tests (rootless, 6.2, with a pi 1.10 image); docker and nerdctl are addressed with the same flags, untested.

Everything else about a run — the transcript mirror, abort, the command deadline, `args`, [model parameters](#model-parameters) — is the same in and out of a container.

### Profiles: settings the model picks per call

A profile is a named set of model and container settings, written by the deployment; a delegation picks one per call. Only what a profile says can vary — the model chooses among the deployment's own options, and nothing else.

```yaml
    - id: subagent-pi
      name: 'dsh-pi-agent'
      config:
        providerName: pi
        container:
          image: localhost/pi:1.10.0
          envFile: ['/srv/pi/.env']
        profiles:
          tools:                          # an image with more on it, and a cache worth keeping
            container:
              image: localhost/pi:extended
              mounts: ['~/.cache:/root/.cache']
          offline:                        # no network, a smaller model, thinking low
            model: tianyi/Xing4.1-Preview
            thinkingLevel: low
            container:
              network: none

    - id: tool-subagent-pi
      name: '@deepseek-ai/dsh-tool-subagent'
      config:
        provider: pi
        toolName: subagent_pi
        modelSelection: false
        maxDepth: 'provider-managed'
        allowedAgentPresets: [tools, offline]   # the ids offered to the model
        # agentPreset: tools                     # optional: the profile a call gets when it names none
```

| Key | Type | Description |
| --- | --- | --- |
| `model` | `string` | Pi model route (`provider/model`) for runs on the profile |
| `thinkingLevel` | `string` | Pi thinking level for runs on the profile |
| `container` | `object` | What the profile changes of the `container` settings. `mounts`, `envFile`, `passEnv` and `extraArgs` are added to the base's, `env` is merged into it, and every other setting (`image`, `network`, `memory`, `agentDir`, …) replaces it. Needs `container` configured |

With `allowedAgentPresets` set, the delegation tool gains an `agent_preset` argument — an enum of exactly those ids. A call naming anything else is refused by the tool; one naming none runs on the provider's own settings, or on `agentPreset` where that is set. Two requirements come with it: the DSH profile has to mount the agent-presets service (`@deepseek-ai/dsh-agent-preset-registry`, part of the standard web profile — without it the tool refuses to load; should the tool load before the registry does, it says so, and `inject: [agentPresets]` on the tool's entry makes it wait), and the ids have to be this provider's own profiles — with `allowedAgentPresets` on the tool and no `profiles` on the provider, the tool rejects the provider. The ids need no registration in DSH's preset registry: this provider resolves them itself.

When the tool comes from a bundle (this package's patch, as above) and `allowedAgentPresets` is added from a profile's `cordis.patch.yml`, an entry with the same `id` **replaces** the tool's whole `config` — DSH merges patch layers key by key, not key by key within `config` — so the override has to carry the bundle's keys as well:

```yaml
- id: tool-subagent-pi
  config:
    provider: pi
    toolName: subagent_pi
    modelSelection: false
    maxDepth: 'provider-managed'
    allowedAgentPresets: [tools, offline]
```

With only `allowedAgentPresets` the tool fails to load with `$.provider missing required value`.

The model sees the ids and nothing else — DSH describes the argument generically — so name a profile for what it gives the child, and say what each one is for where the parent agent reads its instructions (`AGENTS.md`, its preset). Profiles without `container` work on a host pi too: they carry model parameters only.

### Model parameters

Which model pi runs, and how hard it thinks, is decided in three places — the leftmost that is set wins:

| | The call (`agentOptions`) | The profile | The provider's config |
| --- | --- | --- | --- |
| Model | `provider` + `model` | `model` | `model` |
| Thinking level | `reasoningEffort` | `thinkingLevel` | `thinkingLevel` |

- The model is a pi route (`provider/model`), sent as `set_model` before the prompt. One pi does not know is reported in the host log, and pi's default is kept.
- The thinking level is one of pi's — `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` — sent as `set_thinking_level` right after the model. A call's `reasoningEffort` counts where it is one of those names (DSH's `none` is pi's `off`); any other id is reported, and the next level in line applies.
- What "the call" carries is the `agentOptions` set on the tool itself — which therefore beats every profile. With `modelSelection: true` the model's own `provider`/`model`/`reasoning_effort` fields are the call's too, and so is the host setting's default child route, a DSH route pi is unlikely to know; leave `modelSelection` off, and the call is the tool's `agentOptions` and nothing else.
- **No output limit** — Pi RPC 1.11.0 cannot cap a child's output, so `agentOptions` takes `provider`, `model` and `reasoningEffort` and nothing else: a call that also sets `maxTokens` fails at once with an error naming it, instead of the limit being dropped on the floor.
- Pi clamps a level to what the selected model supports — a model defined without `reasoning` has `off` only; `xhigh` and `max` take an explicit mapping — and answers `success` either way. The provider reads the level back after setting it, and warns: `thinking level "high" was asked for, but pi set "off" for tianyi/Xing4.1-Preview …`. For a model that does reason, that is its definition to fix (`"reasoning": true` in pi's `models.json`).

### Opening pi transcripts in the DSH UI

The stock DSH web UI (through `dsh-v0.4.0-alpha.1`) lists every external run in the subagent catalog as an inert row: it cannot be opened, and shows it as not running throughout. [`release-dsh-v0.3.0-rc.1.patch`](release-dsh-v0.3.0-rc.1.patch) changes that, and carries two more DSH changes this package relies on:

- an external run whose provider wrote a real child Session — which `mirrorSession` does for every pi run — is listed and opened like an in-process child: live/done status, timing, token totals, and click-through from the catalog and the activity feed;
- the sidebar chat of a child Session gains a parent/child breadcrumb that links back to its parent.

The patch touches four DSH packages:

- `ui-subagent` (client): the two bullets above.
- `api-session-controller` (host): `sessionController.setExternalRunning(sessionId, running)`. A Session runs only while a live Agent does, and a mirrored pi Session has none — so the provider declares the run's live state through this and the panel's running status follows.
- `subagent` and `tool-subagent` (host): a delegation tool takes an optional `description` config key, and a provider may expose an optional `description`; either is put first in the tool's description so the model can tell same-worded tools apart. A configured value wins over the provider's, and a blank one falls back to it.

Without the patch the mirror still writes the transcript to the session store — but the catalog click-through, the live running status of a mirrored run, and the tool-description enhancements are unavailable, and a configured `description` may fall back to the tool's generic one.

Apply it to a DSH source checkout, then rebuild `ui-subagent`, `api-session-controller`, `subagent` and `tool-subagent` from that checkout as usual:

```bash
git -C <deepseek-harness> apply <path-to-dsh-pi-agent>/release-dsh-v0.3.0-rc.1.patch
```

The patch file keeps its historical name; it carries only the DSH changes this package depends on — the twelve files in the patch — and has been reverse-verified against a checkout of `dsh-v0.4.0-alpha.1` with the local patches applied. Apply it to a clean checkout of that release, not to a workspace that already carries other local changes. Regenerate it with `git -C <deepseek-harness> diff HEAD > release-dsh-v0.3.0-rc.1.patch` after changing DSH.

## Requirements

- Node.js as required by your DSH release (`@deepseek-ai/dsh` 0.4.0-alpha.1 declares `^24.22.3 || >=26.13.1`)
- [`pi`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) (`npm i -g @earendil-works/pi-coding-agent`) on `PATH` (or pass `piPath`) — not needed in container mode, where the image brings it. Version 0.87 or newer is recommended: older versions do not emit `agent_settled`, so every run settles two seconds after it ends.
- In container mode: `podman` or `docker` on the `PATH` DSH runs with (or `container.runtime` naming one), and the image stored locally.
- [DSH](https://www.npmjs.com/package/@deepseek-ai/dsh) (`npm i -g @deepseek-ai/dsh`) with a profile exposing `sessions` and `subagents` services (the standard subagent assembly)
- Peer deps: `@deepseek-ai/cordis`, `@deepseek-ai/schemastery`, `@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-session`, `@deepseek-ai/dsh-subagent`

Related: the [pi ecosystem](https://github.com/earendil-works/pi) also has [pi-gui](https://github.com/minghinmatthewlam/pi-gui), [pi-hosts](https://github.com/hunvreus/pi-hosts), [pi-zentui](https://www.npmjs.com/package/pi-zentui); DSH natively bridges [Claude Code](https://www.npmjs.com/package/@deepseek-ai/dsh-subagent-claude-code) and [Codex](https://www.npmjs.com/package/@deepseek-ai/dsh-subagent-codex) as subagent engines — dsh-pi-agent adds **pi** as an engine the same way.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit against the DSH versions in devDependencies
npm test            # node:test against a scripted fake `pi --mode rpc` child
npm run build       # emits dist/, the only published directory
```

`npm test` compiles `src/` and `test/` into `.test-build/` first; nothing under it is published. The fake child lives in [`test/fixtures/fake-pi.mjs`](test/fixtures/fake-pi.mjs) and follows Pi's real event sequencing (`turn_end`, `agent_end`, `agent_settled`, retries) and shutdown behaviour; the container tests run against a fake runtime shaped like podman ([`test/fixtures/fake-runtime.mjs`](test/fixtures/fake-runtime.mjs)). The suite needs neither a Pi install, nor a container runtime, nor network access.

[`test/e2e-container.mjs`](test/e2e-container.mjs) is the real thing — podman, a pi image, and one real prompt in its first part — and is not part of `npm test`. It loads `dist/`, so build first:

```bash
npm run build
PI_E2E_ENV_FILE=/path/to/pi.env node test/e2e-container.mjs [image]   # PI_E2E_PARTS=2,3 leaves out the real prompt
```

It covers a real run with the working directory mounted, a profile switching the image, the model parameters answered over RPC, and a container only a SIGKILL stops — which must leave nothing behind.

[`test/e2e-dsh-stack.mjs`](test/e2e-dsh-stack.mjs) puts the plugin in the real DSH stack instead — the delegation tool, the preset registry and the subagent seam of a built `deepseek-harness` checkout — with the fake runtime standing in for podman, and checks that a profile the model picks with `agent_preset` reaches the provider:

```bash
PI_E2E_DSH_ROOT=/path/to/deepseek-harness node test/e2e-dsh-stack.mjs
```

`src/rpc-client.ts` ports parts of Pi's own RPC client (MIT); see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

## License

MIT
