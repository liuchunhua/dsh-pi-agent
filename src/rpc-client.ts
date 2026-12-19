/**
 * PiRpcClient — spawns a headless `pi --mode rpc` process and speaks the
 * JSONL protocol on stdin/stdout.
 *
 * Commands are JSON objects on stdin; responses and agent events are JSON
 * lines on stdout. Responses carry the caller's `id` for correlation; events
 * are streamed as they occur. A `prompt` response only says Pi took the
 * prompt (`prompt()` reports what it did with it); the end of a run is read
 * from the event stream.
 *
 * The wire handling is ported from Pi's own client — `modes/rpc/rpc-client.ts`
 * and `modes/rpc/jsonl.ts` of `@earendil-works/pi-coding-agent`, MIT, see
 * THIRD_PARTY_LICENSES.md — rather than imported. That class starts Pi through
 * `node <cli.js>` and copies the child's stderr into the host's own; this
 * plugin has to drive whatever `piPath` names (a binary, a wrapper script, a
 * container) and keep what the child says in the host log instead.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { type Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

/** A command as Pi takes it; the client fills in the `id` it correlates by. */
export interface PiCommand {
  id?: string
  type: string
  [key: string]: unknown
}

/**
 * What Pi did with a prompt. `"started"`: the run is now streaming as events.
 * `"queued"`: the run starts once the active one ends. `"handled"`: an
 * extension command or input handler consumed the prompt — no run follows.
 */
export type PiPromptDisposition = 'started' | 'queued' | 'handled'

/** The answer to a command: success, with `data` where the command has any, or the reason it failed. */
export type PiResponse<T = unknown> =
  | { id?: string; type: 'response'; command: string; success: true; data?: T }
  | { id?: string; type: 'response'; command: string; success: false; error: string }

/** The event envelope Pi streams on stdout while it runs. */
export interface PiEvent {
  type: string
  [key: string]: unknown
}

/**
 * Extension UI traffic. `select`, `confirm`, `input` and `editor` are dialogs
 * that hold the run until an `extension_ui_response` comes back; the rest are
 * notices an extension leaves for its host.
 */
export interface PiExtensionUiRequest extends PiEvent {
  type: 'extension_ui_request'
  id: string
  method: 'select' | 'confirm' | 'input' | 'editor' | 'notify' | 'setStatus' | 'setWidget' | 'setTitle' | 'set_editor_text'
}

/**
 * A command line that leads to pi somewhere else — inside a container, behind
 * a service — given to the client ready to spawn instead of `piPath`.
 */
export interface PiLaunch {
  /** The program to spawn. */
  command: string
  /** Everything it is given, through the flags pi itself is started with. */
  args: readonly string[]
  /** Environment variables added to the host's own for that program. */
  env?: Readonly<Record<string, string>>
  /**
   * Runs once SIGKILL has been sent to the child's process group, before the
   * client stops waiting for the child. A SIGKILL cannot be forwarded into a
   * container: the runtime's own process dies, and whatever it ran may outlive
   * it — this is where that is cleaned up.
   */
  afterKill?: () => Promise<void>
}

export interface PiRpcClientOptions {
  /** Pi executable; defaults to `pi` resolved from PATH. Left alone when `launch` is given. */
  piPath?: string
  /** Working directory for the Pi agent session. */
  cwd: string
  /** Extra `pi` CLI arguments appended after `--mode rpc --no-session`. Left alone when `launch` is given. */
  extraArgs?: readonly string[]
  /** Starts this command line instead of `piPath --mode rpc --no-session`. */
  launch?: PiLaunch
  /**
   * How long one command waits for its answer (default 30 s, as in Pi's own
   * client). A child that stops answering fails the command then, instead of
   * holding the run until its own deadline.
   */
  responseTimeoutMs?: number
  /**
   * Sink for what the child says outside the protocol proper: its stderr, its
   * lifecycle (spawn error, exit), malformed stdout, responses nothing was
   * waiting for, and extension notices and errors. A bad `piPath` or a
   * wrapper that cannot start shows up nowhere else, so unattended callers
   * should always pass one.
   */
  report?: (line: string) => void
  /** Additional sink for the full protocol trace: every command and event, plus all `report` lines. */
  logger?: (line: string) => void
}

/** Exit as the host sees it; a failed spawn is `{ code: null, signal: null }`. */
export interface PiExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
}

interface Pending {
  /** Called however the command ends, to drop its deadline. */
  settle: () => void
  resolve: (response: PiResponse) => void
  reject: (error: Error) => void
}

/** Pi's own client waits the same; see `PiRpcClientOptions.responseTimeoutMs`. */
export const DEFAULT_RESPONSE_TIMEOUT_MS = 30_000

/** Extension UI methods that hold the run until the client answers. */
const DIALOG_METHODS: ReadonlySet<string> = new Set(['select', 'confirm', 'input', 'editor'])

const describe = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value) ?? String(value))

/**
 * Read LF-only JSONL off a stream, calling `onLine` without the line break.
 *
 * Deliberately not `readline`: it also splits on U+2028 and U+2029, which are
 * legal inside JSON strings. Only the new text of each chunk is scanned, so a
 * long line arriving in many chunks is not rescanned per chunk.
 */
function readLines(stream: Readable, onLine: (line: string) => void): void {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  const emit = (line: string): void => { onLine(line.endsWith('\r') ? line.slice(0, -1) : line) }
  stream.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let start = 0
    for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', start)) {
      emit(buffer + text.slice(start, index))
      buffer = ''
      start = index + 1
    }
    buffer += text.slice(start)
  })
  // A last line without a line break is still a line: a child that dies mid-write leaves one.
  stream.on('end', () => {
    const line = buffer + decoder.end()
    buffer = ''
    if (line.length > 0) emit(line)
  })
}

export class PiRpcClient {
  readonly cwd: string
  private readonly proc: ChildProcess
  private readonly events = new EventEmitter()
  private readonly pending = new Map<string, Pending>()
  private readonly responseTimeoutMs: number
  private readonly reporter?: (line: string) => void
  private readonly logger?: (line: string) => void
  private nextId = 0
  /** Set once the child is gone — it exited, or never started — with the cause; later commands reject with it. */
  private failure: Error | undefined
  private stopping: Promise<void> | undefined
  private readonly afterKill?: () => Promise<void>

  constructor(options: PiRpcClientOptions) {
    this.cwd = resolve(options.cwd)
    this.responseTimeoutMs = options.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS
    this.reporter = options.report
    this.logger = options.logger
    this.afterKill = options.launch?.afterKill
    // The child runs ephemeral: Pi persists nothing of the run.
    const launch = options.launch
    const command = launch?.command ?? options.piPath ?? 'pi'
    const args = launch?.args ?? ['--mode', 'rpc', '--no-session', ...options.extraArgs ?? []]
    const env = launch?.env === undefined ? process.env : { ...process.env, ...launch.env }
    // In a process group of its own, so teardown can signal the process really
    // running Pi behind a wrapper script: bash does not pass a signal on to the
    // command it runs.
    const proc = spawn(command, args, {
      cwd: this.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    this.proc = proc
    readLines(proc.stdout!, (line) => this.onLine(line))
    readLines(proc.stderr!, (line) => this.report(`[pi:stderr] ${line}`))
    // A write the child cannot take rejects through its callback, but the
    // stream raises `error` as well: without a listener that is an uncaught
    // exception in the host.
    proc.stdin!.on('error', (error) => {
      if (this.failure === undefined) this.report(`[pi:stdin-error] ${String(error)}`)
      for (const id of [...this.pending.keys()]) this.rejectPending(id, error)
    })
    for (const stream of [proc.stdout!, proc.stderr!]) {
      stream.on('error', (error) => this.report(`[pi:stream-error] ${String(error)}`))
    }
    proc.on('error', (error) => {
      this.report(`[pi:error] ${String(error)}`)
      // A failed spawn (bad piPath, ENOENT) never emits `exit`: settle here so
      // pending commands reject with the real cause instead of hanging.
      this.settle(error, { code: null, signal: null })
    })
    proc.on('exit', (code, signal) => {
      this.report(`[pi:exit] code=${String(code)} signal=${String(signal)}`)
      // The last lines the child wrote may still be in the pipe — among them
      // the response, or the `agent_settled` a run ends with. Let them be
      // read before anything is settled on the exit.
      setImmediate(() => {
        this.settle(new Error(`pi process exited (code=${String(code)} signal=${String(signal)})`), { code, signal })
      })
    })
  }

  /** Protocol trace only: commands and events. */
  private trace(line: string): void {
    this.logger?.(line)
  }

  /** The child's stderr and lifecycle: reported, and part of the trace. */
  private report(line: string): void {
    this.reporter?.(line)
    this.logger?.(line)
  }

  /** The child is gone: reject pending commands, remember why, then notify exit listeners. Once. */
  private settle(error: Error, info: PiExitInfo): void {
    if (this.failure !== undefined) return
    this.failure = error
    for (const id of [...this.pending.keys()]) this.rejectPending(id, error)
    this.events.emit('exit', info)
  }

  private rejectPending(id: string, error: Error): void {
    const entry = this.pending.get(id)
    if (entry === undefined) return
    this.pending.delete(id)
    entry.settle()
    entry.reject(error)
  }

  private onLine(line: string): void {
    if (line.trim() === '') return
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      this.report(`[pi:bad-json] ${line.slice(0, 200)}`)
      return
    }
    if (message === null || typeof message !== 'object') {
      this.report(`[pi:bad-json] ${line.slice(0, 200)}`)
      return
    }
    const record = message as Record<string, unknown>
    if (record.type === 'response') {
      this.onResponse(message as PiResponse)
      return
    }
    if (record.type === 'extension_ui_request') {
      const request = message as PiExtensionUiRequest
      this.trace(`[pi:event] extension_ui_request ${String(request.method)}`)
      this.onExtensionUi(request)
      return
    }
    if (record.type === 'extension_error') {
      this.report(`[pi:extension-error] ${describe(record.extensionPath)} ${describe(record.event)}: ${describe(record.error)}`)
    }
    this.trace(`[pi:event] ${String(record.type)}`)
    this.events.emit('event', message)
  }

  private onResponse(response: PiResponse): void {
    const id = response.id
    if (id === undefined) {
      // Without an id there is no command to match: Pi could not even read
      // what was written to it, so nothing pending will ever be answered.
      const detail = response.success ? 'no id on the response' : response.error
      const ttyHint = /position 4095\b/.test(detail)
        ? ' — a line cut off at 4095 bytes means pi is attached to a pseudo-terminal, whose line discipline truncates input lines at 4096 bytes: start it with plain pipes, without a tty'
        : ''
      this.report(`[pi:unreadable-command] ${JSON.stringify(response).slice(0, 300)}`)
      for (const pendingId of [...this.pending.keys()]) {
        this.rejectPending(pendingId, new Error(`pi could not parse a command: ${detail}${ttyHint}`))
      }
      return
    }
    const entry = this.pending.get(id)
    if (entry === undefined) {
      // Most often an answer that came after its command had run out of time.
      this.report(`[pi:unmatched-response] ${JSON.stringify(response).slice(0, 300)}`)
      return
    }
    this.pending.delete(id)
    entry.settle()
    entry.resolve(response)
  }

  /** The extension UI sub-protocol: dialogs are answered, notices reported. */
  private onExtensionUi(request: PiExtensionUiRequest): void {
    if (DIALOG_METHODS.has(request.method)) {
      // Nobody is at a terminal to answer a headless child. Cancel at once
      // rather than leave the run held by the dialog — for good, where the
      // request has no timeout. Cancelled reads as "no answer": an extension
      // guarding a tool behind a confirm dialog sees it declined.
      this.write({ type: 'extension_ui_response', id: request.id, cancelled: true })
      return
    }
    if (request.method === 'notify') {
      this.report(`[pi:notify] ${describe(request.notifyType ?? 'info')}: ${describe(request.message ?? '')}`)
    }
  }

  /** Put one line on stdin that no answer is expected to. */
  private write(record: object): void {
    const stdin = this.proc.stdin
    if (this.failure !== undefined || stdin === null || stdin.destroyed || !stdin.writable) return
    stdin.write(`${JSON.stringify(record)}\n`)
  }

  /**
   * Send one command and await its answer.
   *
   * Rejects with the cause when the child is gone, with the write error when
   * its stdin cannot be written, and once `responseTimeoutMs` passes without
   * an answer.
   */
  send<T = unknown>(command: PiCommand): Promise<PiResponse<T>> {
    if (this.failure !== undefined) return Promise.reject(this.failure)
    const stdin = this.proc.stdin
    if (stdin === null || stdin.destroyed || !stdin.writable) {
      return Promise.reject(new Error('pi process stdin is closed; the command was not sent'))
    }
    const id = command.id ?? `cmd-${++this.nextId}`
    return new Promise<PiResponse<T>>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`pi did not answer "${command.type}" within ${this.responseTimeoutMs}ms`))
      }, this.responseTimeoutMs)
      timer.unref?.()
      this.pending.set(id, {
        settle: () => { if (timer !== undefined) clearTimeout(timer) },
        // `T` is the caller's claim about the command's data; the wire only ever shows `unknown`.
        resolve: (response) => { resolve(response as PiResponse<T>) },
        reject,
      })
      const line = JSON.stringify({ ...command, id })
      this.trace(`[pi:cmd] ${line.slice(0, 200)}`)
      stdin.write(`${line}\n`, (error) => {
        // The write's own report of failure; the stream's `error` event is
        // handled in the constructor.
        if (error !== null && error !== undefined) this.rejectPending(id, error)
      })
    })
  }

  /**
   * Send a prompt and report what Pi did with it. `"started"` means the run
   * is streaming as events from here on. Anything else means no run is coming
   * — there is no `agent_settled` to wait for.
   */
  async prompt(message: string): Promise<PiPromptDisposition> {
    const response = await this.send<{ disposition?: PiPromptDisposition }>({ type: 'prompt', message })
    if (!response.success) throw new Error(`pi prompt failed: ${response.error}`)
    // Pi from before dispositions answered a started run with no data at all.
    return response.data?.disposition ?? 'started'
  }

  /** Abort the active run. */
  async abort(): Promise<void> {
    try {
      await this.send({ type: 'abort' })
    } catch {
      // process may already be gone
    }
  }

  /** Subscribe to agent events. Returns an unsubscribe function. */
  onEvent(listener: (event: PiEvent) => void): () => void {
    this.events.on('event', listener)
    return () => { this.events.off('event', listener) }
  }

  /** Notified once the child has exited, or failed to spawn. */
  onExit(listener: (info: PiExitInfo) => void): () => void {
    this.events.on('exit', listener)
    return () => { this.events.off('exit', listener) }
  }

  /** True until the child has exited or failed to spawn. */
  get running(): boolean {
    return this.failure === undefined
  }

  /**
   * Stop the child and resolve once it has exited: close stdin — Pi's own
   * orderly shutdown — and signal its process group, SIGTERM first and
   * SIGKILL should it still be running after `graceMs`. Called again,
   * concurrently or later, it awaits the same teardown.
   */
  shutdown(graceMs = 3000): Promise<void> {
    this.stopping ??= this.stop(graceMs)
    return this.stopping
  }

  private async stop(graceMs: number): Promise<void> {
    if (this.failure !== undefined) return
    let onExit: () => void = () => undefined
    const exited = new Promise<void>((resolve) => {
      onExit = () => { resolve() }
      this.events.once('exit', onExit)
    })
    this.proc.stdin?.end()
    this.signal('SIGTERM')
    if (await this.first(exited, graceMs)) return
    this.signal('SIGKILL')
    // Whatever survived the signal — a container behind its runtime, say — is
    // the launch's to remove; failing that is reported, never thrown.
    try {
      await this.afterKill?.()
    } catch (error) {
      this.report(`[pi:shutdown] ${String(error)}`)
    }
    if (!(await this.first(exited, 2000))) {
      this.events.off('exit', onExit)
      this.report('[pi:shutdown] the child outlived SIGKILL; no longer waiting for it')
    }
  }

  /** Signal the child's process group: the wrapper `piPath` named and, behind it, the process really running Pi. */
  private signal(signal: NodeJS.Signals): void {
    try {
      // Windows has no process groups to signal; there only the child itself is reachable.
      if (process.platform === 'win32' || this.proc.pid === undefined) this.proc.kill(signal)
      else process.kill(-this.proc.pid, signal)
    } catch {
      // already gone
    }
  }

  /** `true` once `done` settles, `false` if `ms` passes first. */
  private first(done: Promise<void>, ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<false>((resolve) => {
      timer = setTimeout(() => { resolve(false) }, ms)
      timer.unref?.()
    })
    return Promise.race([done.then(() => true), deadline])
      .finally(() => { if (timer !== undefined) clearTimeout(timer) })
  }
}
