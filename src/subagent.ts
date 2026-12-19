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

export const name = 'subagent-pi'

export const inject = ['subagents', 'sessions', 'sessionData']

/** Config: how to spawn and drive the child pi process. */
export interface Config {
  /** Provider name on `ctx.subagents` (default `pi`). Must be unique per mounted instance. */
  providerName?: string
  /** Pi executable (default `pi`, resolved from PATH; or an absolute path). */
  piPath?: string
  /** Pi model route (`provider/model`). Omit for pi's configured default. */
  model?: string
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
}

export const Config = z.object({
  providerName: z.string(),
  piPath: z.string(),
  model: z.string(),
  cwd: z.string(),
  args: z.array(z.string()),
  timeoutMs: z.number(),
  commandTimeoutMs: z.number(),
  mirrorSession: z.boolean(),
}) as unknown as z<Config>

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
  readonly capabilities: SubagentCapabilities = { outputSchema: true, depthLimit: false, agentOptions: true, agentPreset: false }
  // The child is a fresh pi process: no parent conversation crosses the boundary.
  readonly inheritsParentContext = false

  constructor(
    readonly name: string,
    private readonly ctx: Context,
    private readonly config: Required<Pick<Config, 'piPath' | 'timeoutMs' | 'commandTimeoutMs'>> & Config,
  ) {}

  async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    const task = promptText(request.prompt)
    if (task.length === 0) {
      // The seam validates a non-empty prompt before start, but a prompt of
      // only non-text blocks would still flatten to nothing — fail loud.
      throw new Error('subagent-pi: request prompt contains no text')
    }

    const cwd = resolveCwd(this.config.cwd, request)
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
        const output = await this.runRpc(prompt, cwd, controller.signal, request.agentOptions, (text) => { partial = text }, mirror)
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
    signal: AbortSignal,
    agentOptions: { provider?: string; model?: string } | undefined,
    onText: (text: string) => void,
    mirror: PiTranscriptMirror | undefined,
  ): Promise<string> {
    if (signal.aborted) return ''

    const client = new PiRpcClient({
      piPath: this.config.piPath,
      cwd,
      ...this.config.args === undefined ? {} : { extraArgs: this.config.args },
      responseTimeoutMs: this.config.commandTimeoutMs,
      // The child's stderr and exit line are the only evidence of a startup
      // failure (a bad piPath, a wrapper that cannot start); keep them.
      report: (line) => { this.ctx.logger.info(`subagent-pi "${this.name}": ${line}`) },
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
      const route = modelRoute(agentOptions, this.config.model)
      if (route !== undefined) {
        const response = await client.send({ type: 'set_model', provider: route.provider, modelId: route.model })
        if (!response.success) {
          this.ctx.logger.warn(`subagent-pi "${this.name}": set_model ${route.provider}/${route.model} failed: ${response.error ?? 'unknown error'}`)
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
  const provider = new PiSubagentProvider(providerName, ctx, {
    ...config,
    piPath: config.piPath === undefined || config.piPath === '' ? 'pi' : config.piPath,
    timeoutMs,
    commandTimeoutMs,
  })
  ctx.subagents.registerProvider(provider)
}
