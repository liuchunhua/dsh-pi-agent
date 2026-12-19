import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { removeContainer } from '../src/container.ts'
import { PiRpcClient, type PiEvent, type PiExitInfo, type PiLaunch } from '../src/rpc-client.ts'
import { FAKE_PI, FAKE_RUNTIME, WRAPPING_PI, WRAPPING_PI_NOEOF, fakePi, tempDir, within } from './helpers.ts'

/** A promise that resolves on the first event of one type. */
function nextEvent(client: PiRpcClient, type: string): Promise<void> {
  return new Promise((resolveEvent) => {
    const off = client.onEvent((event) => {
      if (event.type !== type) return
      off()
      resolveEvent()
    })
  })
}

/** Resolves once `condition` holds; rejects if it does not within `ms`. */
async function until(condition: () => boolean, ms: number): Promise<void> {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > ms) throw new Error(`condition did not hold within ${ms}ms`)
    await new Promise((resolve) => setTimeout(resolve, 20))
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

test('spawns `pi --mode rpc --no-session` with the extra args, in the given cwd', async () => {
  const mark = fakePi.mark()
  const client = new PiRpcClient({ piPath: FAKE_PI, cwd: '.', extraArgs: ['--no-context-files'] })
  await client.prompt('[[reply]]ok[[/reply]]')
  await client.shutdown()

  assert.deepEqual(fakePi.since(mark), ['args --mode rpc --no-session --no-context-files', 'recv prompt [[reply]][[/reply]]'])
  assert.equal(client.cwd, resolve('.'))
})

test('answers `prompt` on acceptance, with what it did with it, and streams the run as events', async () => {
  const client = new PiRpcClient({ piPath: FAKE_PI, cwd: '.' })
  const events: string[] = []
  client.onEvent((event) => { events.push(event.type) })
  const settled = nextEvent(client, 'agent_settled')

  const response = await client.send<{ disposition: string }>({ type: 'prompt', message: 'hello' })
  assert.deepEqual(response, { id: 'cmd-1', type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } })
  assert.deepEqual(events, [])

  await settled
  await client.shutdown()
  assert.deepEqual(events, ['agent_start', 'message_start', 'message_update', 'message_end', 'turn_end', 'agent_end', 'agent_settled'])
})

test('exposes a failed command through its response', async () => {
  const client = new PiRpcClient({ piPath: FAKE_PI, cwd: '.' })
  const response = await client.send({ type: 'set_model', provider: 'fake', modelId: 'unknown' })
  await client.shutdown()

  if (response.success) throw new Error('set_model should have failed')
  assert.equal(response.error, 'Model not found: fake/unknown')
})

test('rejects a pending command when the child exits before answering, and later ones with the same cause', async () => {
  const client = new PiRpcClient({ piPath: FAKE_PI, cwd: '.' })

  await assert.rejects(client.prompt('[[exit]]'), /pi process exited \(code=3 signal=null\)/)
  assert.equal(client.running, false)
  // Nothing is written to a child that is gone: the command fails at once, and says why.
  await assert.rejects(client.send({ type: 'abort' }), /pi process exited \(code=3 signal=null\)/)
  await client.shutdown()
})

test('rejects pending commands with the spawn error when pi cannot start', async () => {
  const exits: PiExitInfo[] = []
  const client = new PiRpcClient({ piPath: '/nonexistent/pi', cwd: '.' })
  client.onExit((info) => { exits.push(info) })

  await assert.rejects(client.prompt('hi'), /spawn \/nonexistent\/pi ENOENT/)
  assert.deepEqual(exits, [{ code: null, signal: null }])
  assert.equal(client.running, false)
  await assert.rejects(client.send({ type: 'abort' }), /spawn \/nonexistent\/pi ENOENT/)
  // No process to wait for: the grace window must not run.
  await within(client.shutdown(), 500)
})

test('sends stderr and lifecycle to `report`, and only the trace to `logger`', async () => {
  const report: string[] = []
  const trace: string[] = []
  const client = new PiRpcClient({
    piPath: FAKE_PI,
    cwd: '.',
    report: (line) => { report.push(line) },
    logger: (line) => { trace.push(line) },
  })
  await client.prompt('[[stderr]]')
  await nextEvent(client, 'agent_settled')
  await client.shutdown()

  assert.ok(report.includes('[pi:stderr] fake pi: something on stderr'))
  assert.ok(report.some((line) => line.startsWith('[pi:exit]')), report.join('\n'))
  assert.ok(!report.some((line) => line.startsWith('[pi:cmd]') || line.startsWith('[pi:event]')))
  assert.ok(trace.some((line) => line.startsWith('[pi:cmd] {"type":"prompt"')))
  assert.ok(trace.includes('[pi:event] agent_start'))
  // The trace carries the lifecycle lines as well.
  assert.ok(trace.some((line) => line.startsWith('[pi:exit]')))
})

test('shutdown stops the child once; later calls await the same teardown', async () => {
  const exits: PiExitInfo[] = []
  const client = new PiRpcClient({ piPath: FAKE_PI, cwd: '.' })
  client.onExit((info) => { exits.push(info) })

  const first = client.shutdown()
  assert.equal(client.shutdown(), first)
  await within(first, 5000)
  // How it left depends on how far it had booted: a pi still starting up dies
  // by the signal, one already running leaves with 143 (or 0, had it acted on
  // the end of its stdin first).
  assert.equal(exits.length, 1)
  assert.equal(client.running, false)

  const started = Date.now()
  await client.shutdown()
  assert.ok(Date.now() - started < 200)
  assert.equal(exits.length, 1)
})

test('reports a prompt an extension command took as `handled`', async () => {
  const client = new PiRpcClient({ piPath: FAKE_PI, cwd: '.' })
  assert.equal(await client.prompt('[[handled]]/review the code'), 'handled')
  await client.shutdown()
})

test('fails the prompt when pi refuses it', async () => {
  const client = new PiRpcClient({ piPath: FAKE_PI, cwd: '.' })
  await assert.rejects(client.prompt('[[refused]]'), /pi prompt failed: Agent is already processing/)
  await client.shutdown()
})

test('declines an extension dialog instead of leaving the run held by it, and reports notices', async () => {
  const mark = fakePi.mark()
  const report: string[] = []
  const client = new PiRpcClient({ piPath: FAKE_PI, cwd: '.', report: (line) => { report.push(line) } })
  const settled = nextEvent(client, 'agent_settled')

  assert.equal(await client.prompt('[[ui]]'), 'started')
  await within(settled, 5000)
  await client.shutdown()

  assert.match(
    fakePi.since(mark).join('\n'),
    /recv extension_ui_response \{"type":"extension_ui_response","id":"[^"]+","cancelled":true\}/,
  )
  assert.ok(report.includes('[pi:notify] warning: fake extension is done'), report.join('\n'))
})

test('fails the waiting command when pi could not parse it, instead of leaving it pending', async () => {
  const report: string[] = []
  const client = new PiRpcClient({ piPath: FAKE_PI, cwd: '.', report: (line) => { report.push(line) } })

  // Pi answers without an id here: the line it got was cut at 4095 bytes, the way a tty cuts long input.
  await assert.rejects(
    client.prompt('[[unparseable]]'),
    /pi could not parse a command: .*Unterminated string in JSON at position 4095.*start it with plain pipes/,
  )
  assert.ok(report.some((line) => line.startsWith('[pi:unreadable-command]')), report.join('\n'))
  await client.shutdown()
})

test('gives up on a command pi never answers, and reports the answer when it does come', async () => {
  process.env.FAKE_PI_ANSWER_MS = '400'
  try {
    const report: string[] = []
    const client = new PiRpcClient({ piPath: FAKE_PI, cwd: '.', responseTimeoutMs: 100, report: (line) => { report.push(line) } })

    await assert.rejects(client.prompt('hello'), /pi did not answer "prompt" within 100ms/)
    // The late answer belongs to no command any more: it is reported, not thrown.
    await until(() => report.some((line) => line.startsWith('[pi:unmatched-response]')), 2000)
    await client.shutdown()
  } finally {
    delete process.env.FAKE_PI_ANSWER_MS
  }
})

test('a write to a child whose input is already shut fails the command and does not crash the host', async () => {
  const client = new PiRpcClient({ piPath: FAKE_PI, cwd: '.' })
  try {
    const closed = nextEvent(client, 'fake_stdin_closed')
    assert.equal(await client.prompt('[[close-stdin]]'), 'started')
    await within(closed, 5000)

    await assert.rejects(client.send({ type: 'abort' }), /write EPIPE|stdin is closed/)
    assert.equal(client.running, true, 'the child itself is still up')
  } finally {
    // A failed assertion must not leave the child holding this process open.
    await client.shutdown()
  }
  assert.equal(client.running, false)
})

test('frames stdout strictly: U+2028/U+2029 stay inside their record, and a CRLF line split over two chunks is one record', async () => {
  const client = new PiRpcClient({ piPath: FAKE_PI, cwd: '.' })
  const events: PiEvent[] = []
  client.onEvent((event) => { events.push(event) })
  await client.prompt('[[unicode]]')
  await nextEvent(client, 'agent_settled')
  await client.shutdown()

  assert.deepEqual(
    events.map((event) => event.type),
    ['agent_start', 'message_start', 'message_update', 'message_end', 'turn_end', 'agent_end', 'agent_settled'],
  )
  const message = events.find((event) => event.type === 'message_end')?.message as { content: { text: string }[] }
  assert.equal(message.content[0]?.text, 'line one\u2028line two\u2029line three')
})

test('delivers the last lines a child wrote before its exit is reported', async () => {
  const client = new PiRpcClient({ piPath: FAKE_PI, cwd: '.' })
  const order: string[] = []
  client.onEvent((event) => { order.push(event.type) })
  client.onExit(() => { order.push('exit') })

  await client.prompt('[[exit-after]]')
  await until(() => order.includes('exit'), 5000)
  assert.deepEqual(order, ['agent_start', 'message_start', 'message_update', 'message_end', 'turn_end', 'agent_end', 'agent_settled', 'exit'])
})

/** Start pi through `launcher`, a run in flight, and stop it: the process really running pi must be gone. */
async function assertTeardownReachesPi(launcher: string): Promise<void> {
  const pidFile = join(tempDir('dsh-pi-agent-wrapper-'), 'pid')
  process.env.FAKE_PI_PIDFILE = pidFile
  try {
    const client = new PiRpcClient({ piPath: launcher, cwd: '.' })
    // A run in flight keeps pi up until the client stops it.
    assert.equal(await client.prompt('[[slow]]'), 'started')
    const pid = Number(readFileSync(pidFile, 'utf8'))

    await within(client.shutdown(), 5000)
    // The wrapper is gone — and so is the process that was really running pi.
    await until(() => !alive(pid), 2000)
    assert.equal(alive(pid), false)
  } finally {
    delete process.env.FAKE_PI_PIDFILE
  }
}

test('shutdown reaches pi behind a wrapper script that does not pass the signal on', { skip: process.platform === 'win32' }, async () => {
  // The wrapper dies on the signal while pi lives on: pi leaves on the end
  // of its stdin instead.
  await assertTeardownReachesPi(WRAPPING_PI)
})

test('shutdown reaches pi behind a wrapper that swallows the end of stdin as well', { skip: process.platform === 'win32' }, async () => {
  // Neither the signal nor the end of stdin gets through to pi here, which
  // is how a container run with a tty behaves: only a signal to the whole
  // process group reaches it.
  await assertTeardownReachesPi(WRAPPING_PI_NOEOF)
})

test('starts pi through a given launch instead of piPath, with the variables it adds to the environment', async () => {
  process.env.FAKE_PI_ENV_PROBE = 'FAKE_LAUNCH_PROBE'
  try {
    const mark = fakePi.mark()
    const client = new PiRpcClient({
      cwd: '.',
      launch: {
        command: process.execPath,
        args: [FAKE_PI, '--mode', 'rpc', '--no-session', '--no-context-files'],
        env: { FAKE_LAUNCH_PROBE: 'from-the-launch' },
      },
    })
    const settled = nextEvent(client, 'agent_settled')
    assert.equal(await client.prompt('hello'), 'started')
    await within(settled, 5000)
    await client.shutdown()

    assert.deepEqual(fakePi.since(mark), [
      'args --mode rpc --no-session --no-context-files',
      'env from-the-launch',
      'recv prompt ',
    ])
  } finally {
    delete process.env.FAKE_PI_ENV_PROBE
  }
})

/**
 * Start the fake pi as the fake runtime's "container": in a process group of
 * its own, wedged, outliving the end of its stdin and SIGTERM — the way a
 * container outlives the runtime whose death a SIGKILL is.
 */
async function startContainer(launch: Partial<PiLaunch>): Promise<{ client: PiRpcClient; pid: number; pidFile: string }> {
  const pidFile = join(tempDir('dsh-pi-agent-container-'), 'pid')
  process.env.FAKE_RUNTIME_DETACHED = '1'
  process.env.FAKE_PI_PIDFILE = pidFile
  const client = new PiRpcClient({
    cwd: '.',
    launch: { command: FAKE_RUNTIME, args: ['run', '--rm', '-i', 'fake-image', '--mode', 'rpc', '--no-session'], ...launch },
  })
  const started = nextEvent(client, 'agent_start')
  assert.equal(await client.prompt('[[wedged]]'), 'started')
  await within(started, 5000)
  const pid = Number(readFileSync(pidFile, 'utf8'))
  assert.equal(alive(pid), true)
  return { client, pid, pidFile }
}

/** Stop whatever the last `startContainer` left, so a failed assertion cannot hang this process. */
async function stopContainer(pidFile: string): Promise<void> {
  delete process.env.FAKE_RUNTIME_DETACHED
  delete process.env.FAKE_PI_PIDFILE
  try {
    process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL')
  } catch {
    // already gone
  }
  rmSync(pidFile, { force: true })
}

test('a SIGKILL stops the runtime but not what it started', { skip: process.platform === 'win32' }, async () => {
  const { client, pid, pidFile } = await startContainer({})
  try {
    await within(client.shutdown(200), 8000)
    assert.equal(client.running, false)
    // The container goes on running: nobody removed it.
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(alive(pid), true)
  } finally {
    await stopContainer(pidFile)
  }
})

test('after the SIGKILL, hands what is left to the launch to remove', { skip: process.platform === 'win32' }, async () => {
  const { client, pid, pidFile } = await startContainer({ afterKill: async () => { await removeContainer(FAKE_RUNTIME, 'dsh-pi-test') } })
  try {
    await within(client.shutdown(200), 8000)
    assert.equal(client.running, false)
    // Gone because the launch removed it — and only then.
    await until(() => !alive(pid), 2000)
    assert.equal(alive(pid), false)
  } finally {
    await stopContainer(pidFile)
  }
})
