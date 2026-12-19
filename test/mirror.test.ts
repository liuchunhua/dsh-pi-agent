import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { PiTranscriptMirror, type MirrorOptions } from '../src/mirror.ts'
import { mirrorServices, type AppendedEvent } from './helpers.ts'

const options: MirrorOptions = { cwd: '/work', parentSession: SessionId('parent-session'), delegationDepth: 1, label: 'a label' }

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
  assert.deepEqual(payloadOf(m.appended, 'subagent/descriptor'), { version: 3, mode: 'one-shot', provider: 'pi', label: 'a label' })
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
