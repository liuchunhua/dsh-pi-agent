#!/usr/bin/env node
// Fake `pi --mode rpc` for the test suite: it speaks the subset of Pi's RPC
// protocol dsh-pi-agent uses and scripts a run from tags in the prompt.
//
//   [[reply]]…[[/reply]]      final assistant text (default `FAKE RESULT`)
//   [[error]]                 the run fails: stopReason "error" + errorMessage
//   [[message]]…[[/message]]  the failure text (default `provider unavailable (429)`)
//   [[partial]]               a text + toolCall step precedes the last message
//   [[retry]]                 Pi retries after the failure and the retry succeeds
//   [[compact]]               Pi auto-compacts after the first run and runs again
//   [[nosettle]]              no `agent_settled` (Pi < 0.87)
//   [[slow]]                  the run waits, after its first step, 10 s unless aborted
//   [[exit]]                  the process exits (code 3) without answering
//   [[exit-after]]            the process exits (code 0) right after `agent_settled`
//   [[stderr]]                one line on stderr before the run
//   [[handled]]               an extension command takes the task: no run follows
//   [[ui]]                    an extension asks a confirm dialog, then posts a notice
//   [[unparseable]]           Pi cannot read the command (a line cut at 4095 bytes)
//   [[refused]]               Pi refuses the prompt (another run is still going)
//   [[close-stdin]]           Pi shuts its input descriptor once the run has started
//   [[wedged]]                the run never settles: SIGTERM, `abort` and the end of stdin are all ignored
//   [[unicode]]               the reply holds U+2028/U+2029, on a CRLF line in two chunks
//
// It follows Pi's real sequencing: `prompt` is answered when the run is
// accepted, every assistant message ends with `turn_end`, an agent run ends
// with `agent_end`, and the whole prompt ends with `agent_settled`. It shuts
// down the way Pi does too: SIGTERM exits 143, the end of stdin exits 0.
//
// Every command it receives is appended to $FAKE_PI_LOG so tests can assert
// on order and absence. FAKE_PI_STARTUP_MS delays the set_model response,
// FAKE_PI_ANSWER_MS the prompt response, FAKE_PI_PIDFILE names a file that
// gets the process's pid, and FAKE_PI_ENV_PROBE names a variable whose value
// is logged at start, and FAKE_PI_MAX_THINKING is the highest thinking level
// the model supports (default `max`): a level above it is clamped, as pi
// clamps to the model.

import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, writeFileSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'

const log = (line) => {
  if (process.env.FAKE_PI_LOG) appendFileSync(process.env.FAKE_PI_LOG, `${line}\n`)
}
const env = process.env
// Pi's thinking levels, least to most.
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
/** The model pi is on, and the thinking level it settled on. */
let currentModel = null
let thinkingLevel = 'medium'
// Straight to the descriptor: lines written in pieces must not be reordered behind the stream's buffer.
const out = (object) => { writeSync(1, `${JSON.stringify(object)}\n`) }
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tagsOf = (task) => (task.match(/\[\[[^\]]+\]\]/g) ?? []).join('')
const tagged = (task, tag) => task.includes(`[[${tag}]]`)
const block = (task, name) => RegExp(`\\[\\[${name}\\]\\]([\\s\\S]*?)\\[\\[/${name}\\]\\]`).exec(task)?.[1]
const replyOf = (task) => block(task, 'reply')
  ?? (tagged(task, 'unicode') ? 'line one\u2028line two\u2029line three' : 'FAKE RESULT')
const failureOf = (task) => block(task, 'message') ?? 'provider unavailable (429)'

const assistant = (content, extra = {}) => ({
  role: 'assistant',
  content,
  provider: 'fake',
  model: 'fake-1',
  usage: { input: 12, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 16 },
  ...extra,
})

/** Set while a scenario needs the process to outlive its own stdin. */
let keepRunning = false
/** Extension dialogs waiting for the client's answer, by id. */
const dialogs = new Map()
let run = 0
let active = null

if (process.env.FAKE_PI_PIDFILE) writeFileSync(process.env.FAKE_PI_PIDFILE, String(process.pid))
process.on('SIGTERM', () => { process.exit(143) })
process.stdin.on('end', () => { if (!keepRunning) process.exit(0) })

/** Stream one assistant message and end its turn, the way Pi does. */
function turn(message, { splitLine = false } = {}) {
  const text = message.content.find((item) => item.type === 'text')
  out({ type: 'message_start', message: assistant([]) })
  if (text !== undefined) {
    out({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text.text },
      message: assistant(message.content),
    })
  }
  if (splitLine) {
    // A CRLF line ending, delivered in two chunks: a strict JSONL reader takes it as one record, whole.
    const line = `${JSON.stringify({ type: 'message_end', message })}\r\n`
    const half = Math.floor(line.length / 2)
    writeSync(1, line.slice(0, half))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40)
    writeSync(1, line.slice(half))
  } else {
    out({ type: 'message_end', message })
  }
  out({ type: 'turn_end', message, toolResults: [] })
}

/** The last message of an agent run: the reply, a failure, or an abort. */
const lastMessage = (task, kind) => {
  if (kind === 'error') return assistant([], { stopReason: 'error', errorMessage: failureOf(task) })
  if (kind === 'aborted') return assistant([], { stopReason: 'aborted' })
  return assistant([{ type: 'text', text: replyOf(task) }], { stopReason: 'stop' })
}

/** Resolves once the active run is aborted, or after 10 s. */
function abortedOrTenSeconds(state, mine) {
  return new Promise((resolve) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (state.aborted || Date.now() - started > 10000 || mine !== run) {
        clearInterval(timer)
        resolve()
      }
    }, 20)
  })
}

/**
 * One agent run: the optional leading tool step, an optional dwell, its last
 * message, then `agent_end`. `kind` may be a function, read after the dwell;
 * `text` overrides the reply.
 */
async function agentRun(task, kind, { willRetry = false, dwell = null, text = null } = {}) {
  const messages = []
  out({ type: 'agent_start' })
  if (tagged(task, 'partial')) {
    const step = assistant(
      [{ type: 'text', text: 'earlier step' }, { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'a.txt' } }],
      { stopReason: 'toolUse' },
    )
    turn(step)
    out({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'read', args: { path: 'a.txt' } })
    out({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'read', result: 'contents', isError: false })
    messages.push(step)
  }
  if (dwell !== null) await dwell
  const last = text === null
    ? lastMessage(task, typeof kind === 'function' ? kind() : kind)
    : assistant([{ type: 'text', text }], { stopReason: 'stop' })
  turn(last, { splitLine: tagged(task, 'unicode') })
  messages.push(last)
  out({ type: 'agent_end', messages, willRetry })
}

/** One `prompt`, scripted by the task tags. */
async function runPrompt(id, task) {
  const mine = ++run
  const state = { aborted: false }
  active = state
  if (tagged(task, 'exit')) {
    log('exit 3')
    process.exit(3)
  }
  if (tagged(task, 'stderr')) writeSync(2, 'fake pi: something on stderr\n')
  await delay(Number(process.env.FAKE_PI_ANSWER_MS ?? 0))
  if (tagged(task, 'unparseable')) {
    // What pi says when the line reached it cut short, as it does behind a tty.
    out({
      type: 'response',
      command: 'parse',
      success: false,
      error: 'Failed to parse command: Unterminated string in JSON at position 4095 (line 1 column 4096)',
    })
    return
  }
  // An extension command, or an input handler, that takes the task leaves no run to start.
  const disposition = tagged(task, 'handled') ? 'handled' : 'started'
  if (tagged(task, 'refused')) {
    // What pi says to a prompt that arrives while another run is still going.
    out({
      type: 'response',
      id,
      command: 'prompt',
      success: false,
      error: 'Agent is already processing. Specify streamingBehavior to queue the message.',
    })
    return
  }
  out({ type: 'response', id, command: 'prompt', success: true, data: { disposition } })
  if (disposition === 'handled') return
  if (tagged(task, 'wedged')) {
    // Nothing short of a SIGKILL stops this one — the container a runtime's
    // own death leaves running.
    keepRunning = true
    process.removeAllListeners('SIGTERM')
    process.on('SIGTERM', () => {})
    out({ type: 'agent_start' })
    setInterval(() => {}, 1000)
    return
  }
  if (tagged(task, 'close-stdin')) {
    // Shut at the descriptor, which is what leaves a host's next write failing
    // with EPIPE; a stream that merely stops reading takes writes silently.
    keepRunning = true
    lines.close()
    closeSync(0)
    setInterval(() => {}, 1000)
    out({ type: 'fake_stdin_closed' })
    return
  }
  if (tagged(task, 'ui')) {
    const dialog = randomUUID()
    const answered = new Promise((resolve) => { dialogs.set(dialog, resolve) })
    out({ type: 'extension_ui_request', id: dialog, method: 'confirm', title: 'Run the tool?', message: 'fake extension wants a yes' })
    await answered
    out({
      type: 'extension_ui_request',
      id: randomUUID(),
      method: 'notify',
      message: 'fake extension is done',
      notifyType: 'warning',
    })
  }
  if (tagged(task, 'error')) {
    await agentRun(task, 'error', { willRetry: tagged(task, 'retry') })
    if (tagged(task, 'retry')) {
      out({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 0, errorMessage: failureOf(task) })
      await delay(50)
      if (mine !== run) return
      await agentRun(task, 'text')
    }
  } else {
    const compacting = tagged(task, 'compact')
    const slow = tagged(task, 'slow') ? { dwell: abortedOrTenSeconds(state, mine) } : {}
    // A run that will be compacted ends on a placeholder, so a client that stops
    // at the first `agent_end` returns the wrong text.
    await agentRun(task, () => (state.aborted ? 'aborted' : 'text'), compacting ? { text: 'before compaction' } : slow)
    if (compacting) {
      await delay(50)
      if (mine !== run) return
      await agentRun(task, 'text')
    }
  }
  if (!tagged(task, 'nosettle')) out({ type: 'agent_settled', aborted: state.aborted })
  if (tagged(task, 'exit-after')) process.exit(0)
}

log(`args ${process.argv.slice(2).join(' ')}`)
if (process.env.FAKE_PI_ENV_PROBE !== undefined) log(`env ${process.env[process.env.FAKE_PI_ENV_PROBE] ?? '(unset)'}`)
const lines = createInterface({ input: process.stdin })
lines.on('line', async (line) => {
  const command = JSON.parse(line)
  const respond = (success, extra = {}) => out({ type: 'response', id: command.id, command: command.type, success, ...extra })
  if (command.type === 'extension_ui_response') {
    log(`recv extension_ui_response ${JSON.stringify(command)}`)
    dialogs.get(command.id)?.(command)
    return
  }
  if (command.type === 'set_model') {
    log(`recv set_model ${command.provider}/${command.modelId}`)
    await delay(Number(process.env.FAKE_PI_STARTUP_MS ?? 0))
    if (command.modelId === 'unknown') respond(false, { error: `Model not found: ${command.provider}/${command.modelId}` })
    else {
      currentModel = { provider: command.provider, id: command.modelId }
      respond(true, { data: currentModel })
    }
    return
  }
  if (command.type === 'set_thinking_level') {
    // Pi answers every level, clamping it to what the model supports.
    const highest = THINKING_LEVELS.indexOf(env.FAKE_PI_MAX_THINKING ?? 'max')
    thinkingLevel = THINKING_LEVELS[Math.min(THINKING_LEVELS.indexOf(command.level), highest)]
    log(`recv set_thinking_level ${command.level}`)
    respond(true)
    return
  }
  if (command.type === 'get_state') {
    // What pi reports of itself; the level is the one it settled on.
    log('recv get_state')
    respond(true, { data: { model: currentModel, thinkingLevel, isStreaming: false } })
    return
  }
  if (command.type === 'abort') {
    log('recv abort')
    if (active !== null) active.aborted = true
    respond(true)
    return
  }
  if (command.type === 'prompt') {
    log(`recv prompt ${tagsOf(command.message)}`)
    await runPrompt(command.id, command.message)
    return
  }
  log(`recv ${command.type}`)
  respond(false, { error: `Unknown command: ${command.type}` })
})
