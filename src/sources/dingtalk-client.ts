/**
 * DingTalk Stream WebSocket client and OpenAPI / SessionWebhook outbound message sender.
 * Uses Node.js built-in `fetch` and `WebSocket` so no external SDK dependency is required.
 */
import type { OutboundMessage } from '../core/index.ts'
import { checkedImText } from '../infra/text.ts'

export interface DingTalkRichTextPart {
  text?: string
  downloadCode?: string
  type?: string
}

export interface DingTalkMessageContent {
  downloadCode?: string
  pictureDownloadCode?: string
  fileName?: string
  richText?: DingTalkRichTextPart[]
  text?: string
}

export interface DingTalkRepliedMessage {
  msgId?: string
  senderId?: string
  senderStaffId?: string
  senderNick?: string
  msgtype?: string
  createAt?: number
  content?: DingTalkMessageContent | string
  text?: { content?: string }
}

export interface DingTalkBotMessage {
  msgId: string
  conversationId: string
  conversationType: '1' | '2' | string
  conversationTitle?: string
  senderId?: string
  senderStaffId?: string
  senderNick?: string
  isInAtList?: boolean
  msgtype?: string
  text?: { content?: string }
  content?: DingTalkMessageContent
  createAt?: number
  sessionWebhook?: string
  repliedMsg?: DingTalkRepliedMessage
}

export interface StreamFrame {
  specVersion?: string
  type: 'SYSTEM' | 'CALLBACK' | string
  headers: {
    appId?: string
    connectionId?: string
    contentType?: string
    messageId: string
    time?: string
    topic: string
  }
  data: string
}

export type FetchLike = typeof fetch

interface TokenCache {
  token: string
  expiresAt: number
}

const tokenCache = new Map<string, TokenCache>()
const MAX_SENT_IDS = 500
const sentMessageIds = new Set<string>()

function rememberSent(messageId: string): void {
  sentMessageIds.add(messageId)
  if (sentMessageIds.size > MAX_SENT_IDS) {
    const oldest = sentMessageIds.values().next().value
    if (oldest) sentMessageIds.delete(oldest)
  }
}

/** Clears the cached DingTalk OpenAPI access token and sent-message idempotency cache (for tests). */
export function clearDingTalkTokenCache(): void {
  tokenCache.clear()
  sentMessageIds.clear()
}

/** Obtains and caches an enterprise DingTalk OpenAPI access token. */
export async function getDingTalkToken(clientId: string, clientSecret: string, fetchImpl: FetchLike = fetch): Promise<string> {
  const cacheKey = `${clientId}:${clientSecret}`
  const cached = tokenCache.get(cacheKey)
  if (cached && Date.now() < cached.expiresAt) return cached.token

  const res = await fetchImpl('https://api.dingtalk.com/v1.0/oauth2/accessToken', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
  })
  if (!res.ok) throw new Error(`DingTalk accessToken HTTP ${res.status}: ${await res.text()}`)
  const body = await res.json() as { accessToken?: string; expireIn?: number }
  if (!body.accessToken) throw new Error('DingTalk accessToken response missing accessToken')
  const ttlMs = Math.max(60_000, ((body.expireIn ?? 7200) - 60) * 1000)
  tokenCache.set(cacheKey, { token: body.accessToken, expiresAt: Date.now() + ttlMs })
  return body.accessToken
}

/** Opens a DingTalk Stream gateway connection and returns `{ endpoint, ticket }`. */
export async function openDingTalkStream(
  clientId: string,
  clientSecret: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ endpoint: string; ticket: string }> {
  const res = await fetchImpl('https://api.dingtalk.com/v1.0/gateway/connections/open', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      clientId,
      clientSecret,
      subscriptions: [{ type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' }],
    }),
  })
  if (!res.ok) throw new Error(`DingTalk stream open HTTP ${res.status}: ${await res.text()}`)
  const body = await res.json() as { endpoint?: string; ticket?: string }
  if (!body.endpoint || !body.ticket) throw new Error('DingTalk stream open response missing endpoint or ticket')
  return { endpoint: body.endpoint, ticket: body.ticket }
}

/** Downloads a message file or image from DingTalk using a Stream `downloadCode`. */
export async function downloadDingTalkFile(
  clientId: string,
  clientSecret: string,
  downloadCode: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ data: Buffer; contentType?: string }> {
  const token = await getDingTalkToken(clientId, clientSecret, fetchImpl)
  const metaRes = await fetchImpl('https://api.dingtalk.com/v1.0/robot/messageFiles/download', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token },
    body: JSON.stringify({ downloadCode, robotCode: clientId }),
  })
  if (!metaRes.ok) throw new Error(`DingTalk messageFiles download HTTP ${metaRes.status}: ${await metaRes.text()}`)
  const meta = await metaRes.json() as { downloadUrl?: string }
  if (!meta.downloadUrl) throw new Error('DingTalk messageFiles download response missing downloadUrl')
  const fileRes = await fetchImpl(meta.downloadUrl)
  if (!fileRes.ok) throw new Error(`DingTalk file fetch HTTP ${fileRes.status}`)
  const data = Buffer.from(await fileRes.arrayBuffer())
  const contentType = fileRes.headers.get('content-type') ?? undefined
  return { data, ...(contentType ? { contentType } : {}) }
}

/**
 * Sends a markdown reply to a DingTalk group chat or 1:1 DM via OpenAPI (with SessionWebhook fallback).
 * DingTalk's robot send APIs do not support a client idempotency key; we deduplicate confirmed/ambiguous
 * sends locally by `message.id` so Outbox retries do not double-post when a response times out.
 */
export async function sendDingTalkMessage(
  message: OutboundMessage,
  config: { clientId: string; clientSecret: string },
  fetchImpl: FetchLike = fetch,
): Promise<'sent' | 'gone'> {
  if (sentMessageIds.has(message.id)) return 'sent'
  const { conversationId, conversationType, senderId, sessionWebhook } = message.channel.address
  const text = checkedImText(message.text)
  const title = text.split('\n')[0]?.slice(0, 40) || 'Superagent'

  if (config.clientId && config.clientSecret && conversationId) {
    const token = await getDingTalkToken(config.clientId, config.clientSecret, fetchImpl)
    const isDm = conversationType === '1'
    const url = isDm
      ? 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend'
      : 'https://api.dingtalk.com/v1.0/robot/groupMessages/send'
    const payload = isDm
      ? { robotCode: config.clientId, userIds: [senderId], msgKey: 'sampleMarkdown', msgParam: JSON.stringify({ title, text }) }
      : { robotCode: config.clientId, openConversationId: conversationId, msgKey: 'sampleMarkdown', msgParam: JSON.stringify({ title, text }) }
    let res: Response
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token },
        body: JSON.stringify(payload),
      })
    } catch (error) {
      // Transport failure after dispatching the HTTP POST: DingTalk has no server-side idempotency key,
      // so treat ambiguous delivery as sent rather than risking duplicate messages on Outbox retry.
      if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        rememberSent(message.id)
        return 'sent'
      }
      throw error
    }
    if (res.ok) {
      rememberSent(message.id)
      return 'sent'
    }
    if (res.status === 404 || res.status === 410) return 'gone'
    const detail = await res.text()
    if (/conversation.*not.*exist|invalid.*conversation/i.test(detail)) return 'gone'
    throw new Error(`DingTalk send HTTP ${res.status}: ${detail}`)
  }

  if (sessionWebhook) {
    const res = await fetchImpl(sessionWebhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text } }),
    })
    if (res.ok) {
      rememberSent(message.id)
      return 'sent'
    }
    if (res.status === 404 || res.status === 410) return 'gone'
    throw new Error(`DingTalk webhook HTTP ${res.status}: ${await res.text()}`)
  }

  return 'gone'
}

/** Builds a DingTalk Stream acknowledgment frame. */
export function streamAck(messageId: string, data: unknown): string {
  return JSON.stringify({
    code: 200,
    headers: { contentType: 'application/json', messageId },
    message: 'OK',
    data: typeof data === 'string' ? data : JSON.stringify(data),
  })
}
