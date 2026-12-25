import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { ResolvedSubagentStartRequest, SubagentResult } from '@deepseek-ai/dsh-subagent'
import type { Config } from '../src/subagent.ts'
import { CHILD_CWD, FAKE_PI, FAKE_RUNTIME, type Host, fakePi, freshSignal, mirrorServices, mount, request, runtimeRun, startRun, tempDir, textOf, within } from './helpers.ts'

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

describe('agentOptions pi cannot honour', () => {
  test('maxTokens is refused before any child process starts', async () => {
    const mark = fakePi.mark()
    await assert.rejects(
      startRun(mount(base).provider, request(freshSignal(), 'do the task', {
        agentOptions: { provider: 'fake', model: 'm', maxTokens: 8192 },
      })),
      /subagent-pi: request\.agentOptions\.maxTokens is not supported: Pi RPC 1\.11\.0 has no maxTokens command or CLI option/,
    )
    // Nothing reached the fake pi: no child was spawned at all.
    assert.deepEqual(fakePi.since(mark), [])
  })

  test('maxTokens is refused before the mirror opens a session', async () => {
    const mirror = mirrorServices()
    await assert.rejects(
      startRun(mount({ ...base, mirrorSession: true }, mirror.services).provider, request(freshSignal(), 'do the task', {
        agentOptions: { maxTokens: 1 },
      })),
      /subagent-pi: request\.agentOptions\.maxTokens is not supported/,
    )
    assert.deepEqual(mirror.created, [])
  })

  test('agentOptions without maxTokens still routes the model', async () => {
    const mark = fakePi.mark()
    await run(base, freshSignal(), 'do the task', { agentOptions: { provider: 'fake', model: 'm', maxTokens: undefined } })
    assert.deepEqual(fakePi.since(mark).slice(1), ['recv set_model fake/m', 'recv prompt '])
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

describe('diagnostics are byte-truncated without splitting characters', () => {
  /** The diagnostic of a failing run whose pi error text is `text`. */
  const failingDiagnostic = async (text: string): Promise<string> => {
    const result = await run(base, freshSignal(), `[[error]][[message]]${text}[[/message]]`)
    assert.equal(result.stopReason, 'error')
    return result.diagnostic ?? ''
  }

  test('a long CJK diagnostic is cut at the byte limit, whole characters only', async () => {
    const text = '错误'.repeat(3000) // 18000 bytes: far past the limit
    const diagnostic = await failingDiagnostic(text)
    const full = `subagent-pi: pi run failed: ${text}`

    assert.ok(Buffer.byteLength(diagnostic, 'utf8') <= 4096, 'the diagnostic never exceeds 4096 bytes')
    assert.ok(Buffer.byteLength(diagnostic, 'utf8') > 4096 - 3, 'the cut lands at the byte limit, not early')
    assert.ok(full.startsWith(diagnostic), 'truncation only cuts the tail')
    assert.ok(!diagnostic.includes('\uFFFD'), 'no replacement character')
  })

  test('an emoji diagnostic keeps surrogate pairs whole', async () => {
    const text = '😀'.repeat(1500) // 6000 bytes
    const diagnostic = await failingDiagnostic(text)
    const full = `subagent-pi: pi run failed: ${text}`

    assert.ok(Buffer.byteLength(diagnostic, 'utf8') <= 4096)
    assert.ok(Buffer.byteLength(diagnostic, 'utf8') > 4096 - 4)
    assert.ok(full.startsWith(diagnostic))
    assert.ok(!diagnostic.includes('\uFFFD'))
    // No lone surrogate survives the cut: a whole pair iterates as one two-unit
    // character, a split one as a single unit.
    assert.ok(![...diagnostic].some((ch) => ch.length === 1 && ch >= '\uD800' && ch <= '\uDFFF'))
  })

  test('a diagnostic of exactly 4096 bytes passes whole', async () => {
    const text = 'a'.repeat(4096 - 'subagent-pi: pi run failed: '.length)
    const diagnostic = await failingDiagnostic(text)

    assert.equal(diagnostic, `subagent-pi: pi run failed: ${text}`)
    assert.equal(Buffer.byteLength(diagnostic, 'utf8'), 4096)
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

describe('timeouts', () => {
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
    // The mirror has no Agent, so it must tell the Session API itself when the run is live.
    assert.deepEqual(mirror.running, [[String(started.id), true], [String(started.id), false]])
  })
})

/** Container mode on the fake runtime; nothing of the host's pi credentials is mounted unless a test asks. */
const container: Config = {
  providerName: 'pi',
  mirrorSession: false,
  timeoutMs: 20000,
  container: { image: 'fake-image', runtime: FAKE_RUNTIME, agentDir: false },
}

/** Resolves once `condition` holds; rejects if it does not within `ms`. */
async function until(condition: () => boolean, ms: number): Promise<void> {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > ms) throw new Error(`condition did not hold within ${ms}ms`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('container mode', () => {
  test('starts pi through the runtime, with the working directory mounted at its own path', async () => {
    const host = mount(container)
    const mark = fakePi.mark()
    const started = await startRun(host.provider, request(freshSignal(), '[[reply]]in a container[[/reply]]'))
    const result = await within(started.result, 15000)
    const lines = fakePi.since(mark)

    assert.equal(result.stopReason, 'completed')
    assert.equal(textOf(result), 'in a container')
    const run = runtimeRun(lines)
    assert.equal(run.image, 'fake-image')
    assert.deepEqual(run.command, ['--mode', 'rpc', '--no-session'])
    assert.deepEqual(run.options.slice(0, 4), ['--rm', '-i', '--pull', 'never'])
    assert.ok(run.options.includes(`${CHILD_CWD}:${CHILD_CWD}`), lines.join('\n'))
    assert.deepEqual(run.options.slice(-2), ['-w', CHILD_CWD])
    // The whole command line is in the host log before anything is asked of pi.
    assert.ok(
      host.log.some(line => line.startsWith('info subagent-pi "pi": [pi:container] ') && line.includes(`${FAKE_RUNTIME} run --rm -i --pull never --name dsh-pi-`)),
      host.log.join('\n'),
    )
  })

  test('starts in the request’s cwd when it differs from the parent header’s', async () => {
    // DSH 0.4 resolves the child directory on the request; the parent session's
    // header must not stand in for it. The mount is the observable: the run's
    // own directory is the one mounted and worked in.
    const own = tempDir('dsh-pi-agent-cwd-')
    const host = mount(container)
    const mark = fakePi.mark()
    const started = await startRun(host.provider, request(freshSignal(), '[[reply]]elsewhere[[/reply]]', { cwd: own }))
    const result = await within(started.result, 15000)
    const lines = fakePi.since(mark)

    assert.equal(result.stopReason, 'completed')
    const run = runtimeRun(lines)
    assert.ok(run.options.includes(`${own}:${own}`), lines.join('\n'))
    assert.ok(!run.options.includes(`${CHILD_CWD}:${CHILD_CWD}`), 'the parent header’s directory must not be used')
    assert.deepEqual(run.options.slice(-2), ['-w', own])
  })

  test('an image that is not stored fails the run before anything is started', async () => {
    process.env.FAKE_RUNTIME_IMAGE_MISSING = '1'
    try {
      const mark = fakePi.mark()
      const result = await run(container, freshSignal())
      assert.equal(result.stopReason, 'error')
      assert.equal(result.diagnostic, 'subagent-pi: container.image "fake-image" cannot be used: Error: No such image: fake-image')
      assert.deepEqual(fakePi.since(mark), ['runtime image inspect fake-image'])
    } finally {
      delete process.env.FAKE_RUNTIME_IMAGE_MISSING
    }
  })

  test('a container that cannot start fails the run, and the runtime’s stderr reaches the host log', async () => {
    process.env.FAKE_RUNTIME_EXIT = '125'
    try {
      const host = mount(container)
      const started = await startRun(host.provider, request(freshSignal()))
      const result = await within(started.result, 15000)
      assert.equal(result.stopReason, 'error')
      assert.equal(result.diagnostic, 'subagent-pi: container exited before pi answered (code=125 signal=null); its stderr is in the host log')
      assert.ok(host.log.includes('info subagent-pi "pi": [pi:stderr] Error: fake runtime could not start the container'), host.log.join('\n'))
    } finally {
      delete process.env.FAKE_RUNTIME_EXIT
    }
  })

  test('a working directory that is not on the host fails the run before anything is started', async () => {
    const missing = join(tmpdir(), 'dsh-pi-agent-no-such-directory')
    const mark = fakePi.mark()
    const result = await run({ ...container, cwd: missing }, freshSignal())
    assert.equal(result.stopReason, 'error')
    assert.equal(result.diagnostic, `subagent-pi: cwd "${missing}" is not a directory on the host`)
    assert.deepEqual(fakePi.since(mark), [])
  })

  test('a wedged container is removed once the teardown reaches SIGKILL', { skip: process.platform === 'win32' }, async () => {
    const pidFile = join(tempDir('dsh-pi-agent-wedged-'), 'pid')
    process.env.FAKE_RUNTIME_DETACHED = '1'
    process.env.FAKE_PI_PIDFILE = pidFile
    try {
      const mark = fakePi.mark()
      const host = mount({ ...container, timeoutMs: 300 })
      const started = await startRun(host.provider, request(freshSignal(), '[[wedged]]'))
      // The pid is read while the run is still going: removing the container removes the file with it.
      await until(() => existsSync(pidFile), 5000)
      const pid = Number(readFileSync(pidFile, 'utf8'))
      const result = await within(started.result, 15000)

      assert.equal(result.stopReason, 'error')
      assert.equal(result.diagnostic, 'subagent-pi: timed out after 300ms')
      // `abort` and then the whole escalation were tried on it; the container goes because the launch removes it.
      const lines = fakePi.since(mark)
      assert.ok(lines.includes('recv abort'), lines.join('\n'))
      assert.ok(lines.some(line => /^runtime rm -f dsh-pi-[0-9a-f]{12}$/.test(line)), lines.join('\n'))
      // Killed, and then gone — it is a zombie until whichever process inherited it reaps it.
      await until(() => !alive(pid), 2000)
      assert.ok(!host.log.some(line => line.includes('may still be running')), host.log.join('\n'))
    } finally {
      delete process.env.FAKE_RUNTIME_DETACHED
      delete process.env.FAKE_PI_PIDFILE
      try {
        process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL')
      } catch {
        // already gone
      }
      rmSync(pidFile, { force: true })
    }
  })
})

describe('profiles', () => {
  test('are the model’s to pick only where profiles are configured', () => {
    assert.equal(mount(container).provider.capabilities.agentPreset, false)
    assert.equal(mount({ ...container, profiles: {} }).provider.capabilities.agentPreset, false)
    assert.equal(mount({ ...container, profiles: { tools: {} } }).provider.capabilities.agentPreset, true)
  })

  test('runs the profile the call names: its image, its added mounts', async () => {
    const extra = mkdtempSync(join(tmpdir(), 'dsh-pi-agent-extra-'))
    // The fake runtime finds the image on its command line by name.
    process.env.FAKE_RUNTIME_IMAGE = 'fake-image-tools'
    try {
      const host = mount({
        ...container,
        profiles: { tools: { container: { image: 'fake-image-tools', mounts: [`${extra}:/data:ro`] } } },
      })
      const mark = fakePi.mark()
      const started = await startRun(host.provider, request(freshSignal(), '[[reply]]with tools[[/reply]]', { agentPreset: 'tools' }))
      const result = await within(started.result, 15000)

      assert.equal(textOf(result), 'with tools')
      const run = runtimeRun(fakePi.since(mark))
      assert.equal(run.image, 'fake-image-tools')
      assert.ok(run.options.includes(`${extra}:/data:ro`))
      assert.ok(run.options.includes(`${CHILD_CWD}:${CHILD_CWD}`), 'the working directory is still mounted')
    } finally {
      delete process.env.FAKE_RUNTIME_IMAGE
      rmSync(extra, { recursive: true, force: true })
    }
  })

  test('a call naming no profile runs on the base settings', async () => {
    const host = mount({ ...container, profiles: { tools: { container: { image: 'fake-image-tools' } } } })
    const mark = fakePi.mark()
    const result = await (async () => {
      const started = await startRun(host.provider, request(freshSignal()))
      return within(started.result, 15000)
    })()
    assert.equal(result.stopReason, 'completed')
    assert.equal(runtimeRun(fakePi.since(mark)).image, 'fake-image')
  })

  test('a start naming a profile that does not exist is refused', async () => {
    const host = mount({ ...container, profiles: { tools: {} } })
    await assert.rejects(
      startRun(host.provider, request(freshSignal(), 'do the task', { agentPreset: 'nope' })),
      /subagent-pi: unknown profile "nope"/,
    )
    // Not one that only looks like a key of the object.
    await assert.rejects(
      startRun(host.provider, request(freshSignal(), 'do the task', { agentPreset: 'constructor' })),
      /subagent-pi: unknown profile "constructor"/,
    )
  })
})

describe('model parameters', () => {
  /** What the fake pi gets for one run on `route` at `level`: the model, the level, its readback, the prompt. */
  const commandsFor = (route: string, level: string): string[] => [
    `recv set_model ${route}`,
    `recv set_thinking_level ${level}`,
    // Read back, unless the level was `off`: no model clamps that.
    ...(level === 'off' ? [] : ['recv get_state']),
    'recv prompt ',
  ]

  test("applies the profile's model and thinking level before the prompt", async () => {
    const host = mount({ ...base, profiles: { deep: { model: 'fake/qwen-max', thinkingLevel: 'high' } } })
    const mark = fakePi.mark()
    const started = await startRun(host.provider, request(freshSignal(), 'do the task', { agentPreset: 'deep' }))
    await within(started.result, 15000)
    assert.deepEqual(fakePi.since(mark), ['args --mode rpc --no-session', ...commandsFor('fake/qwen-max', 'high')])
    assert.ok(!host.log.some(line => line.includes('thinking level')), host.log.join('\n'))
  })

  test('a model the call names itself wins over the profile’s, and so does its reasoning effort', async () => {
    const host = mount({ ...base, model: 'fake/configured', profiles: { deep: { model: 'fake/profile', thinkingLevel: 'high' } } })
    const mark = fakePi.mark()
    const started = await startRun(host.provider, request(freshSignal(), 'do the task', {
      agentPreset: 'deep',
      agentOptions: { provider: 'fake', model: 'chosen', reasoningEffort: 'minimal' },
    }))
    await within(started.result, 15000)
    assert.deepEqual(fakePi.since(mark).slice(1), commandsFor('fake/chosen', 'minimal'))
  })

  test('maps reasoning efforts to pi thinking levels', async () => {
    for (const [effort, level] of [['none', 'off'], ['low', 'low'], ['xhigh', 'xhigh'], ['max', 'max']] as const) {
      const mark = fakePi.mark()
      await run(base, freshSignal(), 'do the task', { agentOptions: { provider: 'fake', model: 'm', reasoningEffort: effort } })
      assert.deepEqual(fakePi.since(mark).slice(1), commandsFor('fake/m', level), effort)
    }
  })

  test('a reasoning effort pi has no level for is reported, and the next one in line applies', async () => {
    const host = mount({ ...base, thinkingLevel: 'medium' })
    const mark = fakePi.mark()
    const started = await startRun(host.provider, request(freshSignal(), 'do the task', {
      agentOptions: { provider: 'fake', model: 'm', reasoningEffort: 'ultra' },
    }))
    await within(started.result, 15000)
    assert.deepEqual(fakePi.since(mark).slice(1), commandsFor('fake/m', 'medium'))
    assert.ok(host.log.some(line => line.includes('reasoning effort "ultra" names no pi thinking level')), host.log.join('\n'))
  })

  test('a configured thinking level applies to every run, after the model', async () => {
    const mark = fakePi.mark()
    await run({ ...base, thinkingLevel: 'low', model: 'fake/model' }, freshSignal())
    assert.deepEqual(fakePi.since(mark).slice(1), commandsFor('fake/model', 'low'))
  })

  test('no thinking level is sent where none is named', async () => {
    const mark = fakePi.mark()
    await run(base, freshSignal(), 'do the task', { agentOptions: { provider: 'fake', model: 'm' } })
    assert.deepEqual(fakePi.since(mark).slice(1), ['recv set_model fake/m', 'recv prompt '])
  })

  /** Run once on a provider of its own and settle its result, with the host log to read. */
  const runOn = async (config: Config): Promise<{ host: Host; result: SubagentResult }> => {
    const host = mount(config)
    const started = await startRun(host.provider, request(freshSignal()))
    return { host, result: await within(started.result, 15000) }
  }

  test('a level pi clamps away for the model is reported: pi answers success to a level it does not apply', async () => {
    // A model defined with reasoning off has `off` only; pi sets that, and says nothing.
    process.env.FAKE_PI_MAX_THINKING = 'off'
    try {
      const mark = fakePi.mark()
      const { host, result } = await runOn({ ...base, model: 'fake/plain', thinkingLevel: 'high' })
      // The run itself is unaffected.
      assert.equal(result.stopReason, 'completed')
      assert.deepEqual(fakePi.since(mark), ['args --mode rpc --no-session', ...commandsFor('fake/plain', 'high')])
      assert.ok(host.log.some(line => line.includes('thinking level "high" was asked for, but pi set "off" for fake/plain')), host.log.join('\n'))
    } finally {
      delete process.env.FAKE_PI_MAX_THINKING
    }
  })

  test('a model with levels of its own takes the nearest one it has, which is reported the same way', async () => {
    process.env.FAKE_PI_MAX_THINKING = 'high'
    try {
      const { host, result } = await runOn({ ...base, model: 'fake/small', thinkingLevel: 'xhigh' })
      assert.equal(result.stopReason, 'completed')
      assert.ok(host.log.some(line => line.includes('thinking level "xhigh" was asked for, but pi set "high" for fake/small')), host.log.join('\n'))
    } finally {
      delete process.env.FAKE_PI_MAX_THINKING
    }
  })

  test('`off` is not read back: no model clamps it', async () => {
    const mark = fakePi.mark()
    await run({ ...base, thinkingLevel: 'off' }, freshSignal())
    assert.deepEqual(fakePi.since(mark).slice(1), ['recv set_thinking_level off', 'recv prompt '])
  })
})

describe('config validation of the new settings', () => {
  test('rejects a thinking level that is not one of pi’s', () => {
    assert.throws(() => mount({ ...base, thinkingLevel: 'very' }), /subagent-pi: thinkingLevel is "very", which is not a pi thinking level/)
    assert.throws(() => mount({ ...base, profiles: { deep: { thinkingLevel: 'MAX' } } }), /profiles\.deep\.thinkingLevel is "MAX"/)
  })

  test('rejects a profile whose model is not a provider/model route', () => {
    assert.throws(() => mount({ ...base, profiles: { fast: { model: 'qwen' } } }), /subagent-pi: profiles\.fast\.model is "qwen", which is not a provider\/model route/)
  })

  test('rejects container settings in a profile where no container is configured', () => {
    assert.throws(() => mount({ ...base, profiles: { tools: { container: { image: 'x' } } } }), /profiles\.tools\.container is set, but container is not configured/)
  })

  test('rejects a profile’s container settings no run could use', () => {
    assert.throws(
      () => mount({ ...container, profiles: { tools: { container: { pull: 'if-needed' } } } } as unknown as Config),
      /subagent-pi: profiles\.tools\.container\.pull must be one of never, missing, always/,
    )
    assert.throws(
      () => mount({ ...container, profiles: { tools: { container: { mounts: ['relative:/data'] } } } }),
      /profiles\.tools\.container\.mounts\[0\] has a relative host path/,
    )
  })

  test('rejects a container config without a usable runtime at load', () => {
    assert.throws(() => mount({ ...container, container: { image: 'fake-image', runtime: '/nonexistent/podman' } }), /container\.runtime "\/nonexistent\/podman" was not found/)
  })
})
