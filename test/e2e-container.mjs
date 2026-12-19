// End-to-end against the REAL runtime: podman + a pi image, started by the
// plugin itself (container mode, a profile, and the SIGKILL fallback).
// Not part of `npm test` (needs podman + the image); run manually:
//   node test/e2e-container.mjs [image]        (default: localhost/pi:1.10.0)
//   PI_E2E_PROFILE_IMAGE=<image> picks the image the profile switches to
//   (default: localhost/pi:latest)
//   PI_E2E_PARTS=1,2,3 picks which parts run (default: all)
//
// The first run sends one real prompt to whichever model pi defaults to; the
// others never reach a model.
//
// The host's pi files are mounted by default, but a key pi reads from its
// environment has to be passed: name the file with PI_E2E_ENV_FILE.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionId } from '@deepseek-ai/dsh-session'
import { containerLaunch } from '../dist/container.js'
import { PiRpcClient } from '../dist/rpc-client.js'
import { apply } from '../dist/subagent.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const image = process.argv[2] ?? 'localhost/pi:1.10.0'
const envFile = process.env.PI_E2E_ENV_FILE
const container = {
  image, runtime: 'podman', network: 'host', shmSize: '1g', memory: '6g',
  ...envFile === undefined ? {} : { envFile: [envFile] },
}
const label = 'dsh-pi-agent=pi'
let failures = 0
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures++
}
const wanted = new Set((process.env.PI_E2E_PARTS ?? '1,2,3').split(','))
const part = (n) => { if (wanted.has(String(n))) return true; console.log(`=== ${n}. skipped`); return false }
const containersLeft = () => execFileSync('podman', ['ps', '-aq', '--filter', `label=${label}`], { encoding: 'utf8' }).trim()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/**
 * Wait out the runtime's own `--rm`: it removes a container a moment after the
 * process in it exits, so one looked for at once may still be listed. What is
 * left once `ms` has passed — empty when nothing is.
 */
async function containersRemoved(ms = 10000) {
  const deadline = Date.now() + ms
  for (;;) {
    const left = containersLeft()
    if (left === '' || Date.now() > deadline) return left
    await sleep(100)
  }
}
const noneLeft = async () => check(await containersRemoved() === '', 'no container is left behind')
const textOf = (result) => result.output.map((block) => (block.type === 'text' ? block.text : '')).join('')

/** Mount the provider on a bare `ctx` and return it with its host log, each line with the ms passed since mounting. */
function mount(config) {
  const mounted = Date.now()
  const log = []
  let registered
  // A teardown that grows slow shows here: the ms from one line to the next are what each step took.
  const note = (level) => (line) => { log.push({ ms: Date.now() - mounted, line: `${level} ${line}` }) }
  const ctx = {
    logger: { info: note('info'), warn: note('warn'), error: note('error') },
    subagents: { registerProvider: (provider) => { registered = provider } },
  }
  apply(ctx, config)
  if (registered === undefined) throw new Error('no provider registered')
  return { provider: registered, log }
}
/** Print the host log, a line cut short where it is the container's command line. */
const showLog = (log) => {
  for (const { ms, line } of log) console.log(`   ${String(ms).padStart(7)} ms  ${line.slice(0, 220)}`)
}

if (part(1)) {
console.log(`=== 1. a real run in ${image}, working directory mounted at its own path, pi credentials from the host`)
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-pi-e2e-'))
  writeFileSync(join(cwd, 'hello.txt'), 'container-mount-ok\n')
  const { provider, log } = mount({ providerName: 'pi', mirrorSession: false, timeoutMs: 300000, container, thinkingLevel: 'high' })
  const started = Date.now()
  const run = await provider.start({
    cwd,
    prompt: [{ type: 'text', text:
      'Use the bash tool to run exactly this command, then reply with only its raw output, nothing else:\n' +
      'printf \'cwd=%s\\nuser=%s\\nfiles=%s\\ncontent=%s\' "$(pwd)" "$(id -un)" "$(ls -1 | tr \'\\n\' \',\')" "$(cat hello.txt)"' }],
    parent: { session: { id: SessionId('e2e-container-parent'), header: { cwd, delegationDepth: 0 } } },
    signal: new AbortController().signal,
    label: 'e2e-container',
  })
  const result = await run.result
  const text = textOf(result)
  rmSync(cwd, { recursive: true, force: true })
  console.log(`   elapsed_ms: ${Date.now() - started}; stopReason: ${result.stopReason}; diagnostic: ${result.diagnostic ?? '(none)'}`)
  console.log(`   reply: ${JSON.stringify(text.slice(0, 400))}`)
  showLog(log)
  check(result.stopReason === 'completed', 'the run completed')
  check(text.includes(`cwd=${cwd}`), `pi reports the host path of the working directory (${cwd})`)
  check(text.includes('user=root'), 'pi runs as the container user (root), which is this host user under rootless podman')
  check(text.includes('hello.txt') && text.includes('container-mount-ok'), 'a host file in the working directory is readable in the container')
  check(log.some(({ line }) => line.startsWith('info subagent-pi "pi": [pi:container] /') && line.includes(`-v ${cwd}:${cwd} -w ${cwd}`)), 'the host log carries the command line')
  check(log.some(({ line }) => line.includes('/auth.json:/root/.pi/agent/auth.json')), "the host's pi credentials are mounted by default")
  check(!log.some(({ line }) => line.includes('No models available')), 'pi found its models')
  // A thinking level goes out before the prompt, and is read back: pi clamps it to what the model has.
  check(!log.some(({ line }) => line.includes('set_thinking_level') && line.includes('failed')), 'set_thinking_level was taken')
  const clamped = log.find(({ line }) => line.includes('was asked for, but pi set'))
  check(clamped === undefined || /thinking level "high" was asked for, but pi set "[a-z]+" for /.test(clamped.line), clamped === undefined ? 'the model took the level as asked' : `a clamped level is reported: ${clamped.line.slice(clamped.line.indexOf('thinking level'))}`)
  await noneLeft()
}

if (part(2)) {
console.log('=== 2. a profile switching the image; model parameters answered over RPC (no model call)')
  const profileImage = process.env.PI_E2E_PROFILE_IMAGE ?? 'localhost/pi:latest'
  const profile = { image: profileImage }
  const cwd = tmpdir()
  const built = await containerLaunch(container, profile, cwd, { id: 'e2e-model', provider: 'pi' })
  const log = []
  const client = new PiRpcClient({ cwd, launch: { command: built.runtime, args: built.args, env: built.env }, report: (line) => log.push(line) })
  try {
    check(built.args.includes(profileImage), `the profile's image is what the command line names (${profileImage})`)
    const models = await client.send({ type: 'get_available_models' })
    const list = models.data?.models ?? []
    check(models.success === true && list.length > 0, `models are available in the profile's image (${list.length})`)
    if (list.length > 0) {
      const model = list[0]
      const switched = await client.send({ type: 'set_model', provider: model.provider, modelId: model.id })
      check(switched.success === true, `set_model ${model.provider}/${model.id}`)
      const supported = await client.send({ type: 'get_available_thinking_levels' })
      const available = supported.data?.levels ?? []
      check(available.length > 0, `the model says which thinking levels it has (${available.join(', ')})`)
      // Pi answers any level with success, then clamps it to those: what it set is read back.
      const asked = 'high'
      const level = await client.send({ type: 'set_thinking_level', level: asked })
      check(level.success === true, `set_thinking_level ${asked}`)
      const state = await client.send({ type: 'get_state' })
      const set = state.data?.thinkingLevel
      check(available.includes(set), `the level read back is one the model has (${set})`)
      if (set !== asked) console.log(`   (clamped: "${asked}" became "${set}"; the provider reports this in the host log)`)
    }
  } finally {
    await client.shutdown()
  }
  await noneLeft()
}

if (part(3)) {
console.log('=== 3. a container nothing but a SIGKILL stops: the runtime dies, the launch removes the container')
  const { provider, log } = mount({
    providerName: 'pi', mirrorSession: false, timeoutMs: 20000, commandTimeoutMs: 2500,
    container: {
      ...container, agentDir: false,
      // The container's init ignores SIGTERM and the end of its stdin, and never speaks the protocol.
      command: ['sh', '-c', 'trap "" TERM; echo ready; sleep 600 & wait $!'],
    },
  })
  const cwd = tmpdir()
  const started = Date.now()
  const run = await provider.start({
    cwd,
    prompt: [{ type: 'text', text: 'never answered' }],
    parent: { session: { id: SessionId('e2e-container-wedged'), header: { cwd, delegationDepth: 0 } } },
    signal: new AbortController().signal,
    label: 'e2e-container-wedged',
  })
  const result = await run.result
  console.log(`   elapsed_ms: ${Date.now() - started}; stopReason: ${result.stopReason}; diagnostic: ${result.diagnostic ?? '(none)'}`)
  showLog(log)
  check(result.stopReason === 'error' && /did not answer "prompt" within 2500ms/.test(result.diagnostic ?? ''), 'a container that never answers fails on the command deadline')
  check(log.some(({ line }) => line.includes('[pi:exit] code=null signal=SIGKILL')), 'the SIGKILL ended the runtime')
  check(!log.some(({ line }) => line.includes('may still be running')), 'removing the container did not fail')
  // The 2500ms deadline and the SIGTERM's 3000ms of grace are most of it: the removal adds little.
  check(Date.now() - started < 8000, `the failed run took ${Date.now() - started}ms in all`)
  await noneLeft()
}

process.exit(failures === 0 ? 0 : 1)
