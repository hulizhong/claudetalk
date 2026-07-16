import crypto from 'crypto'

export interface WebhookClientConfig {
  webhookUrls: string[]
  webhookSecret: string
}

const SEPARATOR = '════════════════════════════════════════════════════════════════════════════════'
const MAX_DINGTALK_BODY_BYTES = 20000
const MAX_DINGTALK_TEXT_BYTES = 8000

interface DingTalkWebhookResponse {
  errcode?: number
  errmsg?: string
}

function signRequest(secret: string): { timestamp: string; sign: string } {
  const timestamp = Date.now().toString()
  const stringToSign = `${timestamp}\n${secret}`
  const hmac = crypto.createHmac('sha256', secret).update(stringToSign).digest('base64')
  const sign = encodeURIComponent(hmac)
  return { timestamp, sign }
}

export class WebhookClient {
  private readonly webhookUrls: string[]
  private readonly webhookSecret: string
  private readonly logger: (msg: string) => void

  constructor(config: WebhookClientConfig, logger: (msg: string) => void) {
    this.webhookUrls = config.webhookUrls
    this.webhookSecret = config.webhookSecret
    this.logger = logger
  }

  async postToWebhooks(content: string): Promise<void> {
    if (this.webhookUrls.length === 0) return

    const chunks = splitTextByUtf8Bytes(content, MAX_DINGTALK_TEXT_BYTES)
    if (chunks.length > 1) {
      this.logger(
        `[WebhookClient] Content is too large for one DingTalk webhook message; split into ${chunks.length} chunks`
      )
    }

    const results = await Promise.allSettled(
      this.webhookUrls.map((url) => this.postChunksToSingleWebhook(url, chunks))
    )

    for (let i = 0; i < results.length; i++) {
      const result = results[i]
      if (result.status === 'rejected') {
        this.logger(`[WebhookClient] POST to webhook[${i}] failed: ${result.reason}`)
      }
    }
  }

  private async postChunksToSingleWebhook(webhookUrl: string, chunks: string[]): Promise<void> {
    for (let i = 0; i < chunks.length; i++) {
      const content = chunks.length === 1
        ? chunks[i]
        : `[${i + 1}/${chunks.length}]\n${chunks[i]}`
      await this.postToSingleWebhook(webhookUrl, content)
    }
  }

  private async postToSingleWebhook(webhookUrl: string, content: string): Promise<void> {
    let url = webhookUrl
    if (this.webhookSecret) {
      const { timestamp, sign } = signRequest(this.webhookSecret)
      const separator = webhookUrl.includes('?') ? '&' : '?'
      url = `${webhookUrl}${separator}timestamp=${timestamp}&sign=${sign}`
    }

    const reqBody = JSON.stringify({ msgtype: 'text', text: { content } })
    const reqBodyBytes = Buffer.byteLength(reqBody, 'utf8')
    if (reqBodyBytes > MAX_DINGTALK_BODY_BYTES) {
      throw new Error(`DingTalk webhook request body too large: ${reqBodyBytes} bytes`)
    }
    const reqHeaders = { 'Content-Type': 'application/json' }

    this.dumpOutgoingRequest(url, reqHeaders, reqBody)

    const response = await fetch(url, {
      method: 'POST',
      headers: reqHeaders,
      body: reqBody,
      signal: AbortSignal.timeout(10000),
    })

    const resBody = await response.text().catch(() => '')
    this.dumpIncomingResponse(url, response.status, Object.fromEntries(response.headers.entries()), resBody)

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${resBody}`)
    }

    const parsed = parseDingTalkWebhookResponse(resBody)
    if (parsed && parsed.errcode !== undefined && parsed.errcode !== 0) {
      throw new Error(`DingTalk webhook errcode=${parsed.errcode}: ${parsed.errmsg || resBody}`)
    }
  }

  private dumpOutgoingRequest(url: string, headers: Record<string, string>, body: string): void {
    const lines = [
      SEPARATOR,
      `[WebhookClient] ▶▶▶ OUTGOING REQUEST`,
      SEPARATOR,
      `POST ${url}`,
    ]
    for (const [key, value] of Object.entries(headers)) {
      lines.push(`${key}: ${value}`)
    }
    lines.push('')
    lines.push(body)
    lines.push(SEPARATOR)
    this.logger(lines.join('\n'))
  }

  private dumpIncomingResponse(url: string, status: number, headers: Record<string, string>, body: string): void {
    const lines = [
      SEPARATOR,
      `[WebhookClient] ◀◀◀ RESPONSE (${status})`,
      SEPARATOR,
      `HTTP ${status} from ${url}`,
    ]
    for (const [key, value] of Object.entries(headers)) {
      lines.push(`${key}: ${value}`)
    }
    lines.push('')
    lines.push(body)
    lines.push(SEPARATOR)
    this.logger(lines.join('\n'))
  }
}

function parseDingTalkWebhookResponse(body: string): DingTalkWebhookResponse | null {
  if (!body.trim()) return null
  try {
    const parsed = JSON.parse(body) as DingTalkWebhookResponse
    if (typeof parsed === 'object' && parsed !== null) return parsed
  } catch {
    return null
  }
  return null
}

function splitTextByUtf8Bytes(content: string, maxBytes: number): string[] {
  if (Buffer.byteLength(content, 'utf8') <= maxBytes) return [content]

  const chunks: string[] = []
  let current = ''
  let currentBytes = 0

  for (const char of content) {
    const charBytes = Buffer.byteLength(char, 'utf8')
    if (current && currentBytes + charBytes > maxBytes) {
      chunks.push(current)
      current = ''
      currentBytes = 0
    }

    if (charBytes > maxBytes) {
      chunks.push(char)
      continue
    }

    current += char
    currentBytes += charBytes
  }

  if (current) chunks.push(current)
  return chunks
}
