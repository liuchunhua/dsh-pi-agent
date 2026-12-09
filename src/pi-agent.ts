/**
 * PiAgent — a DSH `Agent` implementation whose driver is the Pi coding agent
 * loop running headless in a child process (`pi --mode rpc`).
 *
 * DSH's frontend, session log, and hooks program against the `Agent`
 * interface (`@deepseek-ai/dsh-agent`); this class satisfies that contract and
 * translates Pi's RPC event stream into DSH's durable session events
 * (`turn/*`, `step/*`, `user/message`, `assistant/message`, `tool/call`,
 * `tool/result`). Streaming deltas are folded into the durable
 * `assistant/message` event's `stream` field (compact `AssistantStreamRecord[]`)
 * instead of the removed `assistant/chunk` event type.
 */

import type { Context } from '@deepseek-ai/cordis'
import { createScope, type Scope, type ScopeKey } from '@deepseek-ai/dsh-scope'
import {
  agentEvents,
  type Agent,
  type AgentOptions,
  type AgentStatus,
  type Inbox,
  type InboxTarget,
  type Model,
  type ModelSelection,
} from '@deepseek-ai/dsh-agent'
import {
  AssistantStreamAccumulator,
  createAssistantMessage,
  createToolResultMessage,
  ToolCallId,
  type AssistantMessage,
  type AssistantStreamRecord,
  type ContentBlock,
  type StreamChunk,
  type TimedStreamChunk,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import type {
  AgentCancelCause,
  Session,
  SessionId,
  SessionSeq,
  TurnEndReason,
} from '@deepseek-ai/dsh-session'
import { PiRpcClient, type PiEvent } from './rpc-client.ts'

export interface PiAgentOptions {
  /** Base context whose dependency API the agent's own scope inherits. */
  ctx: Context
  session: Session
  agentOptions: AgentOptions
  rpc: PiRpcClient
  /** Working directory reported on the session header. */
  cwd: string
}

/** PiAgent's own pending-work queue behind the `Inbox` interface. */
class PiInbox implements Inbox {
  private readonly turnQueue: UserMessage[] = []
  private readonly stepQueue: UserMessage[] = []

  constructor(
    private readonly emitInserted: (message: UserMessage) => void,
    private readonly emitDiscarded: (message: UserMessage) => void,
    private readonly emitClaimed: (message: UserMessage, turn: number) => void,
  ) {}

  get nextTurn(): readonly UserMessage[] {
    return this.turnQueue
  }

  get nextStep(): readonly UserMessage[] {
    return this.stepQueue
  }

  clear(): void {
    for (const message of this.stepQueue.splice(0)) this.emitDiscarded(message)
    for (const message of this.turnQueue.splice(0)) this.emitDiscarded(message)
  }

  append(target: InboxTarget, message: UserMessage): void {
    (target === 'next-turn' ? this.turnQueue : this.stepQueue).push(message)
    this.emitInserted(message)
  }

  prepend(target: InboxTarget, message: UserMessage): void {
    (target === 'next-turn' ? this.turnQueue : this.stepQueue).unshift(message)
    this.emitInserted(message)
  }

  replace(messageId: UserMessage['id'], newMessage: UserMessage): boolean {
    for (const list of [this.turnQueue, this.stepQueue]) {
      const index = list.findIndex((message) => message.id === messageId)
      if (index === -1) continue
      list[index] = newMessage
      return true
    }
    return false
  }

  remove(messageId: UserMessage['id']): boolean {
    for (const list of [this.turnQueue, this.stepQueue]) {
      const index = list.findIndex((message) => message.id === messageId)
      if (index === -1) continue
      const [message] = list.splice(index, 1)
      this.emitClaimed(message, 0)
      return true
    }
    return false
  }

  splice(target: InboxTarget, start: number, deleteCount: number, inserted: UserMessage[]): UserMessage[] {
    const list = target === 'next-turn' ? this.turnQueue : this.stepQueue
    const removed = list.splice(start, deleteCount, ...inserted)
    for (const message of removed) this.emitDiscarded(message)
    for (const message of inserted) this.emitInserted(message)
    return removed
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

/** Extract the text payload of a Pi user/assistant message for the prompt command. */
function extractPiMessageText(message: unknown): string {
  if (!message || typeof message !== 'object') return ''
  const record = message as { content?: unknown }
  if (typeof record.content === 'string') return record.content
  if (!Array.isArray(record.content)) return ''
  return record.content
    .map((block: unknown) => {
      if (!block || typeof block !== 'object') return ''
      const text = (block as { text?: unknown }).text
      return typeof text === 'string' ? text : ''
    })
    .join('\n')
}

/** Extract the text payload of a DSH UserMessage for the Pi prompt command. */
function extractDshText(message: UserMessage): string {
  return message.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n')
}

export class PiAgent implements Agent {
  readonly id: SessionId
  readonly options: AgentOptions
  readonly session: Session
  readonly inbox: Inbox
  readonly model: Model
  readonly ctx: Context

  private readonly rpc: PiRpcClient
  private readonly cwd: string
  private readonly scope: Scope
  private readonly dispatch: ReturnType<typeof agentEvents>
  private readonly disposeScope: () => Promise<void> | void
  private readonly unwatch: () => void

  private _status: AgentStatus = 'idle'
  private readonly pendingIdle: (() => void)[] = []
  private driver: Promise<void> | null = null
  private turn = 0
  private step = 0
  private stepOpen = false
  private firstAssistant = true
  private aborted = false
  private settleResolvers: (() => void)[] = []
  private streamAccumulator = new AssistantStreamAccumulator()
  private readonly toolCallSeqs = new Map<string, SessionSeq>()
  private currentProvider = ''
  private currentModel = ''
  private selectedSelection: Readonly<ModelSelection> | undefined

  constructor(options: PiAgentOptions) {
    this.rpc = options.rpc
    this.cwd = options.cwd
    this.id = options.session.id
    this.options = options.agentOptions
    this.session = options.session
    // DSH contract: each Agent owns a scope keyed by ITSELF (an object — the
    // scope key feeds WeakMaps downstream), and its ctx shadows `agent` with
    // an own property, so creation-window setup (`childCtx.agent`), prompt
    // assembly, and tools all resolve the live agent from its scoped context.
    this.scope = createScope(options.ctx, this)
    this.ctx = this.scope.ctx.extend({ agent: this })
    this.disposeScope = () => void this.scope.dispose()
    this.inbox = new PiInbox(
      (message) => this.dispatch.emit('agent/inbox/inserted', { message }),
      (message) => this.dispatch.emit('agent/inbox/discarded', { message }),
      (message, turn) => this.dispatch.emit('agent/inbox/claimed', { message, turn }),
    )
    this.model = {
      current: () => this.selectedSelection ?? (this.options.provider !== undefined && this.options.model !== undefined
        ? { provider: this.options.provider, model: this.options.model }
        : undefined),
      select: (selection) => {
        this.selectedSelection = selection
        if (selection.provider !== undefined) this.currentProvider = selection.provider
        if (selection.model !== undefined) this.currentModel = selection.model
      },
    }
    this.dispatch = agentEvents(options.ctx, this)
    this.unwatch = this.rpc.onEvent((event) => this.onPiEvent(event))
    this.emitStatus('idle')
  }

  get status(): AgentStatus {
    return this._status
  }

  private setStatus(status: AgentStatus): void {
    if (this._status === status) return
    this._status = status
    this.emitStatus(status)
  }

  private emitStatus(status: AgentStatus): void {
    this.dispatch.emit('agent/status', { status })
  }

  // ---- Agent interface: message intake ----

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    this.inbox.append(target, message)
    if (wakeup) void this.drive()
  }

  followup(message: UserMessage): void {
    this.inbox.append('next-turn', message)
    void this.drive()
  }

  steer(message: UserMessage): void {
    this.inbox.append('next-step', message)
    // Pi supports interrupting a live run with its `steer` command; when idle
    // the next prompt carries the message.
    if (this.rpc.running && this._status === 'running') {
      void this.rpc.send({ type: 'steer', message: extractDshText(message) }).catch(() => undefined)
    } else {
      void this.drive()
    }
  }

  inject(message: UserMessage): void {
    this.inbox.append('next-step', message)
  }

  cancel(cause: AgentCancelCause, options?: { keepInbox?: boolean }): void {
    if (!options?.keepInbox) this.inbox.clear()
    this.aborted = true
    void this.rpc.abort().catch(() => undefined)
  }

  whenIdle(): Promise<void> {
    if (this.driver === null) return Promise.resolve()
    return this.driver.then(() => undefined)
  }

  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    return task(controller.signal)
  }

  // ---- Driver ----

  private drive(): void {
    if (this.driver !== null) return
    this.driver = this.runDriver().finally(() => {
      this.driver = null
      this.setStatus('idle')
      const waiters = this.pendingIdle.splice(0)
      for (const resolve of waiters) resolve()
    })
    void this.driver
  }

  private async runDriver(): Promise<void> {
    while (!this.aborted) {
      const next = this.inbox.nextTurn[0]
      if (next === undefined) break
      this.inbox.remove(next.id)
      await this.runTurn(next)
    }
    this.aborted = false
  }

  private async runTurn(message: UserMessage): Promise<void> {
    this.setStatus('running')
    this.turn += 1
    this.step = 0
    this.firstAssistant = true
    this.aborted = false
    const turn = this.turn
    let endReason: TurnEndReason = { kind: 'completed' }
    try {
      this.session.append('turn/start', { turn })
      this.openStep()
      this.session.append('user/message', message, { surfaceOp: 'append' })
      // Collect pending next-step messages (steer/inject) into this prompt.
      const steerText = this.inbox.nextStep
        .map((steered) => extractDshText(steered))
        .join('\n')
      const steeredIds = this.inbox.nextStep.map((steered) => steered.id)
      for (const id of steeredIds) this.inbox.remove(id)
      const promptText = steerText === '' ? extractDshText(message) : `${extractDshText(message)}\n${steerText}`
      await this.rpc.prompt(promptText)
      // Wait until Pi reports the run settled.
      await this.waitSettled()
    } catch (error: unknown) {
      endReason = this.aborted
        ? { kind: 'aborted', reason: { kind: 'user' } }
        : { kind: 'error', error: { message: String(error), code: 'UNKNOWN' } }
    } finally {
      this.closeStep()
      try {
        this.session.append('turn/end', { turn, reason: endReason })
      } catch (error: unknown) {
        this.dispatch.emit('agent/error', { turn, step: this.step, error })
      }
    }
  }

  private waitSettled(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.settleResolvers.push(resolve)
    })
  }

  private openStep(): void {
    if (this.stepOpen) return
    this.step += 1
    this.stepOpen = true
    this.streamAccumulator = new AssistantStreamAccumulator()
    this.session.append('step/start', { turn: this.turn, step: this.step })
  }

  private closeStep(): void {
    if (!this.stepOpen) return
    this.stepOpen = false
    this.session.append('step/end', { turn: this.turn, step: this.step })
  }

  // ---- Pi event translation ----

  private onPiEvent(event: PiEvent): void {
    switch (event.type) {
      case 'message_start': {
        const message = event.message as { role?: string } | undefined
        if (message?.role !== 'assistant') return
        if (this.firstAssistant) {
          this.firstAssistant = false
          return
        }
        // A further assistant message means Pi looped through tools: close the
        // previous step and open a fresh one.
        this.closeStep()
        this.openStep()
        return
      }
      case 'message_update': {
        const assistantEvent = event.assistantMessageEvent as
          | { type: string; contentIndex?: number; delta?: string; text?: string; toolCall?: { id?: string; name?: string } }
          | undefined
        if (!assistantEvent) return
        const index = assistantEvent.contentIndex ?? 0
        this.openStep()
        switch (assistantEvent.type) {
          case 'text_delta': {
            const chunk: StreamChunk = { type: 'text-delta', index, text: assistantEvent.delta ?? assistantEvent.text ?? '' }
            this.appendChunk(chunk)
            return
          }
          case 'thinking_delta': {
            const chunk: StreamChunk = { type: 'reasoning-delta', index, text: assistantEvent.delta ?? assistantEvent.text ?? '' }
            this.appendChunk(chunk)
            return
          }
          case 'toolcall_delta': {
            const tool = assistantEvent.toolCall
            const chunk: StreamChunk = {
              type: 'tool-call-delta',
              index,
              id: ToolCallId(String(tool?.id ?? '')),
              ...(tool?.name !== undefined ? { name: tool.name } : {}),
              argumentsDelta: assistantEvent.delta ?? '',
            }
            this.appendChunk(chunk)
            return
          }
          default:
            return
        }
      }
      case 'message_end': {
        const message = event.message as
          | { role?: string; content?: unknown; provider?: string; model?: string; stopReason?: string }
          | undefined
        if (message?.role !== 'assistant') return
        const content = Array.isArray(message.content) ? message.content : []
        const blocks = content.map(convertBlock).filter((block): block is ContentBlock => block !== undefined)
        if (blocks.length === 0) return
        const sourceProvider = typeof message.provider === 'string' ? message.provider : this.options.provider ?? ''
        const sourceModel = typeof message.model === 'string' ? message.model : this.options.model ?? ''
        this.currentProvider = sourceProvider
        this.currentModel = sourceModel
        this.openStep()
        this.session.append(
          'assistant/message',
          {
            turn: this.turn,
            step: this.step,
            message: createAssistantMessage({
              content: blocks,
              source: { provider: sourceProvider, model: sourceModel },
            }),
            stream: this.streamAccumulator.snapshot() as AssistantStreamRecord[],
          },
          { surfaceOp: 'append' },
        )
        return
      }
      case 'tool_execution_start': {
        const start = event as { toolCallId?: unknown; toolName?: unknown; args?: unknown }
        const callId = ToolCallId(String(start.toolCallId ?? ''))
        const name = String(start.toolName ?? '')
        const args = start.args
        const argumentsText = typeof args === 'string' ? args : JSON.stringify(args ?? {})
        const callEvent = this.session.append('tool/call', { turn: this.turn, step: this.step, callId, name, arguments: argumentsText })
        this.toolCallSeqs.set(String(callId), callEvent.seq)
        return
      }
      case 'tool_execution_end': {
        const end = event as { toolCallId?: unknown; toolName?: unknown; result?: unknown; isError?: boolean }
        const callId = ToolCallId(String(end.toolCallId ?? ''))
        const resultText = typeof end.result === 'string'
          ? end.result
          : JSON.stringify(end.result ?? '')
        const isError = end.isError === true
        const message = createToolResultMessage({
          callId,
          content: [{ type: 'text', text: resultText }],
          isError,
        })
        const callSeq = this.toolCallSeqs.get(String(callId))
        this.session.append(
          'tool/result',
          { turn: this.turn, step: this.step, message },
          { surfaceOp: 'append', ...(callSeq !== undefined ? { sourceEventSeqs: [callSeq] } : {}) },
        )
        return
      }
      case 'agent_settled': {
        const resolvers = this.settleResolvers.splice(0)
        for (const resolve of resolvers) resolve()
        return
      }
      case 'agent_end': {
        // The run is finished; settle waiters in case agent_settled was missed.
        const resolvers = this.settleResolvers.splice(0)
        for (const resolve of resolvers) resolve()
        return
      }
      default:
        return
    }
  }

  private appendChunk(chunk: StreamChunk): void {
    const timed: TimedStreamChunk = { time: Date.now(), chunk }
    this.streamAccumulator.push(timed)
  }

  /** Tear down: stop Pi and unwind the scoped context. */
  dispose(): void {
    this.unwatch()
    this.rpc.close()
    this.session.append('session/end-seed', {})
    void this.disposeScope()
  }
}

/** Create a PiAgent instance plus its owning scope and session. */
export function createPiAgent(options: {
  ctx: Context
  session: Session
  agentOptions: AgentOptions
  rpc: PiRpcClient
  cwd: string
}): PiAgent {
  return new PiAgent(options)
}

export function scopeKeyFor(agent: PiAgent): ScopeKey {
  return agent.id as unknown as ScopeKey
}
