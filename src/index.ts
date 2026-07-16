/**
 * ClaudeTalk 启动入口
 * 根据 profile 配置的 channel 类型，创建对应的 Channel 实例并启动
 */

import { getChannelDescriptor } from './channels/index.js'
import { callClaude, clearSession, createLogger, findLastActivePrivateSession, getRealtimeOptions, loadConfig, log, updateRealtimeOptions } from './core/claude.js'
import { closeLogFile, initLogFile } from './core/logger.js'
import type { Channel, ChannelMessageContext, ClaudeTalkConfig } from './types.js'

export interface StartBotOptions {
  workDir: string
  profile?: string
}

// 内置指令列表
const RESET_COMMANDS = new Set(['新会话', '清空记忆', '/new', '/reset'])
const HELP_COMMANDS = new Set(['/help', '帮助'])
const AGENT_START_ACK = '👍 收到，正在处理...'
const MAX_USER_VISIBLE_ERROR_BYTES = 4000
const BOT_REQUEST_RESPONSE_FORMAT_INSTRUCTION = [
  '',
  '---',
  '',
  '输出格式要求：',
  '1. 先用“问题概要：”开头，简要概括本次请求要解决的问题。',
  '2. 然后输出一行仅包含 20 个等号的醒目分隔线：====================。',
  '3. 分隔线后再给出完整答案。',
].join('\n')

const HELP_TEXT = [
  '🤖 **ClaudeTalk 指令帮助**',
  '',
  '- **新会话** 或 **/new** — 清空当前会话记忆，开启全新对话',
  '- **清空记忆** 或 **/reset** — 同上',
  '- **帮助** 或 **/help** — 显示本帮助信息',
  '',
  '**实时输出控制**',
  '- **/thinking on|off** — 开关思考过程输出',
  '- **/text on|off** — 开关文本内容输出',
  '- **/status** — 查看当前输出设置',
  '',
  '发送其他任意消息将由 Claude Code 处理。',
].join('\n')

/**
 * 解析斜杠命令
 * 返回 { command, arg } 或 null（不是命令）
 */
function parseSlashCommand(message: string): { command: string; arg: string } | null {
  const match = message.match(/^\/(\w+)(?:\s+(.*))?$/)
  if (!match) return null
  return { command: match[1].toLowerCase(), arg: (match[2] ?? '').trim() }
}

function shouldUseBotRequestResponseFormat(context: ChannelMessageContext, config: ClaudeTalkConfig): boolean {
  return config.botRequestSummaryEnabled === true && (context.source === 'webhook' || context.senderType === 'bot')
}

function appendBotRequestResponseFormatInstruction(content: string): string {
  return `${content.trimEnd()}${BOT_REQUEST_RESPONSE_FORMAT_INSTRUCTION}`
}

function toUserVisibleError(error: unknown): string {
  const rawMessage = error instanceof Error ? error.message : String(error)
  const firstLine = rawMessage.split(/\r?\n/, 1)[0] || rawMessage
  const detail = truncateUtf8(firstLine, MAX_USER_VISIBLE_ERROR_BYTES)
  const suffix = Buffer.byteLength(firstLine, 'utf8') > MAX_USER_VISIBLE_ERROR_BYTES
    ? '\n\n详细错误过长，已写入本地 ClaudeTalk 日志。'
    : '\n\n详细错误请查看本地 ClaudeTalk 日志。'
  return `${detail}${suffix}`
}

function truncateUtf8(content: string, maxBytes: number): string {
  if (Buffer.byteLength(content, 'utf8') <= maxBytes) return content

  let result = ''
  let bytes = 0
  for (const char of content) {
    const charBytes = Buffer.byteLength(char, 'utf8')
    if (bytes + charBytes > maxBytes) break
    result += char
    bytes += charBytes
  }
  return `${result}...`
}

/**
 * 根据配置创建对应的 Channel 实例
 * 通过注册表查找对应的 ChannelDescriptor，调用其 create 工厂方法
 */
function createChannel(channelType: string, config: ClaudeTalkConfig, workDir: string, profileName?: string): Channel {
  const descriptor = getChannelDescriptor(channelType)
  if (!descriptor) {
    throw new Error(`不支持的 channel 类型: ${channelType}，请检查配置文件中的 channel 字段`)
  }

  // 取出该 Channel 的嵌套配置（如 config.dingtalk、config.discord）
  const channelConfig = (config[channelType] ?? {}) as Record<string, string>

  // 校验必填字段
  for (const field of descriptor.configFields) {
    if (field.required && !channelConfig[field.key]) {
      throw new Error(
        `${channelType} 配置缺失字段 "${field.key}"，请在 profile.${channelType}.${field.key} 中填写`
      )
    }
  }

  // 将 profile 级别的通用字段注入到 channelConfig，供 Channel 实现使用
  const enrichedChannelConfig: Record<string, string> = {
    ...channelConfig,
    ...(profileName ? { profileName } : {}),
    ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
    workDir, // 注入工作目录，用于存储项目级别的配置文件（如 chat-members.json）
    ...(config.webhook ? { webhook: JSON.stringify(config.webhook) } : {}),
  }

  return descriptor.create(enrichedChannelConfig)
}

/**
 * 启动 Bot
 */
export async function startBot(options: StartBotOptions): Promise<void> {
  const { workDir, profile } = options

  // 初始化日志文件（per-profile 独立日志）
  initLogFile(workDir, profile)

  const config = loadConfig(workDir, profile)
  if (!config) {
    throw new Error(`找不到配置，请先运行 claudetalk --setup${profile ? ` --profile ${profile}` : ''}`)
  }

  const channelType = config.channel ?? 'dingtalk'
  const channel = createChannel(channelType, config, workDir, profile)
  const logger = createLogger(channelType, profile)

  logger(`[startBot] Starting channel=${channelType}, workDir=${workDir}`)

  // 注册进程退出时的日志文件关闭
  process.on('SIGINT', () => {
    logger('[startBot] Received SIGINT, shutting down...')
    closeLogFile()
    process.exit(0)
  })

  process.on('SIGTERM', () => {
    logger('[startBot] Received SIGTERM, shutting down...')
    closeLogFile()
    process.exit(0)
  })

  process.on('exit', () => {
    closeLogFile()
  })

  // 注册统一消息处理器
  channel.onMessage(async (context: ChannelMessageContext, message: string) => {
    // 去掉飞书群聊中的 @机器人 前缀（如 "@_user_1 /new" → "/new"）
    const strippedMessage = message.replace(/^@\S+\s*/, '').trim()
    const command = strippedMessage.toLowerCase()

    // 内置指令：清空会话（使用原始消息判断，不受 processedMessage 影响）
    if (RESET_COMMANDS.has(command)) {
      const hadSession = clearSession(context.conversationId, workDir, profile, channelType)
      const replyText = hadSession
        ? '🔄 已清空当前会话记忆，下次发消息将开启全新对话。'
        : '💡 当前没有活跃的会话记忆，发消息即可开始新对话。'
      await channel.sendMessage(context.conversationId, replyText, context.isGroup, context.source)
      return
    }

    // 内置指令：帮助（使用原始消息判断，不受 contextMessage 影响）
    if (HELP_COMMANDS.has(command)) {
      await channel.sendMessage(context.conversationId, HELP_TEXT, context.isGroup, context.source)
      return
    }

    // 斜杠命令：实时输出控制
    const slashCmd = parseSlashCommand(strippedMessage)
    if (slashCmd) {
      const { command: cmd, arg } = slashCmd

      // /thinking on|off
      if (cmd === 'thinking') {
        if (arg === 'on' || arg === 'off') {
          const newOptions = updateRealtimeOptions(
            context.conversationId, workDir,
            { showThinking: arg === 'on' },
            profile, channelType
          )
          const status = newOptions.showThinking ? '✅ 已开启' : '❌ 已关闭'
          await channel.sendMessage(context.conversationId, `思考过程输出：${status}`, context.isGroup, context.source)
        } else {
          await channel.sendMessage(context.conversationId, '用法: /thinking on 或 /thinking off', context.isGroup, context.source)
        }
        return
      }

      // /text on|off
      if (cmd === 'text') {
        if (arg === 'on' || arg === 'off') {
          const newOptions = updateRealtimeOptions(
            context.conversationId, workDir,
            { showText: arg === 'on' },
            profile, channelType
          )
          const status = newOptions.showText ? '✅ 已开启' : '❌ 已关闭'
          await channel.sendMessage(context.conversationId, `文本内容输出：${status}`, context.isGroup, context.source)
        } else {
          await channel.sendMessage(context.conversationId, '用法: /text on 或 /text off', context.isGroup, context.source)
        }
        return
      }

      // /status
      if (cmd === 'status') {
        const currentOptions = getRealtimeOptions(context.conversationId, workDir, profile, channelType)
        const statusText = [
          '**当前输出设置**',
          `- 思考过程: ${currentOptions.showThinking ? '✅ 开启' : '❌ 关闭'}`,
          `- 文本内容: ${currentOptions.showText ? '✅ 开启' : '❌ 关闭'}`,
        ].join('\n')
        await channel.sendMessage(context.conversationId, statusText, context.isGroup, context.source)
        return
      }
    }

    // 调用 Claude Code CLI 处理消息
    try {
      await channel.sendMessage(context.conversationId, AGENT_START_ACK, context.isGroup, context.source).catch((err) => {
        logger(`[onMessage] Failed to send start ack: ${err}`)
      })

      // 用于跟踪已发送的进度消息，避免重复发送相同内容
      let lastSentMessage = ''

      // 获取当前会话的实时输出选项
      const realtimeOptions = getRealtimeOptions(context.conversationId, workDir, profile, channelType)

      const shouldFormatBotRequest = shouldUseBotRequestResponseFormat(context, config)
      const agentMessage = shouldFormatBotRequest
        ? appendBotRequestResponseFormatInstruction(message)
        : message
      const agentProcessedMessage = shouldFormatBotRequest && context.processedMessage
        ? appendBotRequestResponseFormatInstruction(context.processedMessage)
        : context.processedMessage

      const replyText = await callClaude({
        message: agentMessage,
        conversationId: context.conversationId,
        workDir,
        isGroup: context.isGroup,
        userId: context.userId,
        profile,
        channel: channelType,
        processedMessage: agentProcessedMessage,
        realtimeOptions,
        onProgress: (progressMessage: string) => {
          // 避免发送重复内容
          if (progressMessage !== lastSentMessage) {
            lastSentMessage = progressMessage
            logger(`[onProgress] Sending progress message (${progressMessage.length} chars)`)
            // 异步发送，不等待结果
            channel.sendMessage(context.conversationId, progressMessage, context.isGroup, context.source).catch((err) => {
              logger(`[onProgress] Failed to send progress: ${err}`)
            })
          }
        },
      })
      logger(`[onMessage] Claude reply (first 200 chars): "${(replyText || '').substring(0, 200)}"`)
      // 如果 replyText 非空，则发送（表示已发送过 result 类型的 message）
      if (replyText) {
        await channel.sendMessage(context.conversationId, replyText, context.isGroup, context.source)
      }
    } catch (error) {
      logger(`[ERROR] ${error}`)
      const errorText = `处理消息时出错: ${toUserVisibleError(error)}`
      await channel.sendMessage(context.conversationId, errorText, context.isGroup, context.source).catch(() => {})
    }
  })

  await channel.start()
  logger(`[startBot] ${channelType} Bot 已启动`)

  // 连接成功后发上线通知
  if (channel.sendOnlineNotification) {
    const lastSession = findLastActivePrivateSession(workDir, channelType, profile)
    await channel.sendOnlineNotification(lastSession?.userId || '', workDir).catch((error) => {
      logger(`[notify] 上线通知发送失败: ${error}`)
    })
  }
}
