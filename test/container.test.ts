import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import {
  DEFAULT_AGENT_DIR,
  containerLaunch,
  removeContainer,
  resolveRuntime,
  validateContainerSettings,
  type ContainerConfig,
  type ContainerLaunch,
  type ContainerOverrides,
} from '../src/container.ts'
import { FAKE_RUNTIME, fakePi } from './helpers.ts'

// A temp directory per test, removed afterwards. Mounts name absolute paths:
// `~` on the host side of a mount is this user's home, not the test's to write in.
const roots: string[] = []
const temp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const IMAGE = 'fake-image'
const CWD = tmpdir()
/** A container config on the fake runtime, with nothing of the host's pi credentials mounted unless a test asks. */
const config = (extra: Partial<ContainerConfig> = {}): ContainerConfig => ({ image: IMAGE, runtime: FAKE_RUNTIME, agentDir: false, ...extra })
const RUN = { id: 'run-1', provider: 'pi', args: ['--no-context-files'] }
/** One launch, built for a run with one extra pi argument. */
const build = (c: ContainerConfig, overrides?: ContainerOverrides, cwd = CWD): Promise<ContainerLaunch> =>
  containerLaunch(c, overrides, cwd, RUN)
/** The `run` arguments before the image. */
const optionsOf = (built: ContainerLaunch, image: string): string[] => built.args.slice(1, built.args.lastIndexOf(image))
/** What the image is started with. */
const commandOf = (built: ContainerLaunch, image: string): string[] => built.args.slice(built.args.lastIndexOf(image) + 1)
/** The value of every `-v` after the working directory's. */
const volumesOf = (options: readonly string[]): string[] => options.filter((_option, index) => options[index - 1] === '-v').slice(1)
/** The names every `-e` passes. */
const passedOf = (options: readonly string[]): string[] => options.filter((_option, index) => options[index - 1] === '-e')
/** The value that follows `flag` on the command line. */
function valueOf(options: readonly string[], flag: string): string | undefined {
  const at = options.indexOf(flag)
  return at === -1 ? undefined : options[at + 1]
}

describe('containerLaunch', () => {
  test('builds one `run`: ephemeral, interactive, never pulling, named and labelled, the working directory at its own path', async () => {
    const mark = fakePi.mark()
    const built = await build(config())
    const name = built.name

    assert.equal(built.runtime, FAKE_RUNTIME)
    assert.match(name, /^dsh-pi-[0-9a-f]{12}$/)
    assert.deepEqual(built.args, [
      'run',
      '--rm', '-i', '--pull', 'never', '--name', name,
      '--label', 'dsh-pi-agent=pi', '--label', 'dsh-pi-agent.run=run-1',
      // The working directory, bind-mounted at its own path.
      '-v', `${CWD}:${CWD}`, '-w', CWD,
      IMAGE,
      // What the image is started with: the RPC flags, then the provider's extra pi arguments.
      '--mode', 'rpc', '--no-session', '--no-context-files',
    ])
    // A plain pipe on purpose, no `--tty`: a pseudo-terminal's line discipline cuts input lines at 4096 bytes.
    assert.ok(!built.args.some(arg => arg === '--tty' || arg === '-t'))
    // The image was checked first, with the runtime's own word for it.
    assert.deepEqual(fakePi.since(mark), ['runtime image inspect fake-image'])
    // The command line as the host log gets it.
    assert.equal(built.summary, `${FAKE_RUNTIME} run --rm -i --pull never --name ${name} --label dsh-pi-agent=pi --label dsh-pi-agent.run=run-1 -v ${CWD}:${CWD} -w ${CWD} ${IMAGE} --mode rpc --no-session --no-context-files`)
  })

  test('puts every setting on the command line, and no environment value on it', async () => {
    const store = temp('dsh-pi-agent-store-')
    process.env.DSH_PI_TEST_PASSED = 'passed-from-the-host'
    try {
      const built = await build(config({
        network: 'host',
        memory: '6g',
        shmSize: '1g',
        cpus: 2,
        // A mount without a container path lands at its host path.
        mounts: [`${store}:/data`, `${store}:/readonly:ro`, store],
        env: { QWEN_CODING_PLAN_API_KEY: 'sk-not-on-any-command-line' },
        passEnv: ['DSH_PI_TEST_PASSED', 'DSH_PI_TEST_NEVER_SET'],
        envFile: ['/srv/pi/.env'],
        extraArgs: ['--device', '/dev/dri'],
      }))
      const options = optionsOf(built, IMAGE)

      assert.equal(valueOf(options, '--network'), 'host')
      assert.equal(valueOf(options, '--memory'), '6g')
      assert.equal(valueOf(options, '--shm-size'), '1g')
      assert.equal(valueOf(options, '--cpus'), '2')
      assert.equal(valueOf(options, '--env-file'), '/srv/pi/.env')
      assert.deepEqual(options.slice(-2), ['--device', '/dev/dri'], 'raw flags sit right before the image')
      assert.deepEqual(volumesOf(options), [`${store}:/data`, `${store}:/readonly:ro`, `${store}:${store}`])
      // Variables go in by name; the values travel in the runtime's environment.
      assert.deepEqual(built.env, { QWEN_CODING_PLAN_API_KEY: 'sk-not-on-any-command-line' })
      assert.deepEqual(passedOf(options), ['QWEN_CODING_PLAN_API_KEY', 'DSH_PI_TEST_PASSED'])
      const line = built.args.join(' ')
      assert.ok(!line.includes('sk-not-on-any-command-line') && !line.includes('passed-from-the-host'), line)
    } finally {
      delete process.env.DSH_PI_TEST_PASSED
    }
  })

  test("mounts the host's pi credentials by default, and nothing of them with `agentDir: false`", async () => {
    const agent = temp('dsh-pi-agent-agent-')
    writeFileSync(join(agent, 'auth.json'), '{}')
    mkdirSync(join(agent, 'skills'))
    // The host's settings enable plugins for a host pi; they are not the container's to load.
    writeFileSync(join(agent, 'settings.json'), '{}')
    const previous = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = agent
    try {
      assert.deepEqual(volumesOf(optionsOf(await build(config({ agentDir: undefined })), IMAGE)), [
        `${agent}/auth.json:${DEFAULT_AGENT_DIR}/auth.json`,
        `${agent}/skills:${DEFAULT_AGENT_DIR}/skills`,
      ])
      assert.deepEqual(volumesOf(optionsOf(await build(config(), { agentDir: '/home/pi/.pi/agent' }), IMAGE)), [
        `${agent}/auth.json:/home/pi/.pi/agent/auth.json`,
        `${agent}/skills:/home/pi/.pi/agent/skills`,
      ])
      assert.deepEqual(volumesOf(optionsOf(await build(config()), IMAGE)), [])
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previous
    }
  })

  test('a profile adds to the lists and replaces everything else', async () => {
    const first = temp('dsh-pi-agent-first-')
    const second = temp('dsh-pi-agent-second-')
    const built = await build(
      config({ network: 'host', memory: '4g', mounts: [`${first}:/first`], env: { A: 'base', B: 'base' } }),
      {
        image: 'fake-image-tools',
        command: ['pi', '--no-extensions'],
        mounts: [`${second}:/second`],
        env: { B: 'profile', C: 'profile' },
        memory: '8g',
      },
    )
    const options = optionsOf(built, 'fake-image-tools')

    // `command` replaces the image's entrypoint; its first word is that entrypoint now.
    assert.deepEqual(options.slice(-2), ['--entrypoint', 'pi'])
    assert.deepEqual(commandOf(built, 'fake-image-tools'), ['--no-extensions', '--mode', 'rpc', '--no-session', '--no-context-files'])
    assert.deepEqual(volumesOf(options), [`${first}:/first`, `${second}:/second`])
    assert.deepEqual(built.env, { A: 'base', B: 'profile', C: 'profile' })
    assert.deepEqual(passedOf(options), ['A', 'B', 'C'])
    assert.equal(valueOf(options, '--memory'), '8g')
    // What the profile left alone stays as it was.
    assert.equal(valueOf(options, '--network'), 'host')
  })

  test('refuses a working directory that is not a directory on the host', async () => {
    const mark = fakePi.mark()
    await assert.rejects(
      build(config(), undefined, join(temp('dsh-pi-agent-cwd-'), 'gone')),
      /subagent-pi: cwd ".*\/gone" is not a directory on the host/,
    )
    // Nothing is asked of the runtime for a run that cannot be built.
    assert.deepEqual(fakePi.since(mark), [])
  })

  test('refuses a mount whose source is missing, and one that is a socket', async () => {
    const store = temp('dsh-pi-agent-mounts-')
    await assert.rejects(
      build(config({ mounts: [`${store}/gone:/gone`] })),
      /subagent-pi: container\.mounts names ".*\/gone", which does not exist on the host/,
    )

    const socket = join(store, 'agent.sock')
    const server = createServer()
    await new Promise<void>((resolve) => { server.listen(socket, resolve) })
    try {
      await assert.rejects(
        build(config({ mounts: [`${socket}:/run/agent.sock`] })),
        /neither a file nor a directory; sockets and devices are not mounted/,
      )
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  test('an image that is not stored fails the launch before anything is run', async () => {
    process.env.FAKE_RUNTIME_IMAGE_MISSING = '1'
    try {
      const mark = fakePi.mark()
      await assert.rejects(
        build(config()),
        /subagent-pi: container\.image "fake-image" cannot be used: Error: No such image: fake-image/,
      )
      assert.deepEqual(fakePi.since(mark), ['runtime image inspect fake-image'])
    } finally {
      delete process.env.FAKE_RUNTIME_IMAGE_MISSING
    }
  })

  test('does not look for the image when the runtime may pull it', async () => {
    process.env.FAKE_RUNTIME_IMAGE_MISSING = '1'
    try {
      const mark = fakePi.mark()
      const built = await build(config({ pull: 'missing' }))
      assert.equal(valueOf(optionsOf(built, IMAGE), '--pull'), 'missing')
      assert.ok(!fakePi.since(mark).some(line => line.startsWith('runtime image')))
    } finally {
      delete process.env.FAKE_RUNTIME_IMAGE_MISSING
    }
  })

  test('a runtime that is nowhere to be found is said so', () => {
    const path = process.env.PATH
    try {
      process.env.PATH = ''
      assert.throws(() => resolveRuntime(undefined), /subagent-pi: container needs a runtime: none of podman, docker is on PATH; install one, or name it with container\.runtime/)
      assert.throws(() => resolveRuntime('no-such-runtime'), /subagent-pi: container\.runtime "no-such-runtime" was not found/)
    } finally {
      process.env.PATH = path
    }
  })
})

describe('validateContainerSettings', () => {
  /** Settings no run could use, each with what the load says of it. */
const invalid: [ContainerOverrides, RegExp][] = [
    [{}, /container\.image must be a non-empty string/],
    [{ image: 'localhost/pi: latest' }, /container\.image is "localhost\/pi: latest", which contains whitespace/],
    [{ image: 'x', agentDir: 'pi/agent' }, /container\.agentDir is "pi\/agent", which is not an absolute path/],
    [{ image: 'x', pull: 'if-needed' } as unknown as ContainerOverrides, /container\.pull must be one of never, missing, always/],
    [{ image: 'x', cpus: 0 }, /container\.cpus must be a positive finite number/],
    [{ image: 'x', network: ' ' }, /container\.network must be a non-empty string/],
    [{ image: 'x', mounts: ['relative:/data'] }, /container\.mounts\[0\] has a relative host path "relative"/],
    [{ image: 'x', mounts: ['/data:container'] }, /container\.mounts\[0\] has a relative container path "container"/],
    [{ image: 'x', mounts: ['/data:/data:'] }, /container\.mounts\[0\] ends with an empty options field/],
    [{ image: 'x', env: { 'not a name': 'v' } }, /container\.env holds "not a name"/],
    [{ image: 'x', passEnv: ['1BAD'] }, /container\.passEnv holds "1BAD"/],
    [{ image: 'x', extraArgs: ['--privileged', 7] } as unknown as ContainerOverrides, /container\.extraArgs\[1\] must be a string/],
  ]
  for (const [settings, expected] of invalid) {
    test(`rejects ${JSON.stringify(settings)}`, () => {
      assert.throws(() => validateContainerSettings(settings, 'container', true), expected)
    })
  }

  test('takes the settings of a profile without an image, and everything a run could use', () => {
    validateContainerSettings({ mounts: ['~/.pi:/root/.pi:ro,Z'], agentDir: false, env: { A_1: 'x' } }, 'profiles.p.container', false)
    assert.throws(() => validateContainerSettings({ image: '' }, 'profiles.p.container', false), /profiles\.p\.container\.image must be a non-empty string/)
  })
})

describe('removeContainer', () => {
  test('removes the container, and says nothing of one that is already gone', async () => {
    const mark = fakePi.mark()
    assert.equal(await removeContainer(FAKE_RUNTIME, 'dsh-pi-gone'), undefined)
    assert.deepEqual(fakePi.since(mark), ['runtime rm -f dsh-pi-gone'])

    process.env.FAKE_RUNTIME_RM_MISSING = '1'
    try {
      assert.equal(await removeContainer(FAKE_RUNTIME, 'dsh-pi-gone'), undefined)
    } finally {
      delete process.env.FAKE_RUNTIME_RM_MISSING
    }
  })

  test("has podman skip its 10 s wait: its `rm -f` offers a running container a SIGTERM first, and this runs after the SIGKILL", async () => {
    // Known by its name, wherever on the host it was found.
    const bin = temp('dsh-pi-agent-bin-')
    symlinkSync(FAKE_RUNTIME, join(bin, 'podman'))
    const mark = fakePi.mark()
    assert.equal(await removeContainer(join(bin, 'podman'), 'dsh-pi-stuck'), undefined)
    assert.deepEqual(fakePi.since(mark), ['runtime rm -f -t 0 dsh-pi-stuck'])
  })

  test('reports a removal that failed, with the runtime’s reason', async () => {
    process.env.FAKE_RUNTIME_RM_FAIL = '1'
    try {
      assert.equal(await removeContainer(FAKE_RUNTIME, 'dsh-pi-stuck'), 'Error: removing the container was refused')
    } finally {
      delete process.env.FAKE_RUNTIME_RM_FAIL
    }
  })
})
