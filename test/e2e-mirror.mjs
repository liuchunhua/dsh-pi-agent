// Does the mirrored session materialize? mirrorSession: true, real wrapper.
import { apply } from '../dist/subagent.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const wrapper = resolve(root, 'bin', 'pi-docker')
const log = []
let registered
const ctx = {
  logger: {
    info: (line) => log.push(`info ${line}`),
    warn: (line) => log.push(`warn ${line}`),
    error: (line) => log.push(`error ${line}`),
  },
  subagents: { registerProvider: (provider) => { registered = provider } },
  sessionData: {
    create: async (id, header) => {
      log.push(`info mirror: sessionData.create ${String(id)} cwd=${header.cwd}`)
      return { id, header, events: [], closed: false }
    },
  },
  sessions: {
    // The mirror's own child session: events append here.
    prepare: () => ({ append: (type, payload) => { mirrorEvents.push({ type, payload }) } }),
    enter: () => () => {},
    announce: () => {},
    flush: async () => {},
  },
}
const mirrorEvents = []
// The provider appends the mirrored run's catalog row to its parent session.
const catalogRows = []
apply(ctx, {
  providerName: 'pi',
  piPath: wrapper,
  mirrorSession: true,
  timeoutMs: 300000,
})
if (registered === undefined) throw new Error('no provider registered')

const parentSession = {
  id: 'mirror-parent',
  header: { cwd: process.cwd(), delegationDepth: 0 },
  append: (type, payload) => {
    if (type === 'subagent/catalog') catalogRows.push(payload)
    return { type, payload, seq: catalogRows.length, options: undefined }
  },
}
const run = await registered.start({
  cwd: process.cwd(),
  prompt: [{ type: 'text', text: 'Reply with exactly: mirror-ok' }],
  parent: { session: parentSession },
  signal: new AbortController().signal,
  label: 'mirror-check',
})
const result = await run.result
const text = result.output.map((b) => (b.type === 'text' ? b.text : '')).join('')
console.log('stopReason:', result.stopReason, '| text:', JSON.stringify(text))
console.log('run.id:', String(run.id))
console.log('catalog row appended to parent:', JSON.stringify(catalogRows[0] ?? '(none)'))
console.log('mirror events:', mirrorEvents.map((e) => e.type).join(', '))
console.log('--- log ---')
for (const line of log) console.log(line)
process.exit(result.stopReason === 'completed' ? 0 : 1)
