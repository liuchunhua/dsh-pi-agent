/**
 * dsh-pi-subagent — mirror one Pi run into a real DSH Session.
 *
 * A Pi child runs out of process, so DSH's subagent seam only keeps a task
 * catalog entry for it (`local: false`) and the web UI cannot open its
 * transcript. To make a Pi run inspectable like an in-process child, the
 * provider mirrors the Pi RPC event stream into a store-owned Session as it
 * happens: `turn/start`, `step/start`, `user/message`, `assistant/message`,
 * `tool/call`, `tool/result`, `step/end`, `turn/end`.
 *
 * The mirror is a real child Session (`origin: 'subagent'`, `parentSession`
 * set, and a `subagent/descriptor` event) so the parent's subagent catalog can
 * open its durable transcript the way it opens an in-process child's. Its id
 * is the run's id, so the catalog entry and the transcript share one identity.
 *
 * Every failure here is contained: a broken mirror must never break the run.
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  AssistantStreamAccumulator,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
  type AssistantStreamRecord,
  type ContentBlock,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { SessionId, type Session, type SessionSeq, type TurnEndReason } from '@deepseek-ai/dsh-session'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import { SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'

/** Open options for a mirrored run. */
export interface MirrorOptions {
  /** Working directory recorded on the session header. */
  cwd: string
  /** Parent session that delegated the run. */
  parentSession: SessionId
  /** Depth of this child below the root session. */
  delegationDepth: number
  /** Short creation label stored in the descriptor (catalogs show it). */
  label: string
  /**
   * Provider name stored in the descriptor: the name the provider was
   * configured under, not a hardcoded 'pi'. The subagent passes its own name.
   */
  providerName?: string
}

/** The Pi RPC event fields the mirror understands. */
interface PiEventLike {
  type: string
  message?: unknown
  assistantMessageEvent?: unknown
  toolCallId?: unknown
  toolName?: unknown
  args?: unknown
  result?: unknown
  isError?: boolean
}

type CloseReason = 'completed' | 'aborted' | 'error'

/** Read Pi's per-call token counters as DSH's disjoint TokenUsage. */
function readUsage(message: { usage?: unknown }): TokenUsage | undefined {
  const usage = message.usage
  if (!usage || typeof usage !== 'object') return undefined
  const record = usage as Record<string, unknown>
  const number = (key: string): number | undefined => {
    const value = record[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  }
  const input = number('input')
  const output = number('output')
  if (input === undefined || output === undefined) return undefined
  const optional = (key: string): number | undefined => number(key)
  return {
    inputTokens: input,
    outputTokens: output,
    ...optional('totalTokens') === undefined ? {} : { totalTokens: optional('totalTokens') },
    ...optional('cacheRead') === undefined ? {} : { cacheReadTokens: optional('cacheRead') },
    ...optional('cacheWrite') === undefined ? {} : { cacheWriteTokens: optional('cacheWrite') },
    ...optional('reasoning') === undefined ? {} : { reasoningTokens: optional('reasoning') },
  }
}

/** Map a Pi assistant content block to a DSH content block. */
function convertBlock(block: unknown): ContentBlock | undefined {
  if (!block || typeof block !== 'object') return undefined
  const record = block as { type?: string }
  switch (record.type) {
    case 'text': {
      const text = (block as { text?: unknown }).text
      return { type: 'text', text: typeof text === 'string' ? text : '' }
    }
    case 'thinking': {
      const thinking = (block as { thinking?: unknown }).thinking
      return { type: 'reasoning', text: typeof thinking === 'string' ? thinking : '' }
    }
    case 'toolCall': {
      const tool = block as { id?: unknown; name?: unknown; arguments?: unknown }
      const args = tool.arguments
      return {
        type: 'tool-call',
        id: ToolCallId(String(tool.id ?? '')),
        name: String(tool.name ?? ''),
        arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
      }
    }
    default:
      return undefined
  }
}

/** One live mirrored transcript. */
export class PiTranscriptMirror {
  private readonly turn = 1
  private step = 0
  private stepOpen = false
  private closed = false
  private failed = false
  private firstAssistant = true
  private streamAccumulator = new AssistantStreamAccumulator()
  private readonly toolCallSeqs = new Map<string, SessionSeq>()
  private session: Session | undefined
  private data: SessionData | undefined
  private detach: (() => void) | undefined
  private taskText = ''
  private openPromise: Promise<void> | undefined
  private readonly buffered: PiEventLike[] = []

  private constructor(
    private readonly ctx: Context,
    readonly id: SessionId,
    private readonly options: MirrorOptions,
  ) {}

  /**
   * Reserve the mirror identity. The session itself is created lazily on the
   * first Pi event (or on close): the subagent manager rejects a run whose id
   * is already a live session, and it checks right after `start()` returns.
   * `run.id` equals the mirror session id, so the catalog entry deep-links to
   * the transcript.
   */
  static create(ctx: Context, options: MirrorOptions): PiTranscriptMirror {
    const id = SessionId(`pi-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`)
    return new PiTranscriptMirror(ctx, id, options)
  }

  /** Record the delegated task; the turn begins when the session opens. */
  start(task: string): void {
    this.taskText = task
  }

  /** Mirror one Pi RPC event; never throws. */
  onPiEvent(event: unknown): void {
    if (this.closed || this.failed || event === null || typeof event !== 'object') return
    if (this.session === undefined) {
      this.buffered.push(event as PiEventLike)
      void this.ensureOpen()
      return
    }
    try {
      this.handleEvent(event as PiEventLike)
    } catch (error: unknown) {
      this.warn(`append ${(event as PiEventLike).type}`, error)
    }
  }

  /** Close the turn, flush, and release the session. Idempotent. */
  async close(reason: CloseReason, diagnostic?: string): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.ensureOpen()
    const session = this.session
    const data = this.data
    const detach = this.detach
    if (session === undefined || data === undefined || detach === undefined) return
    try {
      this.closeStep()
      const turnReason: TurnEndReason = reason === 'completed'
        ? { kind: 'completed' }
        : reason === 'aborted'
          ? { kind: 'aborted', reason: { kind: 'user' } }
          : { kind: 'error', error: { message: diagnostic ?? 'pi run failed', code: 'UNKNOWN' } }
      session.append('turn/end', { turn: this.turn, reason: turnReason })
    } catch (error: unknown) {
      this.warn('append turn/end', error)
    }
    this.publishRunning(false)
    try {
      await this.ctx.sessions.flush(session)
    } catch (error: unknown) {
      this.warn('flush', error)
    }
    try {
      detach()
    } catch (error: unknown) {
      this.warn('detach', error)
    }
    try {
      await data.close()
    } catch (error: unknown) {
      this.warn('close data', error)
    }
  }

  /** Create and announce the session once, then replay buffered events. */
  private ensureOpen(): Promise<void> {
    if (this.openPromise === undefined) this.openPromise = this.openInternal()
    return this.openPromise
  }

  private async openInternal(): Promise<void> {
    // The session, its store data, and the detach `enter` hands back are kept
    // local until the session is announced: any failure before that point —
    // a prepare, an enter, or the announce itself — undoes the enter (when one
    // happened) and closes the store data exactly once here.
    let data: SessionData | undefined
    let session: Session | undefined
    let detach: (() => void) | undefined
    try {
      data = await this.ctx.sessionData.create(this.id, {
        cwd: this.options.cwd,
        parentSession: this.options.parentSession,
        isSeeded: false,
        origin: 'subagent',
        delegationDepth: this.options.delegationDepth,
      })
      session = this.ctx.sessions.prepare(data, { mode: 'create' })
      detach = this.ctx.sessions.enter(session)
      this.ctx.sessions.announce(session)
      // Only once the session is announced does the mirror own it: a failure
      // from here on still finds session, data, and detach for close() to release.
      this.session = session
      this.data = data
      this.detach = detach
      this.publishRunning(true)
      session.append('subagent/descriptor', {
        version: SUBAGENT_DESCRIPTOR_VERSION,
        mode: 'one-shot',
        provider: this.options.providerName ?? 'pi',
        label: this.options.label,
      })
      session.append('turn/start', { turn: this.turn })
      this.openStep()
      session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: this.taskText }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      const buffered = this.buffered.splice(0)
      for (const event of buffered) this.handleEvent(event)
    } catch (error) {
      // The create succeeded but the session never made it to announced (or
      // was never even entered): nothing owns it yet, so undo the enter when
      // one happened and close the store data once, here.
      if (this.session === undefined) {
        if (detach !== undefined) {
          try {
            detach()
          } catch (rollbackError) {
            this.warn('detach', rollbackError)
          }
        }
        if (data !== undefined) {
          try {
            await data.close()
          } catch (rollbackError) {
            this.warn('close data', rollbackError)
          }
        }
      }
      this.failMirror(error)
    }
  }

  /** Give up on the mirror without breaking the run: nothing further is appended. */
  private failMirror(error: unknown): void {
    this.failed = true
    this.buffered.length = 0
    this.ctx.logger.warn(
      `subagent-pi: transcript mirror unavailable, continuing without it: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  /**
   * Tell the Session API whether the mirrored run is in flight. A mirror has
   * no Agent, and only an Agent's status otherwise makes a Session run, so
   * without this the subagent panel shows the run as inactive throughout.
   * The service is optional: without it the transcript still mirrors.
   */
  private publishRunning(running: boolean): void {
    const controller = (this.ctx as unknown as {
      get?: (name: string) => { setExternalRunning(sessionId: SessionId, running: boolean): void } | undefined
    }).get?.('sessionController')
    try {
      controller?.setExternalRunning(this.id, running)
    } catch (error: unknown) {
      this.warn(`publish running=${running}`, error)
    }
  }

  // ---- event mapping ----

  private handleEvent(event: PiEventLike): void {
    if (this.session === undefined) return
    switch (event.type) {
      case 'message_start': {
        const message = event.message as { role?: string } | undefined
        if (message?.role !== 'assistant') return
        if (this.firstAssistant) {
          this.firstAssistant = false
          return
        }
        // Pi looped through tools: previous step ends, a new one begins.
        this.closeStep()
        this.openStep()
        return
      }
      case 'message_update': {
        const update = event.assistantMessageEvent as
          | { type?: string; contentIndex?: number; delta?: string; text?: string; toolCall?: { id?: string; name?: string } }
          | undefined
        if (update === undefined) return
        this.openStep()
        const chunk = this.streamChunk(update, update.contentIndex ?? 0)
        if (chunk !== undefined) this.streamAccumulator.push({ time: Date.now(), chunk })
        return
      }
      case 'message_end': {
        const message = event.message as
          | { role?: string; content?: unknown; provider?: string; model?: string; usage?: unknown }
          | undefined
        if (message?.role !== 'assistant') return
        const content = Array.isArray(message.content) ? message.content : []
        const blocks = content.map(convertBlock).filter((block): block is ContentBlock => block !== undefined)
        if (blocks.length === 0) return
        this.openStep()
        const provider = typeof message.provider === 'string' ? message.provider : ''
        const model = typeof message.model === 'string' ? message.model : ''
        const usage = readUsage(message)
        this.session.append(
          'assistant/message',
          {
            turn: this.turn,
            step: this.step,
            message: createAssistantMessage({ content: blocks, source: { provider, model } }),
            stream: this.streamAccumulator.snapshot() as AssistantStreamRecord[],
            ...usage === undefined ? {} : { usage },
          },
          { surfaceOp: 'append' },
        )
        return
      }
      case 'tool_execution_start': {
        this.openStep()
        const callId = ToolCallId(String(event.toolCallId ?? ''))
        const args = event.args
        const argumentsText = typeof args === 'string' ? args : JSON.stringify(args ?? {})
        const callEvent = this.session.append('tool/call', {
          turn: this.turn,
          step: this.step,
          callId,
          name: String(event.toolName ?? ''),
          arguments: argumentsText,
        })
        this.toolCallSeqs.set(String(callId), callEvent.seq as SessionSeq)
        return
      }
      case 'tool_execution_end': {
        this.openStep()
        const callId = ToolCallId(String(event.toolCallId ?? ''))
        const resultText = typeof event.result === 'string' ? event.result : JSON.stringify(event.result ?? '')
        const callSeq = this.toolCallSeqs.get(String(callId))
        this.session.append(
          'tool/result',
          {
            turn: this.turn,
            step: this.step,
            message: createToolResultMessage({
              callId,
              content: [{ type: 'text', text: resultText }],
              isError: event.isError === true,
            }),
          },
          { surfaceOp: 'append', ...(callSeq === undefined ? {} : { sourceEventSeqs: [callSeq] }) },
        )
        return
      }
      default:
        return
    }
  }

  private streamChunk(
    update: { type?: string; delta?: string; text?: string; toolCall?: { id?: string; name?: string } },
    index: number,
  ): StreamChunk | undefined {
    switch (update.type) {
      case 'text_delta':
        return { type: 'text-delta', index, text: update.delta ?? update.text ?? '' }
      case 'thinking_delta':
        return { type: 'reasoning-delta', index, text: update.delta ?? update.text ?? '' }
      case 'toolcall_delta': {
        const tool = update.toolCall
        return {
          type: 'tool-call-delta',
          index,
          id: ToolCallId(String(tool?.id ?? '')),
          ...(tool?.name === undefined ? {} : { name: tool.name }),
          argumentsDelta: update.delta ?? '',
        }
      }
      default:
        return undefined
    }
  }

  private openStep(): void {
    if (this.stepOpen || this.session === undefined) return
    this.step += 1
    this.stepOpen = true
    this.streamAccumulator = new AssistantStreamAccumulator()
    this.session.append('step/start', { turn: this.turn, step: this.step })
  }

  private closeStep(): void {
    if (!this.stepOpen || this.session === undefined) return
    this.stepOpen = false
    this.session.append('step/end', { turn: this.turn, step: this.step })
  }

  private warn(operation: string, error: unknown): void {
    this.ctx.logger.warn(
      `subagent-pi: transcript mirror ${operation} failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}
