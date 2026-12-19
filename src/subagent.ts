/**
 * dsh-pi-subagent — a DSH subagent provider whose child is the Pi coding agent.
 *
 * Each accepted run spawns a headless `pi --mode rpc` child, prompts it with
 * the task, and returns the last assistant message as the run's output. The
 * child runs to completion and exits — a one-shot, out-of-process engine,
 * exactly like DSH's own `subagent-claude-code` and `subagent-codex` bridges,
 * but for the Pi coding agent.
 *
 * RPC (instead of `pi -p`) lets the provider:
 * - route the child to an explicit model via `set_model` when the delegating
 *   call (or this provider's config) names one — `capabilities.agentOptions`;
 * - abort gracefully: `abort` stops the run without killing the process, and
 *   the partial assistant text is returned with `stopReason: 'aborted'`;
 * - tell a failed run from a finished one: Pi ends both with `agent_end`, and
 *   only the final assistant message carries the failure, which settles the
 *   run as `stopReason: 'error'` with Pi's error in `diagnostic`;
 * - escalate shutdown SIGTERM → SIGKILL over the child's whole process group,
 *   so neither a wedged child nor a wrapper script around pi can outlive it;
 * - fail fast where waiting is pointless: a command pi never answers, a task
 *   pi hands to one of its extension commands instead of running it.
 *
 * The child may also be a container the plugin starts itself (`container`):
 * then the image is the deployment's whole setup, and a `profiles` entry is a
 * named set of model and container settings the model picks per call with
 * `agent_preset`.
 *
 * The child is a bare `pi` process: it loads its own system prompt, its four
 * tools, and the workspace's context files (`AGENTS.md`/`CLAUDE.md`). Nothing
 * from the parent conversation, persona, or tool surface crosses the process
 * boundary — `inheritsParentContext: false`, zero prompt collision.
 *
 * Mount alongside a delegation tool bound to it (the package's bundle patch
 * adds a second tool, leaving the preset's native `subagent` untouched):
 *
 * ```yaml
 * - insert:
 *     - id: subagent-pi
 *       name: 'dsh-pi-agent/subagent'
 *       config:
 *         providerName: pi
 *
 *     - id: tool-subagent-pi
 *       name: '@deepseek-ai/dsh-tool-subagent'
 *       config:
 *         provider: pi          # pi as the delegation engine
 *         toolName: subagent_pi
 *         modelSelection: false
 *         maxDepth: 'provider-managed'
 * ```
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { type ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {
  ResolvedSubagentStartRequest,
  SubagentCapabilities,
  SubagentProvider,
  SubagentResult,
  SubagentRun,
} from '@deepseek-ai/dsh-subagent'
import { DEFAULT_RESPONSE_TIMEOUT_MS, PiRpcClient } from './rpc-client.ts'
import { PiTranscriptMirror } from './mirror.ts'
import { parseStructured, structuredInstruction } from './structured.ts'
import {
  containerLaunch,
  removeContainer,
  resolveRuntime,
  validateContainerSettings,
  type ContainerConfig,
  type ContainerOverrides,
} from './container.ts'

export const name = 'subagent-pi'

export const inject = ['subagents', 'sessions', 'sessionData']

/**
 * A named set of model and container settings the model picks per call with
 * `agent_preset` — the one argument the delegation tool lets through to a
 * provider, listed by the deployment (`allowedAgentPresets` on the tool).
 */
export interface Profile {
  /**
   * Pi model route (`provider/model`) for runs on this profile. Wins over the
   * provider's `model`, loses to a model the delegating call names itself.
   */
  model?: string
  /** Pi thinking level for runs on this profile; wins over `thinkingLevel`, loses to a reasoning effort the call names. */
  thinkingLevel?: string
  /**
   * What the profile changes of the `container` settings: lists are added to
   * theirs, anything else replaces it. The image and the mounts a task runs
   * with are decided here — chosen by the model, all of them the deployment's own.
   */
  container?: ContainerOverrides
}

/** Config: how to spawn and drive the child pi process. */
export interface Config {
  /** Provider name on `ctx.subagents` (default `pi`). Must be unique per mounted instance. */
  providerName?: string
  /** Pi executable (default `pi`, resolved from PATH; or an absolute path). Left alone when `container` is configured. */
  piPath?: string
  /** Pi model route (`provider/model`). Omit for pi's configured default. */
  model?: string
  /** Pi thinking level for every run (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Omit for pi's own default. */
  thinkingLevel?: string
  /** Working-directory override; omit to inherit the delegating parent session's cwd. */
  cwd?: string
  /** Extra arguments passed to every pi invocation (e.g. `['--no-context-files']`). */
  args?: string[]
  /** Maximum wall-clock time for one run in ms (default 600000 = 10 minutes). */
  timeoutMs?: number
  /** How long pi may take to answer one RPC command in ms (default 30000). Raise it for a pi whose extensions are slow to load. */
  commandTimeoutMs?: number
  /** Mirror the run into a real DSH session so the transcript is inspectable (default true). */
  mirrorSession?: boolean
  /** Run pi in a container the plugin starts, instead of spawning `piPath`. */
  container?: ContainerConfig
  /** Profiles the model may pick per call; see `Profile`. Enables the provider's `agentPreset` capability. */
  profiles?: Record<string, Profile>
}

const stringList = z.array(z.string())
/** The container settings as config; `image` is checked in code, so that the same schema serves a profile's overrides. */
const containerSettings = () => z.object({
  image: z.string(),
  command: stringList,
  agentDir: z.union([z.string(), z.const(false)]),
  network: z.string(),
  memory: z.string(),
  shmSize: z.string(),
  cpus: z.number(),
  pull: z.string(),
  mounts: stringList,
  env: z.dict(z.string()),
  envFile: stringList,
  passEnv: stringList,
  extraArgs: stringList,
})
// `.default(undefined)`: an omitted section stays omitted instead of being materialized as an empty one.
const optional = (schema: z<any, any, any>): z<any, any, any> => schema.default(undefined as never) as z<any, any, any>

export const Config = z.object({
  providerName: z.string(),
  piPath: z.string(),
  model: z.string(),
  thinkingLevel: z.string(),
  cwd: z.string(),
  args: stringList,
  timeoutMs: z.number(),
  commandTimeoutMs: z.number(),
  mirrorSession: z.boolean(),
  container: optional(containerSettings().set('runtime', z.string())),
  profiles: optional(z.dict(z.object({
    model: z.string(),
    thinkingLevel: z.string(),
    container: optional(containerSettings()),
  }))),
}) as unknown as z<Config>

/** Pi's thinking levels, least to most. */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type PiThinkingLevel = typeof THINKING_LEVELS[number]

const isThinkingLevel = (value: string): value is PiThinkingLevel => (THINKING_LEVELS as readonly string[]).includes(value)

/** The pi thinking level a DSH reasoning effort id names, where it names one: DSH's `none` is pi's `off`. */
export function thinkingLevelOf(effort: string | undefined): PiThinkingLevel | undefined {
  if (effort === 'none') return 'off'
  return isThinkingLevel(effort ?? '') ? effort as PiThinkingLevel : undefined
}

function assertThinkingLevel(value: string, where: string): void {
  if (!isThinkingLevel(value)) {
    throw new Error(`subagent-pi: ${where} is "${value}", which is not a pi thinking level (one of ${THINKING_LEVELS.join(', ')})`)
  }
}

/** A `provider/model` route: both halves non-empty. */
const isModelRoute = (value: string): boolean => {
  const slash = value.indexOf('/')
  return slash > 0 && slash < value.length - 1
}

/** Fail the plugin's load on a profile no run could use as meant. */
function validateProfile(id: string, profile: Profile, containerConfigured: boolean): void {
  if (id.trim() === '') throw new Error('subagent-pi: profiles has an empty id')
  if (profile.model !== undefined && !isModelRoute(profile.model)) {
    throw new Error(`subagent-pi: profiles.${id}.model is "${profile.model}", which is not a provider/model route`)
  }
  if (profile.thinkingLevel !== undefined) assertThinkingLevel(profile.thinkingLevel, `profiles.${id}.thinkingLevel`)
  if (profile.container !== undefined && profile.container !== null) {
    if (!containerConfigured) {
      throw new Error(`subagent-pi: profiles.${id}.container is set, but container is not configured`)
    }
    validateContainerSettings(profile.container, `profiles.${id}.container`, false)
  }
}

/** Flatten the request prompt blocks into the single text task for `pi`. */
function promptText(prompt: readonly ContentBlock[]): string {
  return prompt
    .map(block => (block.type === 'text' ? block.text : ''))
    .filter(text => text.length > 0)
    .join('\n')
    .trim()
}

/** Resolve the child cwd: configured override, else the parent session's cwd. */
function resolveCwd(configured: string | undefined, request: ResolvedSubagentStartRequest): string {
  if (configured !== undefined && configured !== '') return configured
  const parentCwd = request.parent.session.header.cwd
  if (parentCwd === undefined) {
    throw new Error('subagent-pi: parent session has no cwd and no cwd override is configured')
  }
  return parentCwd
}

/**
 * Resolve the child model route. An explicit per-run selection wins, then the
 * provider-level config route (the documented "requested model wins" order).
 */
function modelRoute(
  options: { provider?: string; model?: string } | undefined,
  configured: string | undefined,
): { provider: string; model: string } | undefined {
  if (options?.provider !== undefined && options.provider !== ''
    && options.model !== undefined && options.model !== '') {
    return { provider: options.provider, model: options.model }
  }
  if (configured !== undefined && configured !== '') {
    const slash = configured.indexOf('/')
    if (slash > 0 && slash < configured.length - 1) {
      return { provider: configured.slice(0, slash), model: configured.slice(slash + 1) }
    }
  }
  return undefined
}

/** Flatten one assistant message's content blocks into plain text. */
function assistantText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (part === null || typeof part !== 'object') return ''
      const record = part as { type?: unknown; text?: unknown }
      return record.type === 'text' && typeof record.text === 'string' ? record.text : ''
    })
    .join('')
    .trim()
}

function toOutput(text: string): ContentBlock[] {
  return text.length > 0 ? [{ type: 'text', text }] : []
}

/** Read Pi's error text off a failed assistant message (`stopReason: 'error'`). */
function readPiError(errorMessage: unknown): string {
  return typeof errorMessage === 'string' && errorMessage !== '' ? errorMessage : 'pi reported stopReason "error"'
}

/**
 * How long an `agent_end` may go without `agent_settled` — or without another
 * run starting — before it is taken as the end of the prompt.
 */
const AGENT_END_GRACE_MS = 2000

class PiSubagentProvider implements SubagentProvider {
  // agentOptions: route the child via `set_model` on the RPC child.
  // agentPreset: a profile the delegating call names is honoured.
  readonly capabilities: SubagentCapabilities
  // The child is a fresh pi process: no parent conversation crosses the boundary.
  readonly inheritsParentContext = false

  constructor(
    readonly name: string,
    private readonly ctx: Context,
    private readonly config: Required<Pick<Config, 'piPath' | 'timeoutMs' | 'commandTimeoutMs'>> & Config,
  ) {
    this.capabilities = {
      outputSchema: true,
      depthLimit: false,
      agentOptions: true,
      // Only where profiles are configured: the seam admits an `agentPreset`
      // request for a provider that declares the capability, and nothing else.
      agentPreset: Object.keys(config.profiles ?? {}).length > 0,
    }
  }

  /** The profile the call named. The seam already checked that this provider takes one; which ids exist is this provider's to say. */
  private profileFor(id: string | undefined): Profile | undefined {
    if (id === undefined) return undefined
    const profiles = this.config.profiles
    const profile = profiles !== undefined && Object.hasOwn(profiles, id) ? profiles[id] : undefined
    if (profile === undefined) throw new Error(`subagent-pi: unknown profile "${id}"`)
    return profile
  }

  /**
   * The thinking level for a run: the reasoning effort the delegating call
   * names, else the profile's level, else the provider's.
   */
  private thinkingLevelFor(effort: string | undefined, profile: Profile | undefined): PiThinkingLevel | undefined {
    if (effort !== undefined && effort !== '') {
      const level = thinkingLevelOf(effort)
      if (level === undefined) {
        this.ctx.logger.warn(`subagent-pi "${this.name}": reasoning effort "${effort}" names no pi thinking level; the configured one applies`)
      } else {
        return level
      }
    }
    // Both are validated at load: each is a pi level or absent.
    return (profile?.thinkingLevel ?? this.config.thinkingLevel) as PiThinkingLevel | undefined
  }

  /**
   * Report a thinking level pi did not apply. `set_thinking_level` is answered
   * with success whatever becomes of the level: a model defined without
   * `reasoning` has `off` only, and every level asked for ends there, without
   * a word. What pi settled on is read back once; `off` itself is never
   * clamped, so it is not. A probe that goes wrong is not a run's to fail.
   */
  private async reportClampedLevel(client: PiRpcClient, asked: PiThinkingLevel, route: { provider: string; model: string } | undefined): Promise<void> {
    const state = await client.send<{ thinkingLevel?: unknown }>({ type: 'get_state' }).catch(() => undefined)
    const set = state?.success === true ? state.data?.thinkingLevel : undefined
    if (typeof set !== 'string' || set === asked) return
    const model = route === undefined ? 'the model pi selected' : `${route.provider}/${route.model}`
    this.ctx.logger.warn(`subagent-pi "${this.name}": thinking level "${asked}" was asked for, but pi set "${set}" for ${model}: the model has no level "${asked}" of its own — pi gives a model defined with reasoning off "off" only`)
  }

  async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    const task = promptText(request.prompt)
    if (task.length === 0) {
      // The seam validates a non-empty prompt before start, but a prompt of
      // only non-text blocks would still flatten to nothing — fail loud.
      throw new Error('subagent-pi: request prompt contains no text')
    }

    const cwd = resolveCwd(this.config.cwd, request)
    // The profile the call named, if any: it decides the run's model settings
    // and, in container mode, the container it runs in.
    const profile = this.profileFor(request.agentPreset)
    // Mirror the run into a real DSH session so it can be opened like an
    // in-process child's transcript. The run id is the mirror's session id, so
    // the catalog entry deep-links to the transcript. Failure degrades to a
    // plain external run instead of failing the delegation.
    const mirror = this.config.mirrorSession === false
      ? undefined
      : PiTranscriptMirror.create(this.ctx, {
        cwd,
        parentSession: request.parent.session.id,
        delegationDepth: (request.parent.session.header.delegationDepth ?? 0) + 1,
        label: request.label ?? task.slice(0, 80),
      })
    const id = mirror?.id ?? SessionId(`pi-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`)
    mirror?.start(task)
    // The subagent panel reads the parent's catalog, not the child's
    // descriptor: a mirrored run enters it as an external row whose child
    // is the mirrored Session, so the panel can open and follow it (the UI
    // reads external + a live Session row as a mirrored run). Without this
    // row the run is invisible in the panel no matter how well it mirrors.
    // The subagent package keeps its catalog helper internal, so the row is
    // appended here with the same shape its manager appends for an external
    // provider; the Session validates it against the catalog event schema.
    if (mirror !== undefined) {
      request.parent.session.append('subagent/catalog', {
        version: 3,
        childId: mirror.id,
        childCreatedAt: Date.now(),
        mode: 'external',
        label: request.label ?? task.slice(0, 80),
        name: String(mirror.id),
      })
    }

    // Provider-owned cancellation: dispose() and the request's abort signal
    // both funnel into one controller, so the run settles as 'aborted' either way.
    const controller = new AbortController()
    const onParentAbort = (): void => { controller.abort() }
    if (request.signal.aborted) controller.abort()
    else request.signal.addEventListener('abort', onParentAbort, { once: true })

    // Last assistant text seen so far — returned even when the run is aborted
    // mid-flight, so callers keep whatever the child had already produced.
    let partial = ''

    // A structured-output request turns the final reply into one JSON value:
    // the instruction rides along with the task and the reply is validated
    // locally against the seam's enforced schema subset.
    const schema = request.outputSchema
    const prompt = schema === undefined ? task : `${task}\n\n${structuredInstruction(schema)}`

    const result = (async (): Promise<SubagentResult> => {
      let outcome: 'completed' | 'aborted' | 'error' = 'error'
      let diagnostic: string | undefined
      try {
        const output = await this.runRpc(prompt, cwd, id, controller.signal, request.agentOptions, profile, (text) => { partial = text }, mirror)
        if (controller.signal.aborted) {
          outcome = 'aborted'
          return { output: toOutput(output), stopReason: 'aborted' }
        }
        if (schema !== undefined) {
          const parsed = parseStructured(output, schema)
          if (!parsed.ok) {
            outcome = 'error'
            diagnostic = `structured output rejected: ${parsed.violations.slice(0, 8).join('; ')}`
            this.ctx.logger.warn(`subagent-pi "${this.name}": ${diagnostic}`)
            return { output: toOutput(output), stopReason: 'error', diagnostic }
          }
          outcome = 'completed'
          return { output: toOutput(output), stopReason: 'completed', structured: parsed.value }
        }
        outcome = 'completed'
        return { output: toOutput(output), stopReason: 'completed' }
      } catch (error: unknown) {
        if (controller.signal.aborted) {
          outcome = 'aborted'
          return { output: toOutput(partial), stopReason: 'aborted' }
        }
        const message = error instanceof Error ? error.message : String(error)
        diagnostic = message.slice(0, 4096)
        this.ctx.logger.warn(`subagent-pi "${this.name}": child run failed: ${message}`)
        return { output: toOutput(partial), stopReason: 'error', diagnostic }
      } finally {
        request.signal.removeEventListener('abort', onParentAbort)
        await mirror?.close(outcome, diagnostic)
      }
    })()

    return {
      id,
      result,
      dispose: async () => {
        controller.abort()
        await result
      },
    }
  }

  /**
   * Drive one RPC child: optional model routing, the prompt, and a bounded
   * wait for the run to settle. A run cancelled before its prompt goes out
   * never starts one: `abort` ahead of `prompt` finds no run to stop, and the
   * prompt would run to completion. Once the prompt is out, cancellation goes
   * through Pi's `abort` command first; teardown always escalates SIGTERM →
   * SIGKILL.
   */
  private async runRpc(
    task: string,
    cwd: string,
    id: string,
    signal: AbortSignal,
    agentOptions: { provider?: string; model?: string; reasoningEffort?: string } | undefined,
    profile: Profile | undefined,
    onText: (text: string) => void,
    mirror: PiTranscriptMirror | undefined,
  ): Promise<string> {
    if (signal.aborted) return ''

    // In container mode the runtime is what gets spawned, pi running in what it starts.
    const extraArgs = this.config.args === undefined ? {} : { args: this.config.args }
    const launch = this.config.container === undefined
      ? undefined
      : await containerLaunch(this.config.container, profile?.container, cwd, { id, provider: this.name, ...extraArgs })
    // The launch may have taken a moment (a probe of the image); the run may have been given up meanwhile.
    if (signal.aborted) return ''
    const report = (line: string): void => { this.ctx.logger.info(`subagent-pi "${this.name}": ${line}`) }
    if (launch !== undefined) report(`[pi:container] ${launch.summary}`)
    // The child's stderr and exit line are the only evidence of a startup
    // failure (a bad piPath, a wrapper or container that cannot start); keep them.
    const client = launch === undefined
      ? new PiRpcClient({
        piPath: this.config.piPath,
        cwd,
        ...this.config.args === undefined ? {} : { extraArgs: this.config.args },
        responseTimeoutMs: this.config.commandTimeoutMs,
        report,
      })
      : new PiRpcClient({
        launch: {
          command: launch.runtime,
          args: launch.args,
          env: launch.env,
          // The runtime's own process dies with the SIGKILL; the container it started does not.
          afterKill: async () => {
            const left = await removeContainer(launch.runtime, launch.name)
            if (left !== undefined) this.ctx.logger.warn(`subagent-pi "${this.name}": container ${launch.name} may still be running: ${left}`)
          },
        },
        cwd,
        responseTimeoutMs: this.config.commandTimeoutMs,
        report,
      })
    let latest = ''
    // Pi ends a failed attempt like a finished one (`turn_end`, `agent_end`);
    // the outcome only shows on the last assistant message. The last one
    // decides, so an attempt Pi retried does not fail the run.
    let failure: string | undefined
    // `prompt()` only reports acceptance; the run settles on `agent_settled`,
    // with `agent_end` as a timed fallback (see below).
    let settleRun: () => void = () => undefined
    const settled = new Promise<void>((resolve) => { settleRun = resolve })
    // Which ended the wait: the run settling, or the child going away first.
    let settledBy: 'run' | 'exit' | undefined
    const settle = (by: 'run' | 'exit'): void => {
      settledBy ??= by
      settleRun()
    }
    // `agent_end` only ends one agent run: Pi may follow it with a retry, an
    // auto-compaction, or a continuation, and only `agent_settled` says the
    // prompt is over. Settle there; an `agent_end` settles by itself only after
    // a short grace, so Pi builds without `agent_settled` (< 0.87) still finish
    // a few seconds late instead of being cut short.
    let grace: NodeJS.Timeout | undefined
    const off = client.onEvent((event) => {
      mirror?.onPiEvent(event)
      if (event.type === 'agent_settled') {
        settle('run')
        return
      }
      if (event.type === 'agent_end') {
        grace = setTimeout(() => { grace = undefined; settle('run') }, AGENT_END_GRACE_MS)
        return
      }
      if (event.type === 'agent_start' || event.type === 'auto_retry_start') {
        // Another run follows the last `agent_end`.
        if (grace !== undefined) {
          clearTimeout(grace)
          grace = undefined
        }
        return
      }
      if (event.type !== 'message_end') return
      const message = event.message as
        | { role?: string; content?: unknown; stopReason?: unknown; errorMessage?: unknown }
        | undefined
      if (message?.role !== 'assistant') return
      failure = message.stopReason === 'error' ? readPiError(message.errorMessage) : undefined
      const text = assistantText(message.content)
      if (text !== '') {
        latest = text
        onText(text)
      }
    })
    const offExit = client.onExit(() => { settle('exit') })

    let timedOut = false
    let hardStop: NodeJS.Timeout | undefined
    const timer = setTimeout(() => {
      timedOut = true
      // Ask the agent to stop cleanly; kill only if it does not settle.
      void client.abort()
      hardStop = setTimeout(() => { if (client.running) void client.shutdown(1000) }, 5000)
    }, this.config.timeoutMs)

    const onAbort = (): void => { void client.abort() }
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      // A model the profile names stands in for the provider's own route.
      const route = modelRoute(agentOptions, profile?.model ?? this.config.model)
      if (route !== undefined) {
        const response = await client.send({ type: 'set_model', provider: route.provider, modelId: route.model })
        if (!response.success) {
          this.ctx.logger.warn(`subagent-pi "${this.name}": set_model ${route.provider}/${route.model} failed: ${response.error ?? 'unknown error'}`)
        }
      }
      const thinkingLevel = this.thinkingLevelFor(agentOptions?.reasoningEffort, profile)
      if (thinkingLevel !== undefined) {
        // After the model: pi clamps the level to what the selected model supports.
        const response = await client.send({ type: 'set_thinking_level', level: thinkingLevel })
        if (!response.success) {
          this.ctx.logger.warn(`subagent-pi "${this.name}": set_thinking_level ${thinkingLevel} failed: ${response.error ?? 'unknown error'}`)
        } else if (thinkingLevel !== 'off') {
          await this.reportClampedLevel(client, thinkingLevel, route)
        }
      }
      // An abort that landed during set_model found no run to stop yet.
      if (signal.aborted) return ''

      try {
        const disposition = await client.prompt(task)
        if (disposition !== 'started') {
          // An extension command or input handler took the task — one that
          // starts with one of pi's slash commands, say. No run follows, so
          // nothing would ever settle it.
          throw new Error(`subagent-pi: pi did not start a run for the task (disposition "${disposition}")`)
        }
        await settled
      } catch (error: unknown) {
        if (timedOut) throw new Error(`subagent-pi: timed out after ${this.config.timeoutMs}ms`)
        if (launch !== undefined && error instanceof Error && error.message.startsWith('pi process exited')) {
          // The runtime speaks for a container that never came up; its stderr is in the host log.
          throw new Error(`subagent-pi: container exited before pi answered ${error.message.slice('pi process exited '.length)}; its stderr is in the host log`)
        }
        throw error
      }
      if (timedOut) {
        throw new Error(`subagent-pi: timed out after ${this.config.timeoutMs}ms${failure === undefined ? '' : ` (pi last reported: ${failure})`}`)
      }
      if (signal.aborted) return latest
      if (settledBy === 'exit') throw new Error('subagent-pi: pi process exited before the run settled')
      if (failure !== undefined) throw new Error(`subagent-pi: pi run failed: ${failure}`)
      if (latest === '') throw new Error('subagent-pi: run finished without an assistant message')
      return latest
    } finally {
      clearTimeout(timer)
      if (hardStop !== undefined) clearTimeout(hardStop)
      if (grace !== undefined) clearTimeout(grace)
      signal.removeEventListener('abort', onAbort)
      off()
      offExit()
      await client.shutdown()
    }
  }
}

export function apply(ctx: Context, config: Config): void {
  const providerName = config.providerName === undefined || config.providerName === '' ? 'pi' : config.providerName
  const timeoutMs = config.timeoutMs === undefined ? 600000 : config.timeoutMs
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('subagent-pi: timeoutMs must be a positive finite number')
  }
  const commandTimeoutMs = config.commandTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS
  if (!Number.isFinite(commandTimeoutMs) || commandTimeoutMs <= 0) {
    throw new Error('subagent-pi: commandTimeoutMs must be a positive finite number')
  }
  // An empty YAML section arrives as null: the same as none.
  const container = config.container ?? undefined
  const profiles = config.profiles ?? undefined
  if (config.thinkingLevel !== undefined) assertThinkingLevel(config.thinkingLevel, 'thinkingLevel')
  if (container !== undefined) {
    validateContainerSettings(container, 'container', true)
    // At load, not at the first run: a host with no runtime is a deployment mistake.
    resolveRuntime(container.runtime)
  }
  for (const [id, profile] of Object.entries(profiles ?? {})) validateProfile(id, profile, container !== undefined)
  const provider = new PiSubagentProvider(providerName, ctx, {
    ...config,
    container,
    profiles,
    piPath: config.piPath === undefined || config.piPath === '' ? 'pi' : config.piPath,
    timeoutMs,
    commandTimeoutMs,
  })
  ctx.subagents.registerProvider(provider)
}
