# dsh-pi-agent

把 [Pi coding agent](https://github.com/earendil-works/pi)（npm 包 [`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)）作为**子代理引擎**跑在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（npm 包 [`@deepseek-ai/dsh`](https://www.npmjs.com/package/@deepseek-ai/dsh)）里：一个 DSH `SubagentProvider` 插件，驱动无头的 `pi --mode rpc` 子进程，让绑定它的 DSH 委派工具（以及任何调用 `ctx.subagents.startActivation(...)` 的代码）可以把任务委派给 Pi。

> **在找以下任何一个？**
> - *"怎么在 DeepSeek Harness 里把任务委派给 pi？"*——来对地方了。
> - *"在 DSH 里接 Claude Code / Codex 子代理？"*——DSH 已经原生支持；本插件只是用同样的方式把 pi 加为一个引擎选项。
> - *"只配一个镜像名就把 pi 跑在容器里，并让模型按任务挑镜像、挂载或模型？"*——见下文 [`container`](#在容器里运行-pi) 与 [`profiles`](#配置档模型按次挑选的设置)。
> - *"给 pi 子代理一份网页里能看到的转录？"*——`mirrorSession` 把每次运行镜像成一个真实的 DSH 会话；配合随包的 UI 补丁，它能像进程内子代理一样从 subagent 目录里打开。

```
DSH subagent 工具 / startActivation
        │
dsh-pi-agent  (本插件：provider + rpc 客户端 + 转录镜像)
        │  spawn + stdio 上的 JSONL：`pi` 本身，或 `<runtime> run … <image>`
        │  命令：set_model / set_thinking_level / prompt / abort
        ▼
pi --mode rpc   (Pi agent loop，一次性：在独立进程里，或在独占的容器里)
```

每次委派都在委派调用的工作目录里启动一个全新的无头子进程（DSH 为该调用解析出的 cwd，不一定是父会话的初始目录）：纯 Pi 系统提示词、它自己的工具（`read`/`bash`/`edit`/`write`）、它自己发现的 `AGENTS.md`。父会话的对话、人格和工具面一概不跨进程边界——`inheritsParentContext: false`，零提示词碰撞。DSH 主循环不受影响：本插件从不调用 `ctx.agents.setFactory`。

## 为什么

Pi 是一个极简 harness：约 300 token 的系统提示词、四个工具、会话中途零注入。DSH 是一个插件化平台：持久会话、策略、审批链和完整的提示词组装注册表。本插件给委派出去的任务套上 **DSH 的工程外壳，里面仍是 Pi 的纯净引擎**：子进程里的模型看到的，与在同一目录直接运行 `pi` 完全一致——没有额外的提示词段落，没有额外的工具，没有隐藏的 reminder。

## provider 支持什么

- **按次路由模型**——`capabilities.agentOptions`：委派调用（或本 provider 的 `model` 配置，或配置档的 `model`）指定了 `provider/model` 时，子进程在收到 prompt 之前先通过 Pi 的 `set_model` 改路由；路由未知则退回 Pi 的默认模型，并在宿主日志里记一条警告。思考级别紧随其后，以 `set_thinking_level` 下发。
- **模型参数按 Pi 实际生效的样子上报**——Pi 会把思考级别截到所选模型支持的范围内（定义里没有 `reasoning` 的模型只有 `off`），却照样应答 `success`。provider 会把级别读回来，于是没被 Pi 采纳的级别在宿主日志里是一条警告，而不是无声无息的 `off`。
- **模型按次挑选的配置档**——配置了 `profiles` 时的 `capabilities.agentPreset`：配置档是部署方写下的一组有名字的模型与容器设置，委派用 `agent_preset` 点名其一——这是 DSH 委派工具放行给 provider 的唯一参数。模型在镜像、挂载、网络、模型和思考级别之间挑，别的什么都改不了。
- **容器模式**——配置了 `container` 时，provider 启动容器运行时来代替 `piPath`：一次运行一个容器，用所指的镜像，工作目录挂载在它自己的路径上。不用包装脚本，不用 compose 文件——镜像就是全部配置。
- **优雅取消**——`dispose()` 与委派调用的 abort 信号都先经 Pi 的 `abort` 命令停止运行（prompt 尚未发出的取消不会启动任何子进程）；teardown 再对子进程整组升级 SIGTERM → SIGKILL，卡死的子进程或 pi 外面的 wrapper 脚本都无法存活。
- **优雅中止**——`abort` 停止运行而不杀进程；provider 返回子进程此时已产出的 assistant 文本，`stopReason: 'aborted'`。在 prompt 发出之前就被取消的运行不会启动子进程。
- **上报 Pi 侧失败**——Pi 结束一次失败的轮次和结束一次成功的轮次完全一样，失败只体现在最后一条 assistant 消息上。Pi 侧失败的运行（重试耗尽）以 `stopReason: 'error'` 结束，Pi 的错误文本写在 `diagnostic` 里，而不会把早先的文本当成结果交出去。Pi 自动重试或继续（自动压缩）的运行会等到它真正结束。
- **暴露启动失败**——`pi` 启动不了（`piPath` 不对、包装脚本拉不起来）时，运行立即以 spawn 错误失败；子进程的 stderr 和退出信息进入宿主日志。
- **有界收尾**——每次运行都以关闭子进程的 stdin 并向它的进程组发信号结束：先 SIGTERM，短暂的宽限期内没有退出则升级为 SIGKILL。信号发给整个进程组，所以即使包装脚本或容器既不转发信号、也不把 stdin 的结束传下去，背后真正运行的 Pi 也会被停掉。SIGKILL 结束的是运行时自己的进程，不是它启动的东西，所以插件自己启动的容器会在那时按插件给它起的名字被删除。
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
| `piPath` | `string` | `'pi'` | Pi 可执行文件；从 `PATH` 解析（也可以是包装脚本）。配置了 `container` 时不读 |
| `cwd` | `string` | — | 子进程工作目录的覆盖值；省略时，子进程起始于委派调用的工作目录——DSH 为该调用解析出的 cwd，而非父会话的初始目录 |
| `model` | `string` | — | 每次运行的模型路由（`provider/model`）；配置档的模型，或调用自己指定的模型，优先 |
| `thinkingLevel` | `string` | — | 每次运行的 Pi 思考级别（`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`）；配置档的级别，或调用指定的 reasoning effort，优先。省略则用 pi 自己的默认值 |
| `args` | `string[]` | — | 追加给每次 pi 调用的额外 CLI 参数（例如 `--append-system-prompt <file>` 会给每个子进程注入一段系统提示词） |
| `timeoutMs` | `number` | `600000` | 一次运行的最大墙钟时间 |
| `commandTimeoutMs` | `number` | `30000` | Pi 应答一条 RPC 命令的最长时间；扩展加载慢的 Pi 可以调大 |
| `mirrorSession` | `boolean` | `true` | 把运行镜像成一个可检查的 DSH 会话 |
| `container` | `object` | — | 让插件启动容器来跑 pi：[在容器里运行 pi](#在容器里运行-pi) |
| `profiles` | `object` | — | 有名字的模型与容器设置，模型按次用 `agent_preset` 挑选：[配置档](#配置档模型按次挑选的设置) |

要把模型字段直接暴露在工具上，给 `tool-subagent` 设 `modelSelection: true`（需要 provider 声明 `agentOptions` 能力，本 provider 已声明）。这些字段指的是 DSH 认识的路由——要按宿主的模型选择设置、或父代理自己的路由来核对——所以只有 pi 认识的 provider 没法这样选：模型参数请放在[配置档](#配置档模型按次挑选的设置)上。

### 包装脚本与容器

`piPath` 可以指向一个启动脚本而不是 `pi` 二进制——[`bin/pi-docker`](bin/pi-docker) 就是一个在容器里跑 pi 的脚本。想由插件自己启动并配置容器，见下文[在容器里运行 pi](#在容器里运行-pi)。包装脚本要满足两点：

- **用普通管道，不要伪终端。** 伪终端的行规则会把输入行截断在 4096 字节，而 `prompt` 命令把整个任务放在一行里发送，更长的任务到不了 Pi 那里。这时 Pi 会应答说命令无法解析，运行立即以说明原因的 diagnostic 失败——而不是挂到 `timeoutMs`。（`podman run -i` 是对的；加 `--tty`，或者 compose 服务里写 `tty: true`，就不对。）
- **收尾要够得着 Pi。** 客户端先关闭子进程的 stdin，再向它的进程组发信号。任何使用管道 stdio 的包装脚本都会把 stdin 的结束传下去，信号也会到达包装脚本启动的一切；包装脚本自己不必转发信号。（脚本里用 `exec` 启动真正的命令仍然是最干净的做法。）

包装脚本往 stdout 打印的非 JSON 行（比如横幅）会被上报到宿主日志，然后忽略。

以 Pi 自己的斜杠命令开头的任务会被派给那个扩展命令而不是被执行，委派以说明原因的 diagnostic 失败；RPC 的 `prompt` 命令没有关闭命令展开的开关。

### 在容器里运行 pi

配置了 `container`，每次运行就启动镜像而不是 `piPath`：

```yaml
- insert:
    - id: subagent-pi
      name: 'dsh-pi-agent'
      config:
        providerName: pi
        mirrorSession: true
        container:
          image: localhost/pi:1.10.0     # 配置就是它：一个入口是 pi 的镜像
          network: host
          memory: 6g
          envFile: ['/srv/pi/.env']      # 给 pi 从环境变量里读的密钥

    # （委派工具同上：tool-subagent 绑定到 provider `pi`）
```

一次运行一个容器，启动它的命令行长这样——宿主日志里记着每次运行的确切那一条：

```
podman run --rm -i --pull never --name dsh-pi-<id> \
  --label dsh-pi-agent=pi --label dsh-pi-agent.run=<run id> \
  -v <cwd>:<cwd> -w <cwd> \
  -v ~/.pi/agent/auth.json:/root/.pi/agent/auth.json     # 以及 models.json、trust.json、skills：宿主上有的那些
  [-v host:container[:options] …] [-e NAME …] [--env-file FILE …] \
  [--network MODE] [--memory LIMIT] [--shm-size SIZE] [--cpus N] [extraArgs …] \
  <image> --mode rpc --no-session [args]
```

| 键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `image` | `string` | —（必填） | 要运行的镜像。它的入口要能接 pi 的参数（`--mode rpc …`），pi 镜像都是这样 |
| `command` | `string[]` | 镜像的入口 | 用来代替入口运行的东西：入口不是 pi 的镜像写 `['pi']`。其后的项是参数，排在 pi 自己的参数之前 |
| `runtime` | `string` | `PATH` 上先找到的 `podman`、`docker` | 运行时的可执行文件：`PATH` 上的名字，或一个路径 |
| `agentDir` | `string \| false` | `'/root/.pi/agent'` | 宿主的 pi agent 目录挂到容器里的位置：`auth.json`、`models.json`、`trust.json` 和 `skills`，宿主上有哪个挂哪个。`false` 一个都不挂 |
| `mounts` | `string[]` | — | 额外的绑定挂载，`host[:container[:options]]`。宿主一侧的 `~` 会展开；不写容器路径，就挂在它的宿主路径上。宿主路径必须存在，且是文件或目录 |
| `env` | `object` | — | 给 pi 的变量，按名和值。它们经运行时自己的环境进容器，从不出现在命令行上——同一用户的任何进程都读得到命令行 |
| `envFile` | `string[]` | — | 运行时从中读取 `KEY=VALUE` 行的文件（`--env-file`） |
| `passEnv` | `string[]` | — | 按名字透传的宿主变量；宿主上没设的不传 |
| `network` | `string` | 运行时的默认值 | `--network` 模式，例如 `host` 或 `none` |
| `memory` | `string` | — | `--memory` 上限，例如 `6g` |
| `shmSize` | `string` | — | `--shm-size`，例如 `1g` |
| `cpus` | `number` | — | `--cpus` 上限 |
| `pull` | `string` | `'never'` | `--pull` 策略。`never`：镜像必须已存在本地，不在的话运行立刻以一条明明白白的错误失败。`missing`：由运行时拉取。`always`：运行时检查有没有更新的 |
| `extraArgs` | `string[]` | — | 原样的 `run` 参数，紧挨在镜像之前，留给上面各键覆盖不到的（`--device`、`--security-opt`……） |

**工作目录**以它自己的路径绑定挂载，所以 pi 在容器里报出的路径在宿主上是同一个，父会话能打开子代理写下的东西。rootless podman 下，容器里的 root 就是运行它的那个用户，子代理写的文件在宿主上归该用户所有；root 守护进程下则归 root。

**凭据**来自宿主 pi 存放它们的地方：宿主 pi agent 目录（`~/.pi/agent`，或 `PI_CODING_AGENT_DIR`）里的 `auth.json`、`models.json`、`trust.json` 和 `skills` 会挂进容器。`settings.json` 是特意不挂的——它配置的是宿主上的 pi（扩展、按键、默认 provider），而容器里未必有它需要的东西；默认 provider 要紧时，用 `model`（或配置档的 `model`）把模型点名。pi 从环境变量读的密钥——`models.json` 里引用变量的 `apiKey`、存在 agent 目录之外的 token——要显式传进去：`envFile`、`env` 或 `passEnv`。文件都挂了却报 "No API key found"，就是这个。

**收尾。**`--rm` 在 pi 退出时删除容器，常规路径都在此列：运行时把 SIGTERM 转给 pi，pi 退出。SIGKILL 结束的是运行时自己的进程，不是它启动的东西，所以到了这一步插件按它给容器起的名字把容器删掉——`podman rm -f -t 0`，因为 podman 不带 `-t` 的 `rm -f` 会先给一个刚刚无视过 SIGTERM 的容器再等上 10 秒才发 SIGKILL（docker 和 nerdctl 的 `rm -f` 则是立刻杀）。删除失败是宿主日志里的一条警告。每个容器都带标签 `dsh-pi-agent=<provider 名>`：`podman ps -a --filter label=dsh-pi-agent` 能看到还留着什么。

**运行时。**找不到运行时插件就拒绝加载——没有运行时的宿主是部署上的错，不该等到某次运行才失败。DSH 作为服务运行时，算数的是那个服务的 `PATH`；不一样时在 `runtime` 里写绝对路径。本仓库的测试只覆盖 podman（rootless，6.2，配 pi 1.10 的镜像）；docker 和 nerdctl 用同一套参数，未测试。

其余一切——转录镜像、中止、命令期限、`args`、[模型参数](#模型参数)——在容器内外没有分别。

### 配置档：模型按次挑选的设置

配置档是一组有名字的模型与容器设置，由部署方写下；每次委派挑一个。能变的只有配置档写明的——模型是在部署方自己的选项里挑，别的什么都不行。

```yaml
    - id: subagent-pi
      name: 'dsh-pi-agent'
      config:
        providerName: pi
        container:
          image: localhost/pi:1.10.0
          envFile: ['/srv/pi/.env']
        profiles:
          tools:                          # 一个装了更多东西的镜像，外加一份值得留着的缓存
            container:
              image: localhost/pi:extended
              mounts: ['~/.cache:/root/.cache']
          offline:                        # 不联网，小一点的模型，思考低
            model: tianyi/Xing4.1-Preview
            thinkingLevel: low
            container:
              network: none

    - id: tool-subagent-pi
      name: '@deepseek-ai/dsh-tool-subagent'
      config:
        provider: pi
        toolName: subagent_pi
        modelSelection: false
        maxDepth: 'provider-managed'
        allowedAgentPresets: [tools, offline]   # 提供给模型挑的 id
        # agentPreset: tools                     # 可选：调用不点名时用的配置档
```

| 键 | 类型 | 说明 |
| --- | --- | --- |
| `model` | `string` | 跑在这个配置档上的 Pi 模型路由（`provider/model`） |
| `thinkingLevel` | `string` | 跑在这个配置档上的 Pi 思考级别 |
| `container` | `object` | 配置档对 `container` 设置的改动。`mounts`、`envFile`、`passEnv` 和 `extraArgs` 追加在基础设置之后，`env` 并入其中，其余每一项（`image`、`network`、`memory`、`agentDir`……）取代基础设置的。需要配置了 `container` |

配置了 `allowedAgentPresets`，委派工具就多出一个 `agent_preset` 参数——枚举恰好是这些 id。点名了别的，工具拒绝；不点名，就跑在 provider 自己的设置上，或者设了 `agentPreset` 时跑在它上头。随之而来两个前提：DSH profile 里要挂 agent-presets 服务（`@deepseek-ai/dsh-agent-preset-registry`，标准 web profile 的一部分——没有它工具拒绝加载；要是工具先于注册表加载，它会报出来，给工具条目加 `inject: [agentPresets]` 让它等）；id 必须是这个 provider 自己的配置档——工具上配了 `allowedAgentPresets` 而 provider 没有 `profiles`，工具会拒绝这个 provider。这些 id 不必在 DSH 的 preset 注册表里登记：本 provider 自己解析它们。

工具来自 bundle（如上，本包的补丁）、而 `allowedAgentPresets` 是在 profile 的 `cordis.patch.yml` 里加的时候，同 `id` 的条目会**整个替换**工具的 `config`——DSH 的补丁层按键合并，`config` 内部不再合并——所以覆盖条目要把 bundle 里的键一并写上：

```yaml
- id: tool-subagent-pi
  config:
    provider: pi
    toolName: subagent_pi
    modelSelection: false
    maxDepth: 'provider-managed'
    allowedAgentPresets: [tools, offline]
```

只写 `allowedAgentPresets` 的话，工具加载失败：`$.provider missing required value`。

模型看到的只有这些 id——DSH 对这个参数的描述是通用的——所以配置档按它给子代理的东西取名，并在父代理读指令的地方（`AGENTS.md`、它的 preset）说明各自是做什么的。没有 `container` 时配置档在宿主 pi 上同样可用：只带模型参数。

### 模型参数

pi 跑哪个模型、想多深，由三处决定——最左边设了的说了算：

| | 调用（`agentOptions`） | 配置档 | provider 的配置 |
| --- | --- | --- | --- |
| 模型 | `provider` + `model` | `model` | `model` |
| 思考级别 | `reasoningEffort` | `thinkingLevel` | `thinkingLevel` |

- 模型是 pi 的路由（`provider/model`），在 prompt 之前以 `set_model` 下发。pi 不认识的路由在宿主日志里上报，并保留 pi 的默认模型。
- 思考级别是 pi 的那几个——`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`——紧随模型之后以 `set_thinking_level` 下发。调用给的 `reasoningEffort` 是这些名字之一时算数（DSH 的 `none` 就是 pi 的 `off`）；别的 id 会上报，并顺延使用下一顺位的级别。
- "调用"携带的是配在工具自身上的 `agentOptions`——因此压过所有配置档。开了 `modelSelection: true` 时，模型自己填的 `provider`/`model`/`reasoning_effort` 也算调用的，宿主设置里的默认子模型路由同样算，而那是 DSH 的路由，pi 多半不认识；把 `modelSelection` 关着，调用就只有工具的 `agentOptions`，别无其他。
- **没有输出上限**——Pi RPC 1.11.0 无法限制子进程的输出，所以 `agentOptions` 只接受 `provider`、`model` 和 `reasoningEffort`：调用若还设了 `maxTokens`，会立刻以点名该参数的方式报错失败，而不是把上限悄悄丢掉。
- Pi 会把级别截到所选模型支持的范围内——定义里没有 `reasoning` 的模型只有 `off`；`xhigh` 和 `max` 需要显式映射——却照样应答 `success`。provider 在设置之后把级别读回来，并告警：`thinking level "high" was asked for, but pi set "off" for tianyi/Xing4.1-Preview …`。模型确实支持推理的话，该改的是它的定义（pi 的 `models.json` 里写 `"reasoning": true`）。

### 在 DSH UI 里打开 pi 转录

DSH 原生 web UI（到 `dsh-v0.4.0-alpha.1` 为止）把 subagent 目录里的每个外部运行都列成不可点击的静态行，无法打开，而且从头到尾显示为未运行。[`release-dsh-v0.3.0-rc.1.patch`](release-dsh-v0.3.0-rc.1.patch) 改掉了这一点，另外还带着本包依赖的两处 DSH 改动：

- provider 写入了真实子会话的外部运行——`mirrorSession` 对每次 pi 运行都会这样做——会像进程内子代理一样被列出和打开：运行中/已完成状态、耗时、token 总量，以及在目录和活动流里的点击跳转；
- 子会话的侧栏聊天多了一条父子面包屑，可以链回父会话。

补丁涉及 DSH 的四个包：

- `ui-subagent`（客户端）：上面两条。
- `api-session-controller`（宿主）：`sessionController.setExternalRunning(sessionId, running)`。会话只有在真实 Agent 运行时才算运行，而 pi 的镜像会话没有 Agent——provider 通过它声明运行的进行状态，面板的运行状态随之变化。
- `subagent` 和 `tool-subagent`（宿主）：委派工具新增可选的 `description` 配置键，provider 也可以暴露可选的 `description`；二者都放在工具描述的最前面，让模型能区分措辞相同的工具。配置值优先于 provider 的，留空则回落到 provider 的。

没有这个补丁时，镜像仍然会把转录写进会话存储——但目录里的点击入口、镜像运行的实时状态、以及工具描述的增强都不可用，配了 `description` 的工具可能退回通用描述。

把补丁打到 DSH 源码检出上，然后照常从该检出重新构建 `ui-subagent`、`api-session-controller`、`subagent` 和 `tool-subagent`：

```bash
git -C <deepseek-harness> apply <path-to-dsh-pi-agent>/release-dsh-v0.3.0-rc.1.patch
```

补丁文件保留了历史文件名；它只包含本插件依赖的 DSH 改动——该补丁文件包含的十二个文件——并且已与打了本地补丁的 `dsh-v0.4.0-alpha.1` 检出反向校验匹配。请打到该 release 的干净检出上，而不是已带其他本地改动的检出。改动 DSH 之后用 `git -C <deepseek-harness> diff HEAD > release-dsh-v0.3.0-rc.1.patch` 重新生成。

## 环境要求

- Node.js 以你所用的 DSH 版本的要求为准（`@deepseek-ai/dsh` 0.4.0-alpha.1 声明的是 `^24.22.3 || >=26.13.1`）
- [`pi`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)（`npm i -g @earendil-works/pi-coding-agent`）在 `PATH` 上（或传入 `piPath`）——容器模式下不需要，镜像自带。建议用 0.87 及以上：更早的版本没有 `agent_settled` 事件，每次运行会在结束两秒后才结算。
- 容器模式：DSH 运行时的 `PATH` 上有 `podman` 或 `docker`（或用 `container.runtime` 指名），且镜像已存在本地。
- [DSH](https://www.npmjs.com/package/@deepseek-ai/dsh)（`npm i -g @deepseek-ai/dsh`），profile 需暴露 `sessions` 与 `subagents` 服务（标准 subagent 装配）
- peer 依赖：`@deepseek-ai/cordis`、`@deepseek-ai/schemastery`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-session`、`@deepseek-ai/dsh-subagent`

相关：[pi 生态](https://github.com/earendil-works/pi)里还有 [pi-gui](https://github.com/minghinmatthewlam/pi-gui)、[pi-hosts](https://github.com/hunvreus/pi-hosts)、[pi-zentui](https://www.npmjs.com/package/pi-zentui)；DSH 已原生把 [Claude Code](https://www.npmjs.com/package/@deepseek-ai/dsh-subagent-claude-code) 和 [Codex](https://www.npmjs.com/package/@deepseek-ai/dsh-subagent-codex) 桥接为子代理引擎——dsh-pi-agent 用同样的方式加上了 **pi**。

## 开发

```bash
npm install
npm run typecheck   # tsc --noEmit，针对 devDependencies 里的 DSH 版本
npm test            # node:test，对着一个按脚本行事的假 `pi --mode rpc` 子进程
npm run build       # 产出 dist/，唯一会发布的目录
```

`npm test` 会先把 `src/` 和 `test/` 编译到 `.test-build/`；那里面的东西都不会发布。假子进程在 [`test/fixtures/fake-pi.mjs`](test/fixtures/fake-pi.mjs)，它遵循 Pi 真实的事件时序（`turn_end`、`agent_end`、`agent_settled`、重试）和关闭行为；容器测试对着一个仿 podman 的假运行时跑（[`test/fixtures/fake-runtime.mjs`](test/fixtures/fake-runtime.mjs)）。测试套件既不需要安装 Pi，也不需要容器运行时或联网。

[`test/e2e-container.mjs`](test/e2e-container.mjs) 才是真东西——podman、一个 pi 镜像，第一部分会发出一次真实 prompt——不在 `npm test` 里。它加载的是 `dist/`，所以先构建：

```bash
npm run build
PI_E2E_ENV_FILE=/path/to/pi.env node test/e2e-container.mjs [image]   # PI_E2E_PARTS=2,3 不发真实 prompt
```

它覆盖：挂上工作目录的真实运行、配置档换镜像、经 RPC 应答的模型参数，以及一个只有 SIGKILL 才停得下的容器——并且不能留下任何东西。

[`test/e2e-dsh-stack.mjs`](test/e2e-dsh-stack.mjs) 换成把插件放进真实的 DSH 栈里——一个构建好的 `deepseek-harness` 检出的委派工具、preset 注册表和 subagent seam——假运行时顶替 podman，核对模型用 `agent_preset` 点的配置档确实到了 provider：

```bash
PI_E2E_DSH_ROOT=/path/to/deepseek-harness node test/e2e-dsh-stack.mjs
```

`src/rpc-client.ts` 移植了 Pi 自带 RPC 客户端的部分代码（MIT），见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。

## 许可证

MIT
