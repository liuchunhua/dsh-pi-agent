import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'
import { PiTranscriptMirror, type MirrorOptions } from '../src/mirror.ts'
import { mirrorServices, type AppendedEvent } from './helpers.ts'

const options: MirrorOptions = { cwd: '/work', parentSession: SessionId('parent-session'), delegationDepth: 1, label: 'a label', providerName: 'pi' }

/** An assistant message as Pi streams it, with a usage block. */
const assistant = (content: unknown[], extra: Record<string, unknown> = {}): unknown => ({
  role: 'assistant',
  content,
  provider: 'fake',
  model: 'fake-1',
  usage: { input: 12, output: 4, cacheRead: 3, cacheWrite: 0, totalTokens: 19 },
  ...extra,
})

const typesOf = (events: AppendedEvent[]): string[] => events.map((event) => event.type)

/** The payload of the n-th event of one type (default the first). */
function payloadOf<T>(events: AppendedEvent[], type: string, nth = 0): T {
  const payload = events.filter((event) => event.type === type)[nth]?.payload
  if (payload === undefined) throw new Error(`no "${type}" event #${nth}`)
  return payload as T
}

test('mirrors a tool-using run as one turn with a step per assistant message', async () => {
  const m = mirrorServices()
  const mirror = PiTranscriptMirror.create(m.services as unknown as Context, options)
  mirror.start('read a.txt')
  // Everything arrives before the session finishes opening, so this also covers the replay buffer.
  mirror.onPiEvent({ type: 'agent_start' })
  mirror.onPiEvent({ type: 'message_start', message: assistant([]) })
  mirror.onPiEvent({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'reading' },
    message: assistant([{ type: 'text', text: 'reading' }]),
  })
  mirror.onPiEvent({
    type: 'message_end',
    message: assistant(
      [{ type: 'text', text: 'reading' }, { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'a.txt' } }],
      { stopReason: 'toolUse' },
    ),
  })
  mirror.onPiEvent({ type: 'turn_end' })
  mirror.onPiEvent({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'read', args: { path: 'a.txt' } })
  mirror.onPiEvent({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'read', result: 'contents', isError: false })
  mirror.onPiEvent({ type: 'message_start', message: assistant([]) })
  mirror.onPiEvent({ type: 'message_end', message: assistant([{ type: 'text', text: 'done' }], { stopReason: 'stop' }) })
  await mirror.close('completed')

  assert.deepEqual(typesOf(m.appended), [
    'subagent/descriptor', 'turn/start', 'step/start', 'user/message',
    'assistant/message', 'tool/call', 'tool/result',
    'step/end', 'step/start', 'assistant/message',
    'step/end', 'turn/end',
  ])
  assert.deepEqual(m.created, [mirror.id])
  assert.deepEqual(payloadOf(m.appended, 'subagent/descriptor'), { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'one-shot', provider: 'pi', label: 'a label' })
  assert.deepEqual(payloadOf<{ content: { text: string }[] }>(m.appended, 'user/message').content, [{ type: 'text', text: 'read a.txt' }])
  assert.deepEqual(payloadOf(m.appended, 'step/start', 0), { turn: 1, step: 1 })
  assert.deepEqual(payloadOf(m.appended, 'step/start', 1), { turn: 1, step: 2 })

  const first = payloadOf<{ step: number; message: { content: unknown[] }; usage: unknown; stream: { type: string; index: number; texts: string[] }[] }>(m.appended, 'assistant/message', 0)
  assert.equal(first.step, 1)
  assert.deepEqual(first.message.content, [
    { type: 'text', text: 'reading' },
    { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"a.txt"}' },
  ])
  assert.deepEqual(first.usage, { inputTokens: 12, outputTokens: 4, totalTokens: 19, cacheReadTokens: 3, cacheWriteTokens: 0 })
  // The streamed deltas are kept as DSH's compact stream record, so the text can replay.
  const [streamed] = first.stream
  assert.deepEqual(
    streamed === undefined ? undefined : { type: streamed.type, index: streamed.index, texts: streamed.texts },
    { type: 'text-chunks', index: 0, texts: ['reading'] },
  )
  assert.equal(payloadOf<{ step: number }>(m.appended, 'assistant/message', 1).step, 2)

  assert.deepEqual(payloadOf(m.appended, 'tool/call'), { turn: 1, step: 1, callId: 'call-1', name: 'read', arguments: '{"path":"a.txt"}' })
  const call = m.appended.find((event) => event.type === 'tool/call')
  const result = m.appended.find((event) => event.type === 'tool/result')
  assert.deepEqual(result?.options, { surfaceOp: 'append', sourceEventSeqs: [call?.seq] })
  const toolResult = payloadOf<{ step: number; message: { isError: boolean; content: unknown[] } }>(m.appended, 'tool/result')
  assert.equal(toolResult.step, 1)
  assert.equal(toolResult.message.isError, false)
  assert.deepEqual(toolResult.message.content, [{ type: 'text', text: 'contents' }])

  assert.deepEqual(payloadOf(m.appended, 'turn/end'), { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(m.state, { announced: true, detached: true, flushed: true, closed: true })
  assert.deepEqual(m.warns, [])
})

test('maps thinking and tool-call blocks, keeping string arguments verbatim', async () => {
  const m = mirrorServices()
  const mirror = PiTranscriptMirror.create(m.services as unknown as Context, options)
  mirror.start('task')
  mirror.onPiEvent({ type: 'message_end', message: assistant([
    { type: 'thinking', thinking: 'hmm' },
    { type: 'toolCall', id: 'call-9', name: 'bash', arguments: 'echo hi' },
  ]) })
  await mirror.close('completed')

  const { message } = payloadOf<{ message: { content: unknown[]; source: unknown } }>(m.appended, 'assistant/message')
  assert.deepEqual(message.content, [
    { type: 'reasoning', text: 'hmm' },
    { type: 'tool-call', id: 'call-9', name: 'bash', arguments: 'echo hi' },
  ])
  assert.deepEqual(message.source, { kind: 'model', provider: 'fake', model: 'fake-1' })
})

test('ends the turn as an error carrying the diagnostic, without inventing a step', async () => {
  const m = mirrorServices()
  const mirror = PiTranscriptMirror.create(m.services as unknown as Context, options)
  mirror.start('task')
  await mirror.close('error', 'subagent-pi: pi run failed: 429')

  assert.deepEqual(typesOf(m.appended), ['subagent/descriptor', 'turn/start', 'step/start', 'user/message', 'step/end', 'turn/end'])
  assert.deepEqual(payloadOf(m.appended, 'turn/end'), {
    turn: 1,
    reason: { kind: 'error', error: { message: 'subagent-pi: pi run failed: 429', code: 'UNKNOWN' } },
  })
})

test('ends an aborted run as a user stop', async () => {
  const m = mirrorServices()
  const mirror = PiTranscriptMirror.create(m.services as unknown as Context, options)
  mirror.start('task')
  await mirror.close('aborted')

  assert.deepEqual(payloadOf(m.appended, 'turn/end'), { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
})

test('never breaks the run when the session cannot be created', async () => {
  const m = mirrorServices({ createFails: true })
  const mirror = PiTranscriptMirror.create(m.services as unknown as Context, options)
  mirror.start('task')
  mirror.onPiEvent({ type: 'agent_start' })
  await mirror.close('completed')

  assert.deepEqual(m.appended, [])
  assert.equal(m.warns.length, 1)
  assert.match(m.warns[0] ?? '', /transcript mirror unavailable, continuing without it: session store is down/)
})

test('close is idempotent and later events are dropped', async () => {
  const m = mirrorServices()
  const mirror = PiTranscriptMirror.create(m.services as unknown as Context, options)
  mirror.start('task')
  await mirror.close('completed')
  const count = m.appended.length

  mirror.onPiEvent({ type: 'message_end', message: assistant([{ type: 'text', text: 'too late' }]) })
  await mirror.close('completed')

  assert.equal(m.appended.length, count)
})

test('the descriptor names the provider the mirror was given, not a hardcoded pi', async () => {
  const m = mirrorServices()
  const mirror = PiTranscriptMirror.create(m.services as unknown as Context, { ...options, providerName: 'pi-team' })
  mirror.start('task')
  mirror.onPiEvent({ type: 'message_end', message: assistant([{ type: 'text', text: 'done' }]) })
  await mirror.close('completed')

  assert.deepEqual(payloadOf(m.appended, 'subagent/descriptor'), { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'one-shot', provider: 'pi-team', label: 'a label' })
  assert.deepEqual(m.state, { announced: true, detached: true, flushed: true, closed: true })
})

test('a session that cannot be announced is rolled back: the enter undone, the data closed', async () => {
  const m = mirrorServices({ announceFails: true })
  const mirror = PiTranscriptMirror.create(m.services as unknown as Context, options)
  mirror.start('task')
  mirror.onPiEvent({ type: 'agent_start' })
  await mirror.close('completed')

  // Nothing was appended, and both the enter's detach and the store's close ran.
  assert.deepEqual(m.appended, [])
  assert.equal(m.state.announced, false)
  assert.equal(m.state.detached, true)
  assert.equal(m.state.closed, true)
  // One log: the rollback itself does not warn, only the give-up does.
  assert.equal(m.warns.length, 1)
  assert.match(m.warns[0] ?? '', /transcript mirror unavailable, continuing without it: the session service rejected the announcement/)
})

test('a session that cannot be prepared is rolled back: the data closed, nothing announced', async () => {
  const m = mirrorServices({ prepareFails: true })
  const mirror = PiTranscriptMirror.create(m.services as unknown as Context, options)
  mirror.start('task')
  mirror.onPiEvent({ type: 'agent_start' })
  await mirror.close('completed')

  // The store data was created, so the rollback must close it: nothing is
  // entered, announced, appended, or owned by the mirror.
  assert.deepEqual(m.created, [mirror.id])
  assert.deepEqual(m.appended, [])
  assert.equal(m.state.announced, false)
  assert.equal(m.state.detached, false)
  assert.equal(m.state.closed, true)
  assert.equal(m.warns.length, 1)
  assert.match(m.warns[0] ?? '', /transcript mirror unavailable, continuing without it: the session service could not prepare the session/)
})

test('a session that cannot be entered is rolled back: the data closed, no detach to call', async () => {
  const m = mirrorServices({ enterFails: true })
  const mirror = PiTranscriptMirror.create(m.services as unknown as Context, options)
  mirror.start('task')
  mirror.onPiEvent({ type: 'agent_start' })
  await mirror.close('completed')

  // Enter failed, so there is no detach: the rollback still closes the data
  // the create opened, exactly once and without a second log.
  assert.deepEqual(m.created, [mirror.id])
  assert.deepEqual(m.appended, [])
  assert.equal(m.state.announced, false)
  assert.equal(m.state.detached, false)
  assert.equal(m.state.closed, true)
  assert.equal(m.warns.length, 1)
  assert.match(m.warns[0] ?? '', /transcript mirror unavailable, continuing without it: the session service could not enter the session/)
})

test('an append that fails after the session is open still lets close() release it', async () => {
  const m = mirrorServices({ appendFails: true })
  const mirror = PiTranscriptMirror.create(m.services as unknown as Context, options)
  mirror.start('task')
  mirror.onPiEvent({ type: 'agent_start' })
  await mirror.close('completed')

  // The session was announced and entered before the append failed, so close()
  // still finds session, data, and detach to release.
  assert.equal(m.state.announced, true)
  assert.equal(m.state.detached, true)
  assert.equal(m.state.closed, true)
  assert.equal(m.warns.length, 2)
  assert.match(m.warns[0] ?? '', /transcript mirror unavailable, continuing without it: the session rejected an append/)
  assert.match(m.warns[1] ?? '', /transcript mirror append turn\/end failed: the session rejected an append/)
})
