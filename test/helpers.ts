/**
 * Scaffolding shared by the suite: where the fake `pi` lives, what it has
 * received, and the pieces of a DSH `ctx` the plugin actually touches.
 */

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ResolvedSubagentStartRequest, SubagentProvider, SubagentResult, SubagentRun } from '@deepseek-ai/dsh-subagent'
import { apply, type Config } from '../src/subagent.ts'

// Compiled tests run from .test-build/test; the fixtures live beside the sources.
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'test', 'fixtures')
export const FAKE_PI = join(FIXTURES, 'fake-pi.mjs')
/** A launcher script around the fake that starts it without `exec`: a signal to the script never reaches pi. */
export const WRAPPING_PI = join(FIXTURES, 'wrapping-pi.sh')
/** The same, with the end of stdin swallowed too: only a signal to the whole process group stops pi. */
export const WRAPPING_PI_NOEOF = join(FIXTURES, 'wrapping-pi-noeof.sh')
/** A fake container runtime that records its command line and runs the fake pi as the container. */
export const FAKE_RUNTIME = join(FIXTURES, 'fake-runtime.mjs')
for (const fixture of [FAKE_PI, WRAPPING_PI, WRAPPING_PI_NOEOF, FAKE_RUNTIME]) chmodSync(fixture, 0o755)

/**
 * A directory of this test process's own under the system temp directory,
 * removed when the process ends — however it ends.
 */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// One log per test process: `node --test` runs every test file in its own process.
const logFile = join(tempDir('dsh-pi-agent-log-'), 'fake-pi.log')
process.env.FAKE_PI_LOG = logFile

/** What the fake `pi` received since a mark: its `args …` line, then one `recv …` line per command. The fake runtime appends `runtime …` lines to the same log. */
export const fakePi = {
  mark: (): number => {
    if (!existsSync(logFile)) writeFileSync(logFile, '')
    return statSync(logFile).size
  },
  since: (mark: number): string[] => readFileSync(logFile).subarray(mark).toString().split('\n').filter((line) => line !== ''),
}

/** One `run` the fake runtime was given: its options, the image, and the command that followed. */
export interface RuntimeRun {
  options: string[]
  image: string
  command: string[]
}

/** The first `run` the fake runtime recorded in `lines`; the image and the command are what followed its options. */
export function runtimeRun(lines: readonly string[]): RuntimeRun {
  const line = lines.find(item => item.startsWith('runtime run '))
  if (line === undefined) throw new Error(`the fake runtime was not asked to run anything in:\n${lines.join('\n')}`)
  return JSON.parse(line.slice('runtime run '.length)) as RuntimeRun
}

/** Race a promise against a deadline, so a hung run fails its test instead of stalling the suite. */
export function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new Error(`did not settle within ${ms}ms`)) }, ms)
  })
  return Promise.race([promise, deadline]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
}

export interface Host {
  /** Host log lines, prefixed with their level. */
  log: string[]
  provider: SubagentProvider
}

/** Apply the plugin to a bare `ctx` that has `services` and nothing else. */
export function mount(config: Config, services: Record<string, unknown> = {}): Host {
  const log: string[] = []
  let registered: SubagentProvider | undefined
  const ctx = {
    logger: {
      info: (line: string) => { log.push(`info ${line}`) },
      warn: (line: string) => { log.push(`warn ${line}`) },
    },
    ...services,
    subagents: {
      registerProvider: (provider: SubagentProvider) => { registered = provider },
    },
  } as unknown as Context
  apply(ctx, config)
  if (registered === undefined) throw new Error('the plugin registered no provider')
  return { log, provider: registered }
}

/** The working directory every test request starts in. */
export const CHILD_CWD = tmpdir()

/** A start request from a parent session that works in the temp directory. */
export function request(signal: AbortSignal, prompt = 'do the task', extra: Record<string, unknown> = {}): ResolvedSubagentStartRequest {
  return {
    cwd: CHILD_CWD,
    prompt: [{ type: 'text', text: prompt }],
    parent: { session: { id: SessionId('parent-session'), header: { cwd: CHILD_CWD, delegationDepth: 0 } } },
    signal,
    label: 'test run',
    ...extra,
  } as unknown as ResolvedSubagentStartRequest
}

export const freshSignal = (): AbortSignal => new AbortController().signal

/** Start a run on a provider. The seam types `start` as optional because continuable providers omit it. */
export function startRun(provider: SubagentProvider, request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
  if (provider.start === undefined) throw new Error('this provider takes no start()')
  return provider.start(request)
}

/** The run's output as plain text. */
export function textOf(result: SubagentResult): string {
  return result.output.map((block) => (block.type === 'text' ? block.text : '')).join('')
}

export interface AppendedEvent {
  type: string
  payload: unknown
  seq: number
  /** The options `Session.append` was called with, if any. */
  options: unknown
}

/**
 * A recording `Session` plus the `sessions` / `sessionData` services the
 * transcript mirror uses. `services` doubles as a `Context` once cast.
 */
export function mirrorServices(options: { createFails?: boolean; announceFails?: boolean; appendFails?: boolean; prepareFails?: boolean; enterFails?: boolean } = {}) {
  const appended: AppendedEvent[] = []
  const created: string[] = []
  const warns: string[] = []
  const state = { announced: false, detached: false, flushed: false, closed: false }
  const session = {
    append: (type: string, payload: unknown, appendOptions?: unknown): AppendedEvent => {
      if (options.appendFails === true) throw new Error('the session rejected an append')
      const event = { type, payload, seq: appended.length + 1, options: appendOptions }
      appended.push(event)
      return event
    },
  }
  const services = {
    logger: {
      info: (line: string) => { warns.push(`info ${line}`) },
      warn: (line: string) => { warns.push(line) },
    },
    sessionData: {
      create: async (id: SessionId) => {
        if (options.createFails === true) throw new Error('session store is down')
        created.push(String(id))
        return { close: async () => { state.closed = true } }
      },
    },
    sessions: {
      prepare: () => {
        if (options.prepareFails === true) throw new Error('the session service could not prepare the session')
        return session
      },
      enter: () => {
        if (options.enterFails === true) throw new Error('the session service could not enter the session')
        return () => { state.detached = true }
      },
      announce: () => {
        if (options.announceFails === true) throw new Error('the session service rejected the announcement')
        state.announced = true
      },
      flush: async () => { state.flushed = true },
    },
  }
  // What the mirror told the Session API about the run, in order.
  const running: [sessionId: string, running: boolean][] = []
  ;(services as Record<string, unknown>).get = (name: string) => name === 'sessionController'
    ? { setExternalRunning: (sessionId: SessionId, value: boolean) => { running.push([String(sessionId), value]) } }
    : undefined
  return { services, appended, created, warns, state, running }
}
