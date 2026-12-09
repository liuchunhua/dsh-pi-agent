/**
 * PiAgentFactory — the `AgentFactory` (`ctx.agents.setFactory`) that turns
 * DSH's frontend into a client for the Pi coding agent loop.
 *
 * When this plugin is loaded, every new session the frontend creates is
 * driven by a Pi child process (`pi --mode rpc`) instead of DSH's own
 * `dsh-agent-loop`. The factory mints the session data, the scoped PiAgent,
 * and the Pi RPC child, then publishes both through the same ordered
 * boundary the default loop uses (`agent/created` via `agents.announce`),
 * so DSH's frontend, hooks, and session log work unchanged.
 *
 * To fall back to DSH's own loop, disable this plugin's entry (or the
 * profile patch inserting it) — the default `agent-loop` factory remains
 * registered underneath and becomes active again.
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  type AgentFactory,
  type AgentHandle,
  type AgentOptions,
  type CreateAgentFromDataOptions,
  type CreateAgentOptions,
  type ResumeAgentOptions,
} from '@deepseek-ai/dsh-agent'
import { createScope, type ScopeKey } from '@deepseek-ai/dsh-scope'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { buildPiSessionFile } from './history.ts'
import { PiAgent } from './pi-agent.ts'
import { PiRpcClient } from './rpc-client.ts'

export interface PiFactoryOptions {
  /** Absolute path to the Pi executable (defaults to `pi` on PATH). */
  piPath?: string
  /** Working directory for Pi sessions (defaults to process.cwd()). */
  cwd: string
  /** Pi model route (`provider/model`, e.g. `anthropic/claude-sonnet-4-5`). */
  model?: string
  /** Diagnostics sink; omit to keep quiet. */
  logger?: (line: string) => void
  /** Lifecycle trace sink (apply/createAgent/resume); omit to keep quiet. */
  trace?: (line: string) => void
}

export class PiAgentFactory implements AgentFactory {
  private readonly registryCtx: Context

  constructor(
    private readonly options: PiFactoryOptions,
    registryCtx: Context,
  ) {
    this.registryCtx = registryCtx
  }

  async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
    const id = options.sessionId
    this.options.trace?.(`createAgent id=${String(id)} meta=${JSON.stringify(options.meta)}`)
    const cwd = options.meta?.cwd ?? this.options.cwd
    try {
      // Mint the durable session data (seed/inherited events ride along in
      // `options`), then hand it to the Session Store. The data object owns
      // the persistence write stream until teardown closes it.
      const data = await this.registryCtx.sessionData.create(id, options.meta, options)
      let session: Session
      try {
        session = this.registryCtx.sessions.prepare(data, { mode: 'create' })
      } catch (error: unknown) {
        await data.close().catch(() => undefined)
        throw error
      }
      const handle = await this.assembleAndPublish(ownerCtx, id, session, data, cwd, options.agentOptions, options.signal, options.setup, 'startup')
      this.options.trace?.(`createAgent OK id=${String(id)}`)
      return handle
    } catch (error: unknown) {
      this.options.trace?.(`createAgent FAILED id=${String(id)}: ${String(error)}`)
      throw error
    }
  }

  async resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> {
    const persistence = this.registryCtx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new Error('cannot resume: session persistence is not configured (load a dsh-session-persistence backend)')
    }
    const id = options.resumeSessionId
    this.options.trace?.(`resume id=${String(id)}`)
    try {
      // Open the persisted log for writing, restore it into the Session
      // Store, and flush any unstored suffix (seed/resume markers, recovery
      // closers) before the session is entered.
      const data = await this.registryCtx.sessionData.open(id, { mode: 'write', signal: options.signal })
      let session: Session
      try {
        session = this.registryCtx.sessions.prepare(data, { mode: 'restore' })
        await data.flush()
      } catch (error: unknown) {
        await data.close().catch(() => undefined)
        throw error
      }
      const cwd = session.header.cwd ?? this.options.cwd
      const handle = await this.assembleAndPublish(ownerCtx, id, session, data, cwd, options.agentOptions, options.signal, options.setup, 'resume')
      this.options.trace?.(`resume OK id=${String(id)}`)
      return handle
    } catch (error: unknown) {
      this.options.trace?.(`resume FAILED id=${String(id)}: ${String(error)}`)
      throw error
    }
  }

  async createFromData(
    ownerCtx: Context,
    data: SessionData,
    options: CreateAgentFromDataOptions,
  ): Promise<AgentHandle> {
    // A factory restart re-enters here with already-minted session data; the
    // store decides create-vs-restore from the mode.
    let session: Session
    try {
      session = this.registryCtx.sessions.prepare(data, { mode: options.mode })
    } catch (error: unknown) {
      await data.close().catch(() => undefined)
      throw error
    }
    const id = session.id
    this.options.trace?.(`createFromData id=${String(id)} mode=${options.mode}`)
    const cwd = session.header.cwd ?? this.options.cwd
    try {
      const handle = await this.assembleAndPublish(
        ownerCtx,
        id,
        session,
        data,
        cwd,
        options.agentOptions,
        options.signal,
        options.setup,
        options.mode === 'create' ? 'startup' : 'resume',
      )
      this.options.trace?.(`createFromData OK id=${String(id)}`)
      return handle
    } catch (error: unknown) {
      this.options.trace?.(`createFromData FAILED id=${String(id)}: ${String(error)}`)
      throw error
    }
  }

  /** Mint the Pi RPC child, build the scoped PiAgent, and publish the pair. */
  private async assembleAndPublish(
    ownerCtx: Context,
    id: SessionId,
    session: Session,
    data: SessionData,
    cwd: string,
    agentOptions: AgentOptions | undefined,
    signal: AbortSignal | undefined,
    setup: CreateAgentOptions['setup'],
    source: 'startup' | 'resume',
  ): Promise<AgentHandle> {
    ownerCtx.fiber.assertActive()
    if (signal?.aborted) throw new Error(`agent "${id}" creation aborted`)

    this.options.trace?.(`dsh-scope resolved at: ${import.meta.resolve('@deepseek-ai/dsh-scope')}`)
    // The requested per-agent model route wins over the factory default. This
    // is what lets a delegated child (whose `agentOptions` come from
    // tool-subagent's config) run on a fixed model like `provider/model`
    // while the top-level session keeps the factory default.
    const requested = agentOptions
    const model = requested?.model !== undefined && requested.model !== ''
      ? `${requested.provider ?? ''}/${requested.model}`.replace(/^\/+/, '')
      : this.options.model ?? ''
    const provider = model.split('/')[0] ?? ''
    const modelId = model.split('/').slice(1).join('/')

    const scope = createScope(this.registryCtx, id as unknown as ScopeKey)
    // Rebuild the Pi session from DSH's durable log: the child inherits the
    // complete conversation (DSH-native turns and earlier Pi turns alike), so
    // a session handed off mid-stream continues with full context.
    const sessionFile = await buildPiSessionFile({
      session,
      cwd,
      filePath: join(homedir(), '.dsh', 'pi-sessions', `${String(id).replace(/[^\w-]/g, '_')}.jsonl`),
      logger: this.options.logger,
    })
    const rpc = new PiRpcClient({
      cwd,
      model: model === '' ? undefined : model,
      piPath: this.options.piPath,
      sessionFile,
      logger: this.options.logger,
    })
    const agent = new PiAgent({
      ctx: this.registryCtx,
      session,
      agentOptions: {
        ...agentOptions,
        // Only fill route fields the caller did not provide.
        ...(provider !== '' && requested?.provider === undefined ? { provider } : {}),
        ...(modelId !== '' && requested?.model === undefined ? { model: modelId } : {}),
      },
      rpc,
      cwd,
    })

    // Creation-window composition (the AgentFactory contract): await the
    // caller's setup on the agent's scoped context, invoke its synchronous
    // commit if any, and only then insert/announce — so no observer can see a
    // partially configured child world. Setup composes, it never drives. It
    // runs inside the try below so a rejection rolls the child back through
    // the same dispose path (agent, rpc child, scope, session data).
    let detachSession: (() => void) | undefined
    let detachAgent: (() => void) | undefined
    let disposing: Promise<void> | undefined
    const dispose = (): Promise<void> => (disposing ??= (async () => {
      try {
        agent.dispose()
        rpc.close()
      } finally {
        try {
          detachAgent?.()
          detachSession?.()
        } finally {
          // Close the persistence write stream once the child is quiescent.
          await data.close().catch(() => undefined)
        }
      }
    })())
    const unfollowOwner = ownerCtx.effect(() => () => {
      if (disposing !== undefined) return
      void dispose()
    })

    try {
      if (setup !== undefined) {
        try {
          const setupCommit = await setup(agent.ctx, agent)
          setupCommit?.commit()
        } catch (error: unknown) {
          this.options.trace?.(`setup FAILED id=${String(id)}: ${String(error)}`)
          throw error
        }
      }
      await data.flush()
      detachSession = agent.ctx.sessions.enter(session)
      detachAgent = this.registryCtx.agents.enter(agent)
      agent.ctx.sessions.announce(session)
      await this.registryCtx.agents.announce(agent, source, signal)
      return { agent, dispose: () => dispose().then(() => undefined) }
    } catch (error: unknown) {
      unfollowOwner?.()
      await dispose()
      throw error
    }
  }
}
