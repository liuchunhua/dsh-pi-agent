// End-to-end against the REAL DSH stack: the built libraries of a
// deepseek-harness checkout — the delegation tool, the agent-preset registry
// and the subagent seam — around this plugin, with the fake container runtime
// standing in for podman. What it answers is whether a profile the model picks
// with `agent_preset` gets through that stack to the provider, though the id
// is registered nowhere in DSH's own preset registry.
//
// Not part of `npm test`: it needs a checkout with its packages built, and it
// loads `dist/`, so build this package first. Run it with
//
//   PI_E2E_DSH_ROOT=/path/to/deepseek-harness node test/e2e-dsh-stack.mjs
//
// No model is called: the fake pi answers, in the container the fake runtime
// "starts". Written against dsh-v0.4.0-alpha.1; the paths below are where that
// release keeps its libraries.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = process.env.PI_E2E_DSH_ROOT
if (root === undefined || root === '') {
  console.error('PI_E2E_DSH_ROOT names a deepseek-harness checkout whose packages are built')
  process.exit(2)
}
const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const FAKE_PI = join(fixtures, 'fake-pi.mjs')
const FAKE_RUNTIME = join(fixtures, 'fake-runtime.mjs')
for (const fixture of [FAKE_PI, FAKE_RUNTIME]) chmodSync(fixture, 0o755)
const scratch = mkdtempSync(join(tmpdir(), 'dsh-pi-agent-stack-'))
const logFile = join(scratch, 'fake-pi.log')
process.env.FAKE_PI_LOG = logFile
writeFileSync(logFile, '')

/** One library of the checkout, or why there is none to load. */
const load = (path) => {
  const file = resolve(root, path)
  if (!existsSync(file)) throw new Error(`${file} is not built: build the checkout first (this script was written against dsh-v0.4.0-alpha.1)`)
  return import(pathToFileURL(file).href)
}
const lib = (path) => load(join(path, 'lib', 'index.js'))

let failures = 0
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures++
}
const lines = () => readFileSync(logFile, 'utf8').split('\n').filter(line => line !== '')
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const childrenAlive = () => {
  try {
    return execFileSync('pgrep', ['-f', 'fixtures/fake-(runtime|pi)\\.mjs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() !== ''
  } catch {
    return false
  }
}
/** Wait until the log holds `count` prompts, then until no fake child is left. */
async function settled(count) {
  for (let i = 0; i < 400 && lines().filter(line => line === 'recv prompt ').length < count; i++) await sleep(25)
  for (let i = 0; i < 400 && childrenAlive(); i++) await sleep(25)
}

try {
  const { Context, Service } = await load('vendor/cordis/lib/index.js')
  const Loader = (await load('vendor/loader/lib/index.js')).default
  const { brandString } = await lib('packages/util/brand')
  const { mountAgentLoopTestDependencies } = await lib('packages/test-support/agent-loop-testkit')
  const { executeToolFixture } = await lib('packages/test-support/tool-testkit')
  const AgentLoop = (await lib('packages/core/agent-loop')).default
  const AgentPresets = (await lib('packages/preset/agent-preset-registry')).default
  const SubagentRuntime = (await lib('packages/subagent/subagent')).default
  const tool = await lib('packages/subagent/tool-subagent')
  const pi = await import(pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'subagent.js')).href)

  /** The seam's `workingDirectory` collaborator, as DSH's own tests mount it. */
  class FixtureWorkingDirectory extends Service {
    directories = new WeakMap()
    constructor(ctx) { super(ctx, 'workingDirectory') }
    get(session) { return this.directories.get(session) ?? session?.header?.cwd ?? process.cwd() }
    async ensure(agent, signal) { signal?.throwIfAborted(); return this.get(agent.session) }
    async set(agent, path, signal) {
      signal?.throwIfAborted()
      const cwd = resolve(this.get(agent.session), path)
      this.directories.set(agent.session, cwd)
      return cwd
    }
  }

  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Loader)
    await ctx.plugin(AgentLoop, {})
    // As a web profile mounts the registry — with none of this plugin's profile ids in it.
    await ctx.plugin(AgentPresets, { default: 'standard' })
    for (let i = 0; i < 200 && ctx.get('agentPresets') === undefined; i++) await sleep(25)
    check(ctx.get('agentPresets') !== undefined, "DSH's agent-presets service is up")
    await ctx.plugin(FixtureWorkingDirectory)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(pi, {
      providerName: 'pi', mirrorSession: false, timeoutMs: 20000,
      container: { image: 'fake-image', runtime: FAKE_RUNTIME, agentDir: false },
      profiles: { tools: { model: 'fake/qwen-max', thinkingLevel: 'high', container: { mounts: [`${scratch}:/mnt/scratch:ro`] } } },
    })
    await ctx.plugin(tool, {
      provider: 'pi', toolName: 'subagent_pi', modelSelection: false, maxDepth: 'provider-managed', allowedAgentPresets: ['tools'],
    })

    // What the model is shown.
    const schema = ctx.tools.getAll().find(entry => entry.name === 'subagent_pi')
    const preset = schema?.parameters?.properties?.agent_preset
    check(preset?.enum?.join() === 'tools', `the tool offers agent_preset as an enum of the profile ids: ${JSON.stringify(preset)}`)
    check(schema?.parameters?.properties?.model === undefined, 'and no model fields, with modelSelection: false')

    // A parent session with a working directory, as a DSH web session has.
    const agent = (await ctx.agents.create({ sessionId: brandString('e2e-stack-parent'), meta: { cwd: process.cwd() } })).agent
    let calls = 0
    const call = (args) => executeToolFixture(ctx, {
      signal: new AbortController().signal, callId: brandString(`call-${++calls}`), name: 'subagent_pi', arguments: args, agent,
    })
    const runs = () => lines().filter(line => line.startsWith('runtime run ')).map(line => JSON.parse(line.slice('runtime run '.length)))
    const textOf = (result) => result.content?.map(block => block.text ?? '').join('') ?? ''
    const cwd = process.cwd()
    let mark = 0

    console.log('=== 1. a call naming a profile')
    const first = await call({ description: 'tools run', prompt: 'do the task', agent_preset: 'tools' })
    await settled(1)
    const part = lines().slice(mark)
    mark = lines().length
    check(first.isError !== true, `the tool took it (${first.isError === true ? textOf(first).slice(0, 200) : first.value?.kind})`)
    check(part.some(line => line === 'recv set_model fake/qwen-max'), "the profile's model reached pi")
    check(part.some(line => line === 'recv set_thinking_level high'), "the profile's thinking level reached pi")
    check(runs().length === 1 && runs()[0].options.includes(`${scratch}:/mnt/scratch:ro`), "the profile's mount is on the container's command line")
    check(runs()[0]?.options?.join(' ').includes(`-v ${cwd}:${cwd} -w ${cwd}`), `the working directory is mounted at its own path (${cwd})`)

    console.log('=== 2. a call naming no profile')
    const second = await call({ description: 'plain run', prompt: 'do the task' })
    await settled(2)
    const rest = lines().slice(mark)
    mark = lines().length
    check(second.isError !== true && runs().length === 2, 'it runs on the base settings')
    check(!rest.some(line => line.startsWith('recv set_model')) && !runs()[1]?.options?.includes(`${scratch}:/mnt/scratch:ro`), 'with no model route sent and no profile mount')

    console.log('=== 3. a call naming an id outside allowedAgentPresets')
    const third = await call({ description: 'bad id', prompt: 'do the task', agent_preset: 'nope' })
    await sleep(300)
    check(third.isError === true && /must be one of/.test(textOf(third)), 'the tool refuses it')
    check(runs().length === 2, 'and nothing was started')
    check(!childrenAlive(), 'no child is left behind')
  } finally {
    await ctx.fiber.dispose()
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
process.exit(failures === 0 ? 0 : 1)
