# dsh-pi-agent

把 [Pi coding agent](https://github.com/earendil-works/pi)（npm 包 [`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)）作为**子代理引擎**跑在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（npm 包 [`@deepseek-ai/dsh`](https://www.npmjs.com/package/@deepseek-ai/dsh)）里：一个 DSH `SubagentProvider` 插件，驱动无头的 `pi --mode rpc` 子进程，让绑定它的 DSH 委派工具（以及任何调用 `ctx.subagents.startActivation(...)` 的代码）可以把任务委派给 Pi。

> **在找以下任何一个？**
> - *"怎么在 DeepSeek Harness 里把任务委派给 pi？"*——来对地方了。
> - *"在 DSH 里接 Claude Code / Codex 子代理？"*——DSH 已经原生支持；本插件只是用同样的方式把 pi 加为一个引擎选项。
> - *"给 pi 子代理一份网页里能看到的转录？"*——`mirrorSession` 把每次运行镜像成一个真实的 DSH 会话；配合随包的 UI 补丁，它能像进程内子代理一样从 subagent 目录里打开。

```
DSH subagent 工具 / startActivation
        │
dsh-pi-agent  (本插件：provider + rpc 客户端 + 转录镜像)
        │  spawn + stdio 上的 JSONL
        │  命令：set_model / prompt / abort
        ▼
pi --mode rpc   (Pi agent loop，一次性，独立进程)
```

每次委派都在父会话的工作目录里启动一个全新的无头子进程：纯 Pi 系统提示词、它自己的工具（`read`/`bash`/`edit`/`write`）、它自己发现的 `AGENTS.md`。父会话的对话、人格和工具面一概不跨进程边界——`inheritsParentContext: false`，零提示词碰撞。DSH 主循环不受影响：本插件从不调用 `ctx.agents.setFactory`。

## 为什么

Pi 是一个极简 harness：约 300 token 的系统提示词、四个工具、会话中途零注入。DSH 是一个插件化平台：持久会话、策略、审批链和完整的提示词组装注册表。本插件给委派出去的任务套上 **DSH 的工程外壳，里面仍是 Pi 的纯净引擎**：子进程里的模型看到的，与在同一目录直接运行 `pi` 完全一致——没有额外的提示词段落，没有额外的工具，没有隐藏的 reminder。

## provider 支持什么

- **按次路由模型**——`capabilities.agentOptions`：委派调用（或本 provider 的 `model` 配置）指定了 `provider/model` 时，子进程在收到 prompt 之前先通过 Pi 的 `set_model` 改路由；路由未知则退回 Pi 的默认模型，并在宿主日志里记一条警告。
- **结构化输出**——`capabilities.outputSchema`：调用方提供 `outputSchema` 时，"只回答一个 JSON 值"的指令（连同 schema）随任务一起下发，子进程最终的 JSON 回复会在本地按 seam 强制支持的 schema 子集校验（`type`、`properties`/`required`/`additionalProperties`、`items`、`enum`/`const`、恰好命中一个分支的 `oneOf`）。回复合法则得到 `SubagentResult.structured`；不合法则以 `stopReason: 'error'` 结束，违规项写在 `diagnostic` 里。
- **优雅中止**——`abort` 停止运行而不杀进程；provider 返回子进程此时已产出的 assistant 文本，`stopReason: 'aborted'`。在 prompt 发出之前就被取消的运行不会启动子进程。
- **上报 Pi 侧失败**——Pi 结束一次失败的轮次和结束一次成功的轮次完全一样，失败只体现在最后一条 assistant 消息上。Pi 侧失败的运行（重试耗尽）以 `stopReason: 'error'` 结束，Pi 的错误文本写在 `diagnostic` 里，而不会把早先的文本当成结果交出去。Pi 自动重试或继续（自动压缩）的运行会等到它真正结束。
- **暴露启动失败**——`pi` 启动不了（`piPath` 不对、包装脚本拉不起来）时，运行立即以 spawn 错误失败；子进程的 stderr 和退出信息进入宿主日志。
- **有界收尾**——每次运行都以关闭子进程的 stdin 并向它的进程组发信号结束：先 SIGTERM，短暂的宽限期内没有退出则升级为 SIGKILL。信号发给整个进程组，所以即使包装脚本或容器既不转发信号、也不把 stdin 的结束传下去，背后真正运行的 Pi 也会被停掉。
- **不白等**——Pi 一直不应答的命令在它自己的期限（`commandTimeoutMs`）上失败，而不是把整轮拖到结束；Pi 连解析都解析不了的命令带着原因失败；被 Pi 交给某个扩展命令的任务（`disposition: "handled"`，不会有 run）立即以错误上报。扩展对话框会被自动取消——没有人在终端前回答它——扩展的通知和错误进入宿主日志。
- **可检查的转录**——`mirrorSession`（默认开启）：子进程运行期间，它的 RPC 事件流被镜像进一个真实的 DSH 会话（`turn/start`、`user/message`、带 token 用量的 `assistant/message`、`tool/call`、`tool/result`、`turn/end`）。运行 id *就是*那个会话 id，所以完成的委派可以像任何进程内转录一样回放。要从 subagent 目录里打开它，需要下文的 UI 补丁。镜像创建失败时运行照常继续（宿主日志里有一条 "continues without it" 警告）。

## 安装

```bash
npm install dsh-pi-agent
```

包在 npm registry 上（[dsh-pi-agent](https://www.npmjs.com/package/dsh-pi-agent)）。从任意 DSH profile 挂载即可（现成的 web profile 见 [dsh-pi](https://github.com/Micheleww/dsh-pi)）。

## 用法

在 profile patch 层挂载（`cordis.patch.yml`）：

```yaml
- insert:
    - id: subagent-pi
      name: 'dsh-pi-agent'
      config:
        providerName: pi
        piPath: 'pi'                  # 或绝对路径（例如一个包装脚本）
        model: 'provider/model'       # 省略则用 pi 自己配置的默认模型
        timeoutMs: 600000
        mirrorSession: true

    - id: tool-subagent-pi
      name: '@deepseek-ai/dsh-tool-subagent'
      config:
        provider: pi                  # pi 引擎，单独的工具名
        toolName: subagent_pi
        modelSelection: false
        maxDepth: 'provider-managed'
```

这个 bundle 新增了**第二个**委派工具（`subagent_pi`），绑定到 pi；preset 原有的 `subagent`（DSH 的 `spawn`/`fork` 引擎）原封不动。模型为 DSH 原生子代理选 `subagent`，为 pi 子代理选 `subagent_pi`——不需要覆盖 preset，因为不同的工具名永远不会和 preset 的委派工具组冲突。

### 配置

| 键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `providerName` | `string` | `'pi'` | 在 `ctx.subagents` 上注册的 provider 名（每个挂载实例唯一） |
| `piPath` | `string` | `'pi'` | Pi 可执行文件；从 `PATH` 解析（也可以是包装脚本） |
| `cwd` | `string` | 父会话的 cwd | 子进程工作目录的覆盖值 |
| `model` | `string` | — | provider 级的模型路由（`provider/model`） |
| `args` | `string[]` | — | 追加给每次 pi 调用的额外 CLI 参数（例如 `--append-system-prompt <file>` 会给每个子进程注入一段系统提示词） |
| `timeoutMs` | `number` | `600000` | 一次运行的最大墙钟时间 |
| `commandTimeoutMs` | `number` | `30000` | Pi 应答一条 RPC 命令的最长时间；扩展加载慢的 Pi 可以调大 |
| `mirrorSession` | `boolean` | `true` | 把运行镜像成一个可检查的 DSH 会话 |

要把模型字段直接暴露在工具上，给 `tool-subagent` 设 `modelSelection: true`（需要 provider 声明 `agentOptions` 能力，本 provider 已声明）。`outputSchema` 是 seam 层的能力：想要结构化结果的工具或 workflow，把它传给 `ctx.subagents.startActivation(...)` 即可。

### 包装脚本与容器

`piPath` 可以指向一个启动脚本而不是 `pi` 二进制——[`bin/pi-docker`](bin/pi-docker) 就是一个在容器里跑 pi 的脚本。包装脚本要满足两点：

- **用普通管道，不要伪终端。** 伪终端的行规则会把输入行截断在 4096 字节，而 `prompt` 命令把整个任务放在一行里发送，更长的任务到不了 Pi 那里。这时 Pi 会应答说命令无法解析，运行立即以说明原因的 diagnostic 失败——而不是挂到 `timeoutMs`。（`podman run -i` 是对的；加 `--tty`，或者 compose 服务里写 `tty: true`，就不对。）
- **收尾要够得着 Pi。** 客户端先关闭子进程的 stdin，再向它的进程组发信号。任何使用管道 stdio 的包装脚本都会把 stdin 的结束传下去，信号也会到达包装脚本启动的一切；包装脚本自己不必转发信号。（脚本里用 `exec` 启动真正的命令仍然是最干净的做法。）

包装脚本往 stdout 打印的非 JSON 行（比如横幅）会被上报到宿主日志，然后忽略。

以 Pi 自己的斜杠命令开头的任务会被派给那个扩展命令而不是被执行，委派以说明原因的 diagnostic 失败；RPC 的 `prompt` 命令没有关闭命令展开的开关。

### 在 DSH UI 里打开 pi 转录

DSH 原生 web UI（到 `dsh-v0.3.0-rc.4` 为止）把 subagent 目录里的每个外部运行都列成不可点击的静态行，无法打开。[`release-dsh-v0.3.0-rc.1.patch`](release-dsh-v0.3.0-rc.1.patch) 在 DSH 的 `ui-subagent` 客户端包里改掉了这一点：

- provider 写入了真实子会话的外部运行——`mirrorSession` 对每次 pi 运行都会这样做——会像进程内子代理一样被列出和打开：运行中/已完成状态、耗时、token 总量，以及在目录和活动流里的点击跳转；
- 子会话的侧栏聊天多了一条父子面包屑，可以链回父会话。

没有这个补丁时，镜像仍然会把转录写进会话存储，缺的只是 subagent 面板里的点击入口。

把补丁打到 DSH 源码检出上，然后照常从该检出重新构建客户端：

```bash
git -C <deepseek-harness> apply <path-to-dsh-pi-agent>/release-dsh-v0.3.0-rc.1.patch
```

补丁是针对 `release/dsh-v0.3.0-rc.1` 写的，在 `release/dsh-v0.3.0-rc.4` 上仍然能干净地打上。

## 环境要求

- Node.js 以你所用的 DSH 版本的要求为准（`@deepseek-ai/dsh` 0.3.0-rc 声明的是 `^24.22.3 || >=26.13.1`）
- [`pi`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)（`npm i -g @earendil-works/pi-coding-agent`）在 `PATH` 上（或传入 `piPath`）。建议用 0.87 及以上：更早的版本没有 `agent_settled` 事件，每次运行会在结束两秒后才结算。
- [DSH](https://www.npmjs.com/package/@deepseek-ai/dsh)（`npm i -g @deepseek-ai/dsh`），profile 需暴露 `sessions` 与 `subagents` 服务（标准 subagent 装配）
- peer 依赖：`@deepseek-ai/cordis`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-session`、`@deepseek-ai/dsh-subagent`

相关：[pi 生态](https://github.com/earendil-works/pi)里还有 [pi-gui](https://github.com/minghinmatthewlam/pi-gui)、[pi-hosts](https://github.com/hunvreus/pi-hosts)、[pi-zentui](https://www.npmjs.com/package/pi-zentui)；DSH 已原生把 [Claude Code](https://www.npmjs.com/package/@deepseek-ai/dsh-subagent-claude-code) 和 [Codex](https://www.npmjs.com/package/@deepseek-ai/dsh-subagent-codex) 桥接为子代理引擎——dsh-pi-agent 用同样的方式加上了 **pi**。

## 开发

```bash
npm install
npm run typecheck   # tsc --noEmit，针对 devDependencies 里的 DSH 版本
npm test            # node:test，对着一个按脚本行事的假 `pi --mode rpc` 子进程
npm run build       # 产出 dist/，唯一会发布的目录
```

`npm test` 会先把 `src/` 和 `test/` 编译到 `.test-build/`；那里面的东西都不会发布。假子进程在 [`test/fixtures/fake-pi.mjs`](test/fixtures/fake-pi.mjs)，它遵循 Pi 真实的事件时序（`turn_end`、`agent_end`、`agent_settled`、重试）和关闭行为，所以测试套件既不需要安装 Pi 也不需要联网。

`src/rpc-client.ts` 移植了 Pi 自带 RPC 客户端的部分代码（MIT），见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。

## 许可证

MIT
