// End-to-end run against the REAL pi: piPath = bin/pi-docker (podman container).
// Not part of `npm test` (needs podman + the image); run manually:
//   node test/e2e-real.mjs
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
}
const config = {
  providerName: 'pi',
  piPath: wrapper,
  mirrorSession: false,
  timeoutMs: 300000,
}
apply(ctx, config)
if (registered === undefined) throw new Error('no provider registered')

const started = Date.now()
const run = await registered.start({
  cwd: process.cwd(),
  prompt: [{ type: 'text', text: 'Compute 17 * 3. Reply with exactly the number and nothing else.' }],
  parent: { session: { id: SessionId('e2e-parent'), header: { cwd: process.cwd(), delegationDepth: 0 } } },
  signal: new AbortController().signal,
  label: 'e2e-real',
})
const result = await run.result
const text = result.output.map((b) => (b.type === 'text' ? b.text : '')).join('')
const ms = Date.now() - started
console.log('--- e2e-real result ---')
console.log('stopReason:', result.stopReason)
console.log('text:', JSON.stringify(text))
console.log('diagnostic:', result.diagnostic ?? '(none)')
console.log('elapsed_ms:', ms)
console.log('--- host log (last 15) ---')
for (const line of log.slice(-15)) console.log(line)
process.exit(result.stopReason === 'completed' && text.includes('51') ? 0 : 1)
