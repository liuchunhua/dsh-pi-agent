/**
 * Container launch — pi in a container the plugin starts itself.
 *
 * With `container` configured the provider spawns a container runtime in
 * place of `piPath`, which makes a deployment a matter of naming an image
 * instead of maintaining a wrapper script or a compose file. One run is one
 * container:
 *
 *     <runtime> run --rm -i --pull never --name dsh-pi-… --label … \
 *       -v <cwd>:<cwd> -w <cwd> [-v host:container[:ro] …] [-e NAME …] \
 *       <image> --mode rpc --no-session [args]
 *
 * - No tty. A pseudo-terminal's line discipline truncates input lines at 4096
 *   bytes, and the `prompt` command carries the whole task on one line.
 * - The working directory is bind-mounted at its own path, so a path pi
 *   reports inside the container is the same path on the host.
 * - Variables go in by name (`-e NAME`) with their values in the runtime's
 *   own environment: an API key never sits on a command line.
 * - `--rm` removes the container once pi exits. That also covers a SIGTERM,
 *   which the runtime passes on to pi. A SIGKILL is not passed on: it kills
 *   the runtime's own process and the container outlives it — hence the
 *   container's name, and `removeContainer` for the teardown to call.
 *
 * podman, docker and nerdctl take these flags alike, and differ in how long
 * their `rm --force` waits before the SIGKILL (see `removeContainer`); only
 * podman is exercised by this repository's tests.
 */

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, isAbsolute, join } from 'node:path'

/** When the runtime may fetch an image that is not stored locally. */
export type ContainerPull = 'never' | 'missing' | 'always'

/** The container settings; `container` in the plugin config is these, plus `runtime`. */
export interface ContainerSettings {
  /** Image to run. Its entrypoint has to be pi, unless `command` replaces it. */
  image: string
  /**
   * What starts in the image in place of its entrypoint, given the RPC flags
   * as its arguments: `['pi']` for an image whose entrypoint is something
   * else. Omitted, the image's own entrypoint gets only the flags — the shape
   * of a pi image.
   */
  command?: string[]
  /**
   * Where the host's pi agent directory is mounted inside the container
   * (default `/root/.pi/agent`). Only what pi needs to authenticate and to
   * know its models is mounted from it: `auth.json`, `models.json`,
   * `trust.json` and `skills`, whichever exist. `false` mounts none of it.
   */
  agentDir?: string | false
  /** `--network` mode, e.g. `host` or `none`; omitted, the runtime's default network. */
  network?: string
  /** `--memory` limit, e.g. `6g`. */
  memory?: string
  /** `--shm-size`, e.g. `1g`. */
  shmSize?: string
  /** `--cpus` limit. */
  cpus?: number
  /**
   * `--pull` policy (default `never`): an image that is not stored locally
   * fails the run at once, instead of the runtime reaching for a registry.
   */
  pull?: ContainerPull
  /** Extra bind mounts, each `host[:container[:options]]`; a mount left without a container path lands at its host path. */
  mounts?: string[]
  /**
   * Variables for pi, by name. Their values travel in the runtime's
   * environment and not on its command line, where any process of the same
   * user could read them.
   */
  env?: Record<string, string>
  /** Files the runtime reads variables from (`--env-file`). */
  envFile?: string[]
  /** Host variables passed through by name; one that is unset on the host is not passed. */
  passEnv?: string[]
  /** Raw runtime flags, placed before the image, for what the fields above do not cover. */
  extraArgs?: string[]
}

/** The `container` config: the settings, and which runtime runs them. */
export interface ContainerConfig extends ContainerSettings {
  /**
   * Container runtime CLI, a name on PATH or a path (default: the first of
   * podman and docker found on PATH).
   */
  runtime?: string
}

/** How a profile changes the container settings: lists are added to the base's, anything else replaces it. */
export type ContainerOverrides = Partial<ContainerSettings>

/** The spawn a run is started with, as the RPC client takes it. */
export interface ContainerLaunch {
  /** The runtime as it was resolved: itself, when it was named without a path. */
  runtime: string
  /** `run`, and everything after it through the flags pi itself is started with. */
  args: string[]
  /** The configured `env`, for the runtime's own environment. */
  env: Record<string, string>
  /** The container's name. */
  name: string
  /** The command line for the host log. No environment value is on it. */
  summary: string
}

const PULL_POLICIES: readonly ContainerPull[] = ['never', 'missing', 'always']
/** Runtimes looked for on PATH, in this order, when `container.runtime` names none. */
const DEFAULT_RUNTIMES: readonly string[] = ['podman', 'docker']
/** The container path pi's agent directory is mounted at by default: the home of the pi image's root user. */
export const DEFAULT_AGENT_DIR = '/root/.pi/agent'
/** What is mounted of the host's pi agent directory: enough to authenticate and to know the models. `settings.json` stays out — … */
const AGENT_FILES: readonly string[] = ['auth.json', 'models.json', 'trust.json']
const AGENT_DIRECTORIES: readonly string[] = ['skills']
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const LABEL = 'dsh-pi-agent'

interface BindMount {
  host: string
  container: string
  options?: string
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
/** Reject a setting by name; a declaration, so that a call ends its branch for the type checker too. */
function fail(where: string, detail: string): never {
  throw new Error(`subagent-pi: ${where} ${detail}`)
}

/**
 * `host[:container[:options]]`. `~` in the host path is the home directory; a
 * mount without a container path lands at its host path, so that a path pi
 * reports is the same one on the host.
 */
function parseMount(spec: string, where: string): BindMount {
  const [host, container, ...rest] = spec.split(':')
  if (host === undefined || host === '') fail(where, 'is empty')
  const source = host === '~' || host.startsWith('~/') ? join(homedir(), host.slice(1)) : host
  if (!isAbsolute(source)) fail(where, `has a relative host path "${host}"`)
  const target = nonEmpty(container) ? container : source
  if (!isAbsolute(target)) fail(where, `has a relative container path "${container}"`)
  if (rest.length === 0) return { host: source, container: target }
  if (rest.every(part => part === '')) fail(where, 'ends with an empty options field')
  return { host: source, container: target, options: rest.join(':') }
}

const formatMount = (mount: BindMount): string => (mount.options === undefined
  ? `${mount.host}:${mount.container}`
  : `${mount.host}:${mount.container}:${mount.options}`)

function assertEnvName(name: string, where: string): void {
  if (!ENV_NAME.test(name)) fail(where, `holds "${name}", which is not an environment variable name`)
}

/** A mount source has to be there to mount, and has to be a file or a directory. */
function assertMountable(mount: BindMount, where: string): void {
  let stats
  try {
    // Through symbolic links: what pi reads on the host is the target, and so is what the runtime mounts.
    stats = statSync(mount.host)
  } catch {
    fail(where, `names "${mount.host}", which does not exist on the host`)
  }
  if (!stats.isFile() && !stats.isDirectory()) {
    fail(where, `names "${mount.host}", which is neither a file nor a directory; sockets and devices are not mounted`)
  }
}

/**
 * Fail the plugin's load on settings no run could use. The config schema has
 * already checked the types; this is about the values.
 */
export function validateContainerSettings(settings: ContainerOverrides, where: string, imageRequired: boolean): void {
  if (nonEmpty(settings.image)) {
    if (/\s/.test(settings.image)) fail(`${where}.image`, `is "${settings.image}", which contains whitespace`)
  } else if (imageRequired || settings.image !== undefined) {
    fail(`${where}.image`, 'must be a non-empty string')
  }
  if (settings.agentDir !== undefined && settings.agentDir !== false && !isAbsolute(settings.agentDir)) {
    fail(`${where}.agentDir`, `is "${settings.agentDir}", which is not an absolute path inside the container (or false, to mount nothing)`)
  }
  if (settings.pull !== undefined && !PULL_POLICIES.includes(settings.pull)) {
    fail(`${where}.pull`, `must be one of ${PULL_POLICIES.join(', ')}`)
  }
  if (settings.cpus !== undefined && !(Number.isFinite(settings.cpus) && settings.cpus > 0)) {
    fail(`${where}.cpus`, 'must be a positive finite number')
  }
  for (const key of ['network', 'memory', 'shmSize'] as const) {
    if (settings[key] !== undefined && !nonEmpty(settings[key])) fail(`${where}.${key}`, 'must be a non-empty string')
  }
  for (const key of ['command', 'mounts', 'envFile', 'passEnv', 'extraArgs'] as const) {
    const list = settings[key]
    if (list === undefined) continue
    if (!Array.isArray(list)) fail(`${where}.${key}`, 'must be an array')
    list.forEach((item, index) => {
      if (typeof item !== 'string') fail(`${where}.${key}[${index}]`, 'must be a string')
      else if (key === 'mounts') parseMount(item, `${where}.${key}[${index}]`)
    })
  }
  for (const name of Object.keys(settings.env ?? {})) assertEnvName(name, `${where}.env`)
  for (const name of settings.passEnv ?? []) assertEnvName(name, `${where}.passEnv`)
}

const executable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** A runtime named without a path is looked for on PATH; the path it was found at is returned. */
function findRuntime(name: string): string | undefined {
  if (name.includes('/')) return executable(name) ? name : undefined
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue
    const candidate = join(dir, name)
    if (executable(candidate)) return candidate
  }
  return undefined
}

/** The runtime to spawn, or why there is none. */
export function resolveRuntime(configured: string | undefined): string {
  const named = nonEmpty(configured)
  for (const candidate of named ? [configured as string] : DEFAULT_RUNTIMES) {
    const found = findRuntime(candidate)
    if (found !== undefined) return found
  }
  if (named) fail('container.runtime', `"${configured}" was not found; name a runtime on PATH or give its path`)
  return fail('container', `needs a runtime: none of ${DEFAULT_RUNTIMES.join(', ')} is on PATH; install one, or name it with container.runtime`)
}

/** One setting of a profile's, where it named one, else the base's. */
function merged(base: ContainerSettings, overrides: ContainerOverrides | undefined): ContainerSettings {
  if (overrides === undefined) return base
  const appended = (key: 'mounts' | 'envFile' | 'passEnv' | 'extraArgs'): string[] | undefined =>
    base[key] === undefined && overrides[key] === undefined ? undefined : [...base[key] ?? [], ...overrides[key] ?? []]
  return {
    image: overrides.image ?? base.image,
    command: overrides.command ?? base.command,
    agentDir: overrides.agentDir ?? base.agentDir,
    network: overrides.network ?? base.network,
    memory: overrides.memory ?? base.memory,
    shmSize: overrides.shmSize ?? base.shmSize,
    cpus: overrides.cpus ?? base.cpus,
    pull: overrides.pull ?? base.pull,
    mounts: appended('mounts'),
    env: base.env === undefined && overrides.env === undefined ? undefined : { ...base.env, ...overrides.env },
    envFile: appended('envFile'),
    passEnv: appended('passEnv'),
    extraArgs: appended('extraArgs'),
  }
}

/** The host directory pi keeps its credentials and configuration in — the same one a host `pi` reads. */
const hostAgentDir = (): string => process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent')

/** Label values are a runtime's to parse: only what every runtime takes for granted goes in. */
const labelValue = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128)

/** A command line for the log: an argument with a space or a quote in it is quoted. */
function summaryOf(command: string, args: readonly string[]): string {
  return [command, ...args].map(arg => (/[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')
}

/** Run the runtime once to completion and report how it went; its stderr is all a caller needs of it. */
function runToExit(command: string, args: readonly string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolveRun) => {
    execFile(command, [...args], { timeout: 15_000, encoding: 'utf8' }, (error, _stdout, stderr) => {
      const code = (error as { code?: unknown } | null)?.code
      resolveRun({ code: typeof code === 'number' ? code : error === null ? 0 : null, stderr })
    })
  })
}

const firstLine = (text: string): string | undefined => text.split('\n').map(line => line.trim()).find(line => line !== '')?.slice(0, 200)

/**
 * Whether the image is stored locally, as far as the runtime can say: nothing
 * when it is, else the reason it is not.
 */
async function imageMissing(runtime: string, image: string): Promise<string | undefined> {
  const { code, stderr } = await runToExit(runtime, basename(runtime) === 'podman'
    ? ['image', 'exists', image]
    : ['image', 'inspect', image])
  if (code === 0) return undefined
  const reason = firstLine(stderr)
  return reason === undefined
    ? `container.image "${image}" is not stored locally; pull it, or let the runtime do it with container.pull`
    : `container.image "${image}" cannot be used: ${reason}`
}

/**
 * Remove a container outright, running or not. Nothing when it is gone, else
 * why it may not be — a failure here is for the log, not for the run.
 *
 * Called once SIGKILL has been sent, so nothing is waited for any more: by
 * default podman's `rm -f` stops a running container with SIGTERM and waits
 * out its stop timeout (10 s) before the SIGKILL — 10 s for a container that
 * has just shown it ignores SIGTERM. `-t 0` takes that wait off; docker's and
 * nerdctl's `rm -f` kill at once and take no such flag.
 */
export async function removeContainer(runtime: string, name: string): Promise<string | undefined> {
  const { code, stderr } = await runToExit(runtime, ['rm', '-f', ...(basename(runtime) === 'podman' ? ['-t', '0'] : []), name])
  if (code === 0 || /no such container|no container with name/i.test(stderr)) return undefined
  return firstLine(stderr) ?? `it did not go away (exit ${String(code)})`
}

/**
 * The command line one run starts with: the runtime, its `run` options, the
 * image, and the flags pi is started with inside it.
 *
 * @param config - The `container` config.
 * @param overrides - What the chosen profile changes of it.
 * @param cwd - The run's working directory, mounted at its own path.
 * @param run - The run's id and provider, for the container's labels; and the extra `pi` arguments.
 * @throws When the working directory or a mount source is missing, the image is not stored locally, or there is no runtime.
 */
export async function containerLaunch(
  config: ContainerConfig,
  overrides: ContainerOverrides | undefined,
  cwd: string,
  run: { id: string; provider: string; args?: readonly string[] },
): Promise<ContainerLaunch> {
  const runtime = resolveRuntime(config.runtime)
  const settings = merged(config, overrides)
  let isDirectory = false
  try {
    isDirectory = statSync(cwd).isDirectory()
  } catch {
    // reported below
  }
  if (!isDirectory) fail('cwd', `"${cwd}" is not a directory on the host`)
  const pull = settings.pull ?? 'never'
  const name = `dsh-pi-${randomBytes(6).toString('hex')}`
  const env: Record<string, string> = {}
  const options: string[] = [
    '--rm', '-i', '--pull', pull, '--name', name,
    '--label', `${LABEL}=${run.provider}`, '--label', `${LABEL}.run=${labelValue(run.id)}`,
    // The working directory, at its own path.
    '-v', `${cwd}:${cwd}`, '-w', cwd,
  ]
  if (settings.agentDir !== false) {
    const agentDir = settings.agentDir ?? DEFAULT_AGENT_DIR
    for (const entry of [...AGENT_FILES, ...AGENT_DIRECTORIES]) {
      const host = join(hostAgentDir(), entry)
      let present = false
      try {
        statSync(host)
        present = true
      } catch {
        // Not on this host: nothing of it to mount.
      }
      if (present) options.push('-v', `${host}:${agentDir}/${entry}`)
    }
  }
  for (const spec of settings.mounts ?? []) {
    const mount = parseMount(spec, 'container.mounts')
    assertMountable(mount, 'container.mounts')
    options.push('-v', formatMount(mount))
  }
  // By name only: the values are in `env`, for the runtime's own environment.
  for (const [key, value] of Object.entries(settings.env ?? {})) {
    assertEnvName(key, 'container.env')
    env[key] = value
    options.push('-e', key)
  }
  for (const key of settings.passEnv ?? []) {
    assertEnvName(key, 'container.passEnv')
    if (process.env[key] !== undefined) options.push('-e', key)
  }
  for (const file of settings.envFile ?? []) options.push('--env-file', file)
  for (const [flag, value] of [['--network', settings.network], ['--memory', settings.memory], ['--shm-size', settings.shmSize]] as const) {
    if (value !== undefined) options.push(flag, value)
  }
  if (settings.cpus !== undefined) options.push('--cpus', String(settings.cpus))
  options.push(...settings.extraArgs ?? [])
  // Without this the image's entrypoint would be given `command` as arguments.
  if (settings.command !== undefined && settings.command.length > 0) options.push('--entrypoint', settings.command[0])
  // Checked first, so a missing image is a plain error and not a runtime failure.
  if (pull === 'never') {
    const missing = await imageMissing(runtime, settings.image)
    if (missing !== undefined) throw new Error(`subagent-pi: ${missing}`)
  }
  const args = ['run', ...options, settings.image, ...settings.command?.slice(1) ?? [], '--mode', 'rpc', '--no-session', ...run.args ?? []]
  return { runtime, args, env, name, summary: summaryOf(runtime, args) }
}
