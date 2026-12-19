#!/usr/bin/env node
// Fake container runtime for the test suite: shaped like `podman`, with the
// fake pi standing in for the container it runs.
//
//   fake-runtime run [options] <image> <command…>   records the command line, then
//                                                    starts fake-pi with <command…>
//   fake-runtime image exists|inspect <image>       says whether the image is stored
//   fake-runtime rm [-f [-t 0]] <name>          records the call and stops the "container"
//
//   FAKE_RUNTIME_IMAGE            the image that ends the run options (default `fake-image`)
//   FAKE_RUNTIME_DETACHED=1       the "container" is a process group of its own that
//                                 outlives SIGTERM and the end of stdin, the way a
//                                 container outlives its runtime: only `rm` stops it
//   FAKE_RUNTIME_EXIT=<code>      `run` fails at once with the code and a line on stderr
//   FAKE_RUNTIME_IMAGE_MISSING=1  the image is not stored locally
//   FAKE_RUNTIME_RM_FAIL=1        `rm` fails
//   FAKE_RUNTIME_RM_MISSING=1     `rm` finds no container of that name (and that is no failure)
//
// Every invocation is appended to $FAKE_PI_LOG — the fake pi's log, so that a
// test reads both as one sequence — as `runtime …` lines.

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const env = process.env
const log = (line) => { if (env.FAKE_PI_LOG) appendFileSync(env.FAKE_PI_LOG, `runtime ${line}\n`) }
const [verb, ...rest] = process.argv.slice(2)
const image = env.FAKE_RUNTIME_IMAGE ?? 'fake-image'

if (verb === 'image') {
  log(`image ${rest.join(' ')}`)
  if (env.FAKE_RUNTIME_IMAGE_MISSING === '1') {
    // podman's `image exists` only exits; `image inspect` says why, as docker's does.
    if (rest[0] !== 'exists') writeSync(2, `Error: No such image: ${rest[1] ?? ''}\n`)
    process.exit(1)
  }
  process.exit(0)
}

if (verb === 'rm') {
  log(`rm ${rest.join(' ')}`)
  if (env.FAKE_RUNTIME_RM_MISSING === '1') {
    writeSync(2, `Error: no container with name "${rest.at(-1)}" found: no such container\n`)
    process.exit(1)
  }
  if (env.FAKE_RUNTIME_RM_FAIL === '1') {
    writeSync(2, 'Error: removing the container was refused\n')
    process.exit(1)
  }
  // Removing a container stops whatever ran in it.
  const pidFile = env.FAKE_PI_PIDFILE
  if (pidFile !== undefined && existsSync(pidFile)) {
    try {
      process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL')
    } catch {
      // already gone
    }
    rmSync(pidFile)
  }
  process.exit(0)
}

if (verb !== 'run') {
  log(`unknown ${process.argv.slice(2).join(' ')}`)
  process.exit(1)
}
const at = rest.lastIndexOf(image)
log(`run ${JSON.stringify({ options: rest.slice(0, at), image, command: rest.slice(at + 1) })}`)
if (env.FAKE_RUNTIME_EXIT !== undefined) {
  writeSync(2, 'Error: fake runtime could not start the container\n')
  process.exit(Number(env.FAKE_RUNTIME_EXIT))
}
if (at === -1) {
  writeSync(2, `Error: no image ${image} on the command line\n`)
  process.exit(125)
}
const detached = env.FAKE_RUNTIME_DETACHED === '1'
if (detached) {
  // As `podman run` does once it has passed a signal on: wait the container out.
  process.on('SIGTERM', () => {})
}
const child = spawn(process.execPath, [fileURLToPath(new URL('./fake-pi.mjs', import.meta.url)), ...rest.slice(at + 1)], {
  stdio: 'inherit',
  detached,
})
child.on('exit', (code, signal) => { process.exit(code ?? 143 /* signal */) })
