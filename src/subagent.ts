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
 * - escalate shutdown SIGTERM → SIGKILL, so a wedged child cannot leak.
 *
 * The child is a bare `pi` process: it loads its own system prompt, its four
 * tools, and the workspace's context files (`AGENTS.md`/`CLAUDE.md`). Nothing
 * from the parent conversation, persona, or tool surface crosses the process
 * boundary — `inheritsParentContext: false`, zero prompt collision.
 *
 * Mount alongside the delegation tool and select it by config:
 *
 * ```yaml
 * - id: subagent-pi
 *   name: 'dsh-pi-agent/subagent'
 *   config:
 *     providerName: pi
 *
 * - id: tool-subagent
 *   name: '@deepseek-ai/dsh-tool-subagent'
 *   config:
 *     provider: pi          # pi as the delegation engine
 *     toolName: subagent
 *     maxDepth: 'provider-managed'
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
import { PiRpcClient } from './rpc-client.ts'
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

class PiSubagentProvider implements SubagentProvider {
  // agentOptions: route the child via `set_model` on the RPC child.
  readonly capabilities: SubagentCapabilities = { outputSchema: true, depthLimit: false, agentOptions: true, agentPreset: false }
  // The child is a fresh pi process: no parent conversation crosses the boundary.
  readonly inheritsParentContext = false

  constructor(
    readonly name: string,
    private readonly ctx: Context,
    private readonly config: Required<Pick<Config, 'piPath' | 'timeoutMs'>> & Config,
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
   * wait for the run to settle. Cancellation goes through Pi's `abort` command
   * first; teardown always escalates SIGTERM → SIGKILL.
   */
  private async runRpc(
    task: string,
    cwd: string,
    signal: AbortSignal,
    agentOptions: { provider?: string; model?: string } | undefined,
    onText: (text: string) => void,
    mirror: PiTranscriptMirror | undefined,
  ): Promise<string> {
    const client = new PiRpcClient({
      piPath: this.config.piPath,
      cwd,
      ...this.config.args === undefined ? {} : { extraArgs: this.config.args },
    })
    let latest = ''
    // The `prompt` command response only confirms acceptance; the run settles
    // on the agent_end/agent_settled events (abort also ends with agent_end).
    let settleRun: () => void = () => undefined
    const settled = new Promise<void>((resolve) => { settleRun = resolve })
    let exitedEarly = false
    const off = client.onEvent((event) => {
      mirror?.onPiEvent(event)
      if (event.type === 'agent_settled' || event.type === 'agent_end') {
        settleRun()
        return
      }
      if (event.type !== 'message_end') return
      const message = event.message as { role?: string; content?: unknown } | undefined
      if (message?.role !== 'assistant') return
      const text = assistantText(message.content)
      if (text !== '') {
        latest = text
        onText(text)
      }
    })
    const offExit = client.onExit(() => {
      exitedEarly = true
      settleRun()
    })

    let timedOut = false
    let hardStop: NodeJS.Timeout | undefined
    const timer = setTimeout(() => {
      timedOut = true
      // Ask the agent to stop cleanly; kill only if it does not settle.
      void client.abort()
      hardStop = setTimeout(() => { if (client.running) void client.shutdown(1000) }, 5000)
    }, this.config.timeoutMs)

    const onAbort = (): void => { void client.abort() }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })

    try {
      const route = modelRoute(agentOptions, this.config.model)
      if (route !== undefined) {
        const response = await client.send({ type: 'set_model', provider: route.provider, modelId: route.model })
        if (!response.success) {
          this.ctx.logger.warn(`subagent-pi "${this.name}": set_model ${route.provider}/${route.model} failed: ${response.error ?? 'unknown error'}`)
        }
      }

      try {
        const response = await client.send({ type: 'prompt', message: task })
        if (!response.success) throw new Error(`pi prompt failed: ${response.error ?? 'unknown error'}`)
        await settled
      } catch (error: unknown) {
        if (timedOut) throw new Error(`subagent-pi: timed out after ${this.config.timeoutMs}ms`)
        throw error
      }
      if (timedOut) throw new Error(`subagent-pi: timed out after ${this.config.timeoutMs}ms`)
      if (signal.aborted) return latest
      if (exitedEarly) throw new Error('subagent-pi: pi process exited before the run settled')
      if (latest === '') throw new Error('subagent-pi: run finished without an assistant message')
      return latest
    } finally {
      clearTimeout(timer)
      if (hardStop !== undefined) clearTimeout(hardStop)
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
  const provider = new PiSubagentProvider(providerName, ctx, {
    ...config,
    piPath: config.piPath === undefined || config.piPath === '' ? 'pi' : config.piPath,
    timeoutMs,
  })
  ctx.subagents.registerProvider(provider)
}
