# ClaudeTalk 工程概要

ClaudeTalk 是一个开源的 IM 到 Agent 的连接工具。它让用户可以在钉钉、飞书、Discord 等即时通信工具中，像聊天一样驱动本地或服务器上的 Claude Code / CodeFuse CLI 执行研发、排障、告警处理和多角色协作任务。

项目原生支持 Claude Code，并在现有工程中扩展了 CodeFuse CLI（`cfuse`）及其托管模式，包括 `codefuse`、`codefuse-cc`、`codefuse-cx`、`codefuse-cf`。用户可以用同一套 IM 交互入口，切换不同底层 Agent 引擎。

## 解决的问题

Claude Code、CodeFuse、Codex 类工具通常以命令行方式运行。ClaudeTalk 解决的是“如何把命令行 Agent 变成团队可协作的聊天机器人”：

- 用户不需要登录机器手工执行 CLI，在 IM 中发送消息即可触发 Agent。
- 告警平台可以通过 webhook 投递告警，自动拉起排障 Agent。
- 多个 profile 可以对应不同角色，例如 QA、研发、架构师、项目经理。
- 会话、角色、工具权限和执行结果都按 IM 会话隔离。
- Agent 的执行结果会自动回发到原始会话，适合群聊协作和告警闭环。

## 核心架构

ClaudeTalk 由三层组成：

```text
IM / Webhook
    ↓
Channel 层：钉钉、飞书、Discord、Webhook
    ↓
统一消息处理层：指令处理、会话管理、调用 Agent
    ↓
Agent 引擎层：claude / cfuse / cfuse --cc / cfuse --cx / cfuse --cf
    ↓
结果通过 Channel 回发 IM
```

关键代码位置：

| 模块 | 作用 |
| --- | --- |
| `src/cli.ts` | 命令行入口，负责 `--setup`、profile 管理、引擎设置 |
| `src/index.ts` | 运行时入口，创建 Channel，注册统一消息处理 handler |
| `src/channels/*` | 各 IM 平台接入层，负责消息收发和格式解析 |
| `src/core/claude.ts` | Agent 调用层，负责拉起 `claude` / `cfuse`、会话持久化、角色 prompt 组装 |
| `src/types.ts` | 配置、消息、Channel 接口类型定义 |

## 消息处理流程

一次普通消息或告警的处理流程如下：

1. 用户在 IM 中发送消息，或告警平台 POST 到 webhook。
2. Channel 层解析平台消息格式，提取文本、markdown、图片或文件信息。
3. Channel 调用统一的 `channel.onMessage()` handler。
4. 统一 handler 先处理内置指令，例如 `/new`、`/status`、`/thinking on`。
5. 普通消息进入 `callClaude()`。
6. `callClaude()` 根据 profile 配置选择 `claude` 或 `cfuse` 命令。
7. 子进程执行完成后，ClaudeTalk 读取结果并通过 Channel 回发。

其中“消息投递 handler”和“Agent handler”是两层概念：

- Channel handler 负责把 IM 消息投递给 ClaudeTalk。
- Agent handler 负责处理指令、拉起 Agent、收集结果并回发。

## 引擎支持

通过 `.claudetalk.json` 中的 `ccEngine` 配置选择底层引擎：

```json
{
  "profiles": {
    "qaagent1": {
      "channel": "dingtalk",
      "ccEngine": "codefuse-cx",
      "ccModel": "GLM-5.1",
      "subagentEnabled": true
    }
  }
}
```

支持的值：

| `ccEngine` | 实际命令 | 说明 |
| --- | --- | --- |
| `claude` | `claude -p` | 原生 Claude Code |
| `codefuse` | `cfuse -p` | CodeFuse CLI 默认模式 |
| `codefuse-cc` | `cfuse --cc` | CodeFuse 托管 Claude Code 模式 |
| `codefuse-cx` | `cfuse --cx exec` | CodeFuse 托管 Codex/CX 模式 |
| `codefuse-cf` | `cfuse --cf` | CodeFuse 托管 CF 模式 |

Claude 引擎支持原生 session resume 和原生 SubAgent。CodeFuse 系列引擎不一定具备完全相同的原生机制，ClaudeTalk 会在调用层做兼容。

## 角色与 SubAgent

ClaudeTalk 的 profile 可以理解为一个 IM 机器人角色。角色定义来自两处：

- `.claudetalk.json` 中的 `systemPrompt`
- `.claude/agents/{profile}.md`

当使用 Claude Code 且 `subagentEnabled: true` 时，ClaudeTalk 会把 `.claude/agents/{profile}.md` 转换为 Claude Code 原生 `--agents` 参数。这是 Claude Code 的原生 SubAgent 机制。

当使用 CodeFuse 系列引擎时，ClaudeTalk 会读取同一份角色定义，并把它转换为普通 prompt 前缀注入，例如：

```text
You are the "qaagent1" agent for this ClaudeTalk profile.
Follow this role instruction ...

<角色职责定义>

User task:
<用户消息或告警内容>
```

因此，Claude 引擎下是原生 SubAgent；非 Claude 引擎下是角色 prompt 注入。两者对用户的交互体验保持一致。

## 会话管理

ClaudeTalk 会把会话状态保存到工作目录下的 `.claudetalk-sessions.json`。会话 key 由以下信息组成：

```text
conversationId | workDir | profile | channel
```

这样可以确保不同群、不同私聊、不同角色、不同项目目录之间互不污染。

当前会话行为：

- Claude 引擎：保存 Claude Code 返回的 `session_id`，下次通过 `--resume` 继续。
- CodeFuse 系列：保存用户消息和助手回复，下一次调用时拼接成 `Conversation history` prompt。
- `/new` 或 `新会话`：清理当前会话，后续请求不再 resume 老会话，也不会注入旧历史 prompt。
- 会话有 2 小时有效期，超过后会被视为过期并重建。
- 每次拉起的 Agent 子进程也限制在 2 小时内，超时会终止并回发错误。

## Channel 能力

ClaudeTalk 通过 Channel 抽象接入不同 IM 平台。

| Channel | 输入方式 | 主要能力 |
| --- | --- | --- |
| 钉钉 | Stream / HTTP webhook / webhook websocket | 文本、markdown 告警、机器人回发 |
| 飞书 | 长连接 | 文本、图片、文件、群上下文 |
| Discord | Bot 消息事件 | 文本消息 |

钉钉 webhook 常用于告警场景。告警可以是 `text.content`，也可以是 `markdown.text`。解析失败时会打印诊断日志，说明为什么没有触发 Agent。

## 基本使用

### 安装

```bash
git clone https://github.com/blreay/claudetalk.git
cd claudetalk
npm install
npm run build
npm link
```

确保至少安装并配置了一个底层 Agent CLI：

```bash
claude --version
cfuse --version
```

### 初始化配置

在要作为 Agent 工作目录的项目中执行：

```bash
cd /path/to/project
claudetalk --setup --profile qaagent1
```

配置完成后会生成 `.claudetalk.json`。如果启用 SubAgent，还会生成：

```text
.claude/agents/{profile}.md
```

### 设置引擎

```bash
claudetalk --setcc claude --profile qaagent1
claudetalk --setcc codefuse-cx --profile qaagent1
claudetalk --setccmodel GLM-5.1 --profile qaagent1
```

设置后需要重启 ClaudeTalk 生效。

### 启动

启动全部 profile：

```bash
claudetalk
```

只启动指定 profile：

```bash
claudetalk --profile qaagent1
```

启动后，ClaudeTalk 会连接 IM 或启动 webhook server。用户在 IM 中发送消息后，会收到“正在处理”的确认消息，Agent 执行完成后结果会回发到同一会话。

## 常用聊天指令

| 指令 | 说明 |
| --- | --- |
| `/new` 或 `新会话` | 清空当前会话，后续不再复用旧上下文 |
| `/reset` 或 `清空记忆` | 同 `/new` |
| `/thinking on` / `/thinking off` | 控制是否回发 thinking 过程 |
| `/text on` / `/text off` | 控制是否回发中间文本输出 |
| `/status` | 查看当前实时输出设置 |
| `/help` 或 `帮助` | 查看帮助 |

## 告警接入方式

钉钉 webhook profile 示例：

```json
{
  "profiles": {
    "qaagent1": {
      "channel": "dingtalk",
      "ccEngine": "codefuse-cx",
      "ccModel": "GLM-5.1",
      "subagentEnabled": true,
      "botRequestSummaryEnabled": true,
      "webhook": {
        "listenAddress": "0.0.0.0:40000",
        "publicUrl": "https://example.com/dingtalk-channel/message",
        "webhookUrls": [
          "https://oapi.dingtalk.com/robot/send?access_token=xxx"
        ],
        "webhookSecret": "SECxxx"
      }
    }
  }
}
```

告警平台向 `publicUrl` POST 钉钉兼容消息体：

```json
{
  "msgtype": "markdown",
  "markdown": {
    "title": "节点巡检告警",
    "text": "## antchainbase 节点巡检告警\n\n**链任务ID：** 5200006\n\n- domain0 进程未运行"
  }
}
```

ClaudeTalk 会解析 `markdown.text`，拉起对应 profile 的 Agent，最后通过 `webhookUrls` 回发处理结果。

## 运行建议

- `.claudetalk.json` 包含 IM 凭据和 webhook secret，不要提交到公开仓库。
- CodeFuse CLI 需要避免交互式升级提示卡住后台进程。建议提前升级或在运行用户下设置跳过更新提示。
- webhook 告警最好携带稳定的 `conversationId`，例如按环境名或链任务 ID 生成，避免所有告警落到 `webhook-default`。
- 多 profile 并发运行时，注意不同机器人使用独立凭据和清晰的角色定义。
- Agent 工作目录就是启动 `claudetalk` 的目录，Agent 读写文件都会发生在该目录下。

## 一句话总结

ClaudeTalk 把 Claude Code / CodeFuse 这类命令行 Agent 封装成可在 IM 中使用的团队机器人：IM 负责交互和协作，ClaudeTalk 负责消息路由、角色注入、会话管理和结果回发，底层 Agent 负责真正的代码、排障和任务执行。
