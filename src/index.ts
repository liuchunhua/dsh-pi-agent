/**
 * dsh-pi-agent — DeepSeek Harness plugin that runs the Pi coding agent as a
 * subagent engine (delegation provider), not as the main loop.
 *
 * The plugin registers a `SubagentProvider` on `ctx.subagents`, so a DSH
 * delegation tool bound to it (`subagent_pi` in the bundled patch) — and any
 * `ctx.subagents.startActivation(...)` caller — can delegate tasks to a
 * headless `pi --mode rpc` child process. The main DSH loop stays untouched:
 * this plugin never calls `ctx.agents.setFactory`.
 *
 * Mount in the profile patch layer (cordis.patch.yml); the package's own
 * `dsh.bundle.patch` does exactly this:
 *
 * ```yaml
 * - insert:
 *     - id: subagent-pi
 *       name: 'dsh-pi-agent'
 *       config:
 *         providerName: pi
 *         piPath: 'pi'                  # or an absolute path (e.g. a wrapper)
 *         model: 'provider/model'       # omit for pi's configured default
 *         timeoutMs: 600000
 *         mirrorSession: true
 *
 *     # A second delegation tool bound to pi; the preset's native `subagent`
 *     # tool stays untouched.
 *     - id: tool-subagent-pi
 *       name: '@deepseek-ai/dsh-tool-subagent'
 *       config:
 *         provider: pi
 *         toolName: subagent_pi
 *         modelSelection: false
 *         maxDepth: 'provider-managed'
 * ```
 */

// The provider entry is `./subagent.ts`; expose it both ways so profiles can
// mount either `dsh-pi-agent` (this file) or the historical `dsh-pi-agent/subagent`
// subpath without two source trees.
export {
  name,
  inject,
  Config,
  apply,
} from './subagent.ts'
export type { Config as SubagentPluginConfig } from './subagent.ts'
