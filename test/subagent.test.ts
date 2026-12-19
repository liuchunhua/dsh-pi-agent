import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { SubagentResult } from '@deepseek-ai/dsh-subagent'
import type { Config } from '../src/subagent.ts'
import { FAKE_PI, fakePi, freshSignal, mirrorServices, mount, request, startRun, textOf, within } from './helpers.ts'

const base: Config = { providerName: 'pi', piPath: FAKE_PI, mirrorSession: false, timeoutMs: 20000 }

/** Start a run and settle its result under a deadline. */
async function run(config: Config, signal: AbortSignal, prompt = 'do the task', extra: Record<string, unknown> = {}): Promise<SubagentResult> {
  const started = await startRun(mount(config).provider, request(signal, prompt, extra))
  return within(started.result, 15000)
}

/** Start a run, abort it after `ms`, and settle its result under a deadline. */
async function runAbortedAfter(config: Config, ms: number, prompt = 'do the task'): Promise<{ result: SubagentResult; received: string[] }> {
  const mark = fakePi.mark()
  const controller = new AbortController()
  const started = await startRun(mount(config).provider, request(controller.signal, prompt))
  setTimeout(() => { controller.abort() }, ms)
  return { result: await within(started.result, 15000), received: fakePi.since(mark).slice(1) }
}

describe('registration and config', () => {
  test('registers under its configured name, pi by default', () => {
    assert.equal(mount({ ...base }).provider.name, 'pi')
    assert.equal(mount({ ...base, providerName: 'pi-team' }).provider.name, 'pi-team')
  })

  test('rejects a timeoutMs that is not a positive finite number', () => {
    assert.throws(() => mount({ ...base, timeoutMs: 0 }), /timeoutMs must be a positive finite number/)
    assert.throws(() => mount({ ...base, timeoutMs: Number.NaN }), /timeoutMs must be a positive finite number/)
    assert.throws(() => mount({ ...base, commandTimeoutMs: 0 }), /commandTimeoutMs must be a positive finite number/)
  })

  test('rejects a prompt that flattens to no text', async () => {
    await assert.rejects(startRun(mount(base).provider, request(freshSignal(), '   ')), /prompt contains no text/)
  })
})

describe('a finished run', () => {
  test('returns the last assistant text', async () => {
    const result = await run(base, freshSignal(), '[[reply]]the answer[[/reply]]')
    assert.equal(result.stopReason, 'completed')
    assert.equal(textOf(result), 'the answer')
    assert.equal(result.diagnostic, undefined)
  })

  test('passes config.args to pi after the rpc flags', async () => {
    const mark = fakePi.mark()
    await run({ ...base, args: ['--no-context-files'] }, freshSignal())
    assert.equal(fakePi.since(mark)[0], 'args --mode rpc --no-session --no-context-files')
  })
})

describe('model routing', () => {
  test('routes through set_model before the prompt when a model is configured', async () => {
    const mark = fakePi.mark()
    await run({ ...base, model: 'fake/model-7' }, freshSignal())
    assert.deepEqual(fakePi.since(mark).slice(1), ['recv set_model fake/model-7', 'recv prompt '])
  })

  test('lets a per-run model win over the configured one', async () => {
    const mark = fakePi.mark()
    await run({ ...base, model: 'fake/configured' }, freshSignal(), 'do the task', { agentOptions: { provider: 'fake', model: 'per-run' } })
    assert.deepEqual(fakePi.since(mark).slice(1), ['recv set_model fake/per-run', 'recv prompt '])
  })

  test('sends no set_model when no model is named', async () => {
    const mark = fakePi.mark()
    await run(base, freshSignal())
    assert.deepEqual(fakePi.since(mark).slice(1), ['recv prompt '])
  })

  test('reports an unknown model and continues on the pi default', async () => {
    const host = mount({ ...base, model: 'fake/unknown' })
    const started = await startRun(host.provider, request(freshSignal()))
    const result = await within(started.result, 15000)
    assert.equal(result.stopReason, 'completed')
    assert.ok(
      host.log.includes('warn subagent-pi "pi": set_model fake/unknown failed: Model not found: fake/unknown'),
      host.log.join('\n'),
    )
  })
})

describe('cancellation', () => {
  test('a request cancelled before start never spawns a child', async () => {
    const mark = fakePi.mark()
    const controller = new AbortController()
    controller.abort()
    const result = await run(base, controller.signal)

    assert.equal(result.stopReason, 'aborted')
    assert.deepEqual(result.output, [])
    assert.deepEqual(fakePi.since(mark), [])
  })

  test('an abort during set_model stops the run before the prompt', async () => {
    process.env.FAKE_PI_STARTUP_MS = '400'
    try {
      // The abort reaches pi before set_model is answered; there is no run to stop yet.
      const { result, received } = await runAbortedAfter({ ...base, model: 'fake/model' }, 100)
      assert.equal(result.stopReason, 'aborted')
      assert.deepEqual(received, ['recv set_model fake/model', 'recv abort'])
    } finally {
      delete process.env.FAKE_PI_STARTUP_MS
    }
  })

  test('an abort mid-run returns the text produced so far', async () => {
    const { result, received } = await runAbortedAfter(base, 300, '[[partial]][[slow]]')
    assert.equal(result.stopReason, 'aborted')
    assert.equal(textOf(result), 'earlier step')
    assert.deepEqual(received, ['recv prompt [[partial]][[slow]]', 'recv abort'])
  })

  test('dispose() aborts the run and waits for it to settle', async () => {
    const started = await startRun(mount(base).provider, request(freshSignal(), '[[slow]]'))
    setTimeout(() => { void started.dispose() }, 300)
    const result = await within(started.result, 15000)
    assert.equal(result.stopReason, 'aborted')
    await started.dispose()
  })
})

describe('pi-side failures', () => {
  test('a failed run ends as an error carrying the text produced before it', async () => {
    const result = await run(base, freshSignal(), '[[partial]][[error]]')
    assert.equal(result.stopReason, 'error')
    assert.equal(result.diagnostic, 'subagent-pi: pi run failed: provider unavailable (429)')
    assert.equal(textOf(result), 'earlier step')
  })

  test('a failure without an error message still reads as an error', async () => {
    const result = await run(base, freshSignal(), '[[error]][[message]][[/message]]')
    assert.equal(result.stopReason, 'error')
    assert.equal(result.diagnostic, 'subagent-pi: pi run failed: pi reported stopReason "error"')
  })

  test('a failed attempt that pi retries is awaited, not reported', async () => {
    const result = await run(base, freshSignal(), '[[error]][[retry]][[reply]]recovered answer[[/reply]]')
    assert.equal(result.stopReason, 'completed')
    assert.equal(textOf(result), 'recovered answer')
  })

  test('a run pi continues after agent_end (auto-compaction) is awaited to its end', async () => {
    const result = await run(base, freshSignal(), '[[compact]][[reply]]after compaction[[/reply]]')
    assert.equal(result.stopReason, 'completed')
    assert.equal(textOf(result), 'after compaction')
  })

  test('a task an extension command takes fails the run at once instead of waiting it out', async () => {
    const result = await run(base, freshSignal(), '[[handled]]/review everything')
    assert.equal(result.stopReason, 'error')
    assert.equal(result.diagnostic, 'subagent-pi: pi did not start a run for the task (disposition "handled")')
    assert.deepEqual(result.output, [])
  })

  test('a task pi cannot read fails the run with the cause', async () => {
    const result = await run(base, freshSignal(), '[[unparseable]]')
    assert.equal(result.stopReason, 'error')
    assert.match(result.diagnostic ?? '', /pi could not parse a command: .*position 4095.*start it with plain pipes/)
  })

  test('a prompt pi refuses fails the run with the reason', async () => {
    const result = await run(base, freshSignal(), '[[refused]]')
    assert.equal(result.stopReason, 'error')
    assert.equal(result.diagnostic, 'pi prompt failed: Agent is already processing. Specify streamingBehavior to queue the message.')
  })
})

describe('pi without agent_settled (before 0.87)', () => {
  test('a run settles after a short grace instead of being cut at agent_end', async () => {
    const started = Date.now()
    const result = await run(base, freshSignal(), '[[nosettle]]')
    assert.equal(result.stopReason, 'completed')
    assert.equal(textOf(result), 'FAKE RESULT')
    assert.ok(Date.now() - started >= 1500, 'the grace window must have elapsed')
  })

  test('a retried run is still awaited before the grace starts', async () => {
    const result = await run(base, freshSignal(), '[[nosettle]][[retry]][[error]][[reply]]recovered[[/reply]]')
    assert.equal(result.stopReason, 'completed')
    assert.equal(textOf(result), 'recovered')
  })
})

describe('startup failures and diagnostics', () => {
  test('a pi that cannot start fails the run at once with the spawn error', async () => {
    const host = mount({ ...base, piPath: '/nonexistent/pi' })
    const started = Date.now()
    const startedRun = await startRun(host.provider, request(freshSignal()))
    const result = await within(startedRun.result, 15000)

    assert.equal(result.stopReason, 'error')
    assert.match(result.diagnostic ?? '', /spawn \/nonexistent\/pi ENOENT/)
    assert.ok(Date.now() - started < 2000, 'no grace window: there is no process to wait for')
    assert.ok(host.log.includes('info subagent-pi "pi": [pi:error] Error: spawn /nonexistent/pi ENOENT'), host.log.join('\n'))
  })

  test('a child that exits before settling fails the run', async () => {
    const result = await run(base, freshSignal(), '[[exit]]')
    assert.equal(result.stopReason, 'error')
    assert.match(result.diagnostic ?? '', /pi process exited \(code=3 signal=null\)/)
  })

  test("the child's stderr reaches the host log", async () => {
    const host = mount(base)
    const started = await startRun(host.provider, request(freshSignal(), '[[stderr]]'))
    await within(started.result, 15000)
    assert.ok(host.log.includes('info subagent-pi "pi": [pi:stderr] fake pi: something on stderr'), host.log.join('\n'))
  })

  test('a child that exits right after the run settles still reports the run', async () => {
    const result = await run(base, freshSignal(), '[[exit-after]]')
    assert.equal(result.stopReason, 'completed')
    assert.equal(textOf(result), 'FAKE RESULT')
    assert.equal(result.diagnostic, undefined)
  })

  test("an extension's dialog is declined and its notices reach the host log", async () => {
    const host = mount(base)
    const started = await startRun(host.provider, request(freshSignal(), '[[ui]][[reply]]after the dialog[[/reply]]'))
    const result = await within(started.result, 15000)
    assert.equal(result.stopReason, 'completed')
    assert.equal(textOf(result), 'after the dialog')
    assert.ok(host.log.includes('info subagent-pi "pi": [pi:notify] warning: fake extension is done'), host.log.join('\n'))
  })
})

describe('timeouts and structured output', () => {
  test('a run past timeoutMs ends as an error', async () => {
    const result = await run({ ...base, timeoutMs: 300 }, freshSignal(), '[[slow]]')
    assert.equal(result.stopReason, 'error')
    assert.equal(result.diagnostic, 'subagent-pi: timed out after 300ms')
  })

  test('a command pi never answers fails on the command deadline, not the run deadline', async () => {
    process.env.FAKE_PI_STARTUP_MS = '1500'
    try {
      const result = await run({ ...base, commandTimeoutMs: 200, model: 'fake/model' }, freshSignal())
      assert.equal(result.stopReason, 'error')
      assert.equal(result.diagnostic, 'pi did not answer "set_model" within 200ms')
    } finally {
      delete process.env.FAKE_PI_STARTUP_MS
    }
  })

  const schema = { type: 'object', properties: { files: { type: 'array', items: { type: 'string' } } }, required: ['files'] }

  test('a valid structured reply yields SubagentResult.structured', async () => {
    const result = await run(base, freshSignal(), '[[reply]]{"files":["a","b"]}[[/reply]]', { outputSchema: schema })
    assert.equal(result.stopReason, 'completed')
    assert.deepEqual(result.structured, { files: ['a', 'b'] })
  })

  test('an invalid structured reply ends as an error listing the violations', async () => {
    const result = await run(base, freshSignal(), '[[reply]]{"files":1}[[/reply]]', { outputSchema: schema })
    assert.equal(result.stopReason, 'error')
    assert.equal(result.diagnostic, 'structured output rejected: value.files: expected array, got number')
  })
})

describe('transcript mirror', () => {
  test('with mirrorSession the run id is the id of the mirrored child session', async () => {
    const mirror = mirrorServices()
    const host = mount({ ...base, mirrorSession: true }, mirror.services)
    const started = await startRun(host.provider, request(freshSignal(), '[[reply]]mirrored[[/reply]]'))
    const result = await within(started.result, 15000)

    assert.equal(result.stopReason, 'completed')
    assert.deepEqual(mirror.created, [String(started.id)])
    assert.ok(mirror.appended.some((event) => event.type === 'assistant/message'))
    assert.equal(mirror.appended.at(-1)?.type, 'turn/end')
    assert.deepEqual(mirror.state, { announced: true, detached: true, flushed: true, closed: true })
  })
})
