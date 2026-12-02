/** DingTalk source kind definition, Stream event consumer, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { key, threadKey, type Trigger } from '../core/index.ts'
import {
  openDingTalkStream,
  sendDingTalkMessage,
  streamAck,
  type DingTalkBotMessage,
  type StreamFrame,
} from './dingtalk-client.ts'
import { sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'

export const SOURCE = 'dingtalk'
export const dingtalkTriggerId = (msgId: string): string => key(SOURCE, 'msg', msgId)
export const dingtalkThreadId = (conversationId: string, rootId: string): string => `${conversationId}:${rootId}`

export const DingTalkConfigSchema = z.object({
  clientId: z.string().trim().default(''),
  clientSecret: z.string().trim().default(''),
  chats: z.array(z.object({
    chatId: z.string().trim().min(1),
    name: z.string().trim().max(60).optional(),
    listen: z.enum(['mentions', 'all']),
  }).strict()).refine(chats => new Set(chats.map(c => c.chatId)).size === chats.length, 'Duplicate chat IDs').default([]),
  directMessages: z.boolean().default(true),
  otherChats: z.enum(['none', 'mentions']).default('none'),
}).strict()

export type DingTalkConfig = z.infer<typeof DingTalkConfigSchema>

/** Translates a DingTalk Stream bot message payload into a domain `Trigger`. */
export function dingtalkTrigger(msg: DingTalkBotMessage): Trigger | undefined {
  if (!msg.msgId || !msg.conversationId) return undefined
  const actorId = msg.senderStaffId || msg.senderId || ''
  if (!actorId) return undefined
  const direct = msg.conversationType === '1'
  const rootId = msg.repliedMsg?.msgId || msg.msgId
  const threadId = dingtalkThreadId(msg.conversationId, rootId)
  const addressed = direct ? 'direct' as const : msg.isInAtList ? 'mention' as const : undefined
  const text = (msg.text?.content ?? '').trim()
  if (!text) return undefined
  const at = typeof msg.createAt === 'number' ? new Date(msg.createAt).toISOString() : new Date().toISOString()

  return {
    id: dingtalkTriggerId(msg.msgId),
    source: SOURCE,
    threads: [{ source: SOURCE, id: threadId }],
    actor: { source: SOURCE, id: actorId },
    human: true,
    ...(addressed ? { addressed } : {}),
    at,
    text,
    channel: {
      source: SOURCE,
      thread: threadKey({ source: SOURCE, id: threadId }),
      address: {
        conversationId: msg.conversationId,
        conversationType: String(msg.conversationType ?? '2'),
        senderId: actorId,
        msgId: msg.msgId,
        ...(msg.sessionWebhook ? { sessionWebhook: msg.sessionWebhook } : {}),
      },
    },
    meta: {
      chatId: msg.conversationId,
      messageId: msg.msgId,
      direct,
      mentioned: !!msg.isInAtList,
      ...(msg.repliedMsg?.msgId ? { parentId: msg.repliedMsg.msgId } : {}),
    },
  }
}

export const dingtalkKind: SourceKind<DingTalkConfig> = {
  kind: SOURCE,
  title: { zh: '钉钉', en: 'DingTalk' },
  description: {
    zh: '通过钉钉 Stream 长连接接收群聊与私聊消息，并在原会话回复结果。',
    en: 'Receives group and direct messages via DingTalk Stream and replies in the originating conversation.',
  },
  schema: DingTalkConfigSchema,
  fields: [
    {
      key: 'clientId',
      type: 'text',
      label: { zh: '应用 Client ID (AppKey)', en: 'App Client ID (AppKey)' },
      hint: { zh: '钉钉企业内部应用机器人的 Client ID。', en: 'Client ID (AppKey) of the DingTalk enterprise bot app.' },
    },
    {
      key: 'clientSecret',
      type: 'text',
      label: { zh: '应用 Client Secret', en: 'App Client Secret' },
      hint: { zh: '钉钉企业内部应用机器人的 Client Secret。', en: 'Client Secret of the DingTalk enterprise bot app.' },
    },
    {
      key: 'chats',
      type: 'rows',
      label: { zh: '接收的群', en: 'Chats' },
      hint: { zh: '“仅 @”只接收 @ 机器人的消息；“全部消息”还会接收其他消息供策略评估。', en: '"@ only" receives mentions; "All" also receives unaddressed messages.' },
      columns: [
        { key: 'chatId', type: 'text', label: { zh: 'openConversationId', en: 'openConversationId' } },
        {
          key: 'listen',
          type: 'select',
          label: { zh: '接收', en: 'Receive' },
          options: [
            { value: 'mentions', label: { zh: '仅 @', en: '@ only' } },
            { value: 'all', label: { zh: '全部消息', en: 'All' } },
          ],
        },
      ],
    },
    {
      key: 'otherChats',
      type: 'select',
      label: { zh: '其他群', en: 'Other chats' },
      options: [{ value: 'none', label: { zh: '不接收', en: 'Not received' } }, { value: 'mentions', label: { zh: '仅 @', en: '@ only' } }],
    },
    { key: 'directMessages', type: 'switch', label: { zh: '接收私聊', en: 'Direct messages' } },
  ],
  health: ['dingtalk'],
  scope({ meta }, config) {
    if (meta.direct === true) {
      return config.directMessages
        ? { listened: true, observed: false, row: 'direct' }
        : { listened: false, reason: 'direct_messages_not_allowed' }
    }
    const chat = config.chats.find(item => item.chatId === meta.chatId)
    if (chat) return { listened: true, observed: chat.listen === 'all', row: chat.chatId }
    return config.otherChats === 'mentions'
      ? { listened: true, observed: false, row: 'other' }
      : { listened: false, reason: 'chat_not_allowed' }
  },
  channel: {
    allowed: (address, config) =>
      dingtalkKind.scope!({ meta: { chatId: address.conversationId ?? '', direct: address.conversationType === '1' } }, config).listened,
    send: async (_host, message) => {
      throw new Error(`DingTalk send requires instance config for ${message.id}`)
    },
    link: address => ({
      url: '',
      label: { zh: address.conversationType === '1' ? '钉钉私聊' : '钉钉群聊', en: address.conversationType === '1' ? 'DingTalk DM' : 'DingTalk chat' },
    }),
  },
  repliesTo: trigger => typeof trigger.meta.parentId === 'string' ? dingtalkTriggerId(trigger.meta.parentId) : undefined,
  policy: {
    unnamed: { person: { zh: '钉钉用户', en: 'DingTalk user' }, bot: { zh: '钉钉机器人', en: 'DingTalk bot' } },
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().trim().min(1), name: z.string().trim().max(100).optional() }).strict())
        .refine(users => new Set(users.map(user => user.id)).size === users.length, 'Duplicate user ids').default([]),
    }).strict(),
    fields: [
      {
        key: 'allowed',
        type: 'rows',
        label: { zh: '能发起工作的钉钉用户', en: 'DingTalk users who may originate work' },
        columns: [
          { key: 'id', type: 'text', label: { zh: 'staffId / senderId', en: 'staffId / senderId' } },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true },
        ],
      },
    ],
    explicit: {
      zh: '名单内的人 @ 机器人或私聊机器人，总是明确的请求，不需要配置。',
      en: 'Someone on the list who mentions the bot or messages it directly always makes an explicit request.',
    },
    rows(stored) {
      const config = DingTalkConfigSchema.parse(stored)
      const mentions = { zh: '仅 @', en: '@ only' }
      return [
        ...config.chats.map(chat => ({
          id: chat.chatId,
          label: chat.name || chat.chatId,
          note: chat.listen === 'all' ? { zh: '全部消息', en: 'All' } : mentions,
          cells: { listedUnaddressed: chat.listen === 'all', unlistedAddressed: true, unlistedUnaddressed: chat.listen === 'all' },
        })),
        {
          id: 'other',
          label: { zh: '其他群', en: 'Other chats' },
          note: config.otherChats === 'mentions' ? mentions : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: config.otherChats === 'mentions', unlistedUnaddressed: false },
        },
        {
          id: 'direct',
          label: { zh: '私聊', en: 'Direct messages' },
          note: config.directMessages ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: config.directMessages, unlistedUnaddressed: false },
        },
      ]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_DINGTALK_CHAT', description: { zh: '接下工单的钉钉会话 ID；不是从钉钉来时为空', en: 'DingTalk conversationId that started the ticket' } },
    ],
    values: ({ trigger }) => ({
      DSH_SUPERAGENT_DINGTALK_CHAT: trigger?.source === SOURCE ? String(trigger.meta.chatId ?? '') : '',
    }),
  },
}

// Wire instance-configured DingTalk sender into channel.send by binding through SourceContext in apply().
let activeConfig: DingTalkConfig = DingTalkConfigSchema.parse({})
dingtalkKind.channel!.send = (_host, message) => sendDingTalkMessage(message, activeConfig)

/** Connects to DingTalk Stream WebSocket and relays incoming bot messages to `ctx.receive`. */
export async function runDingTalk(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  let backoffMs = 5_000
  while (!signal.aborted) {
    const config = ctx.config<DingTalkConfig>(SOURCE)
    activeConfig = config ?? DingTalkConfigSchema.parse({})
    if (!config || !config.clientId || !config.clientSecret) {
      ctx.report('dingtalk', { state: 'ready', detail: 'DingTalk source idle (Client ID / Secret not configured)' })
      await delay(5_000, undefined, { signal }).catch(() => {})
      continue
    }
    try {
      const { endpoint, ticket } = await openDingTalkStream(config.clientId, config.clientSecret)
      const ws = new WebSocket(`${endpoint}?ticket=${encodeURIComponent(ticket)}`)
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => { ws.close(); resolve() }
        signal.addEventListener('abort', onAbort, { once: true })
        ws.addEventListener('open', () => {
          backoffMs = 5_000
          ctx.report('dingtalk', { state: 'ready', detail: 'DingTalk Stream connected' })
        })
        ws.addEventListener('message', event => {
          try {
            const frame = JSON.parse(String(event.data)) as StreamFrame
            if (frame.type === 'SYSTEM' && frame.headers.topic === 'ping') {
              ws.send(streamAck(frame.headers.messageId, frame.data))
              return
            }
            if (frame.type === 'SYSTEM' && frame.headers.topic === 'disconnect') {
              ws.close()
              return
            }
            if (frame.type === 'CALLBACK' && frame.headers.topic === '/v1.0/im/bot/messages/get') {
              ws.send(streamAck(frame.headers.messageId, { response: null }))
              const msg = JSON.parse(frame.data) as DingTalkBotMessage
              const trigger = dingtalkTrigger(msg)
              if (trigger) ctx.receive(trigger)
            }
          } catch {
            // Ignore malformed frames so one bad message does not drop the Stream connection.
          }
        })
        ws.addEventListener('close', () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        })
        ws.addEventListener('error', () => {
          signal.removeEventListener('abort', onAbort)
          reject(new Error('DingTalk WebSocket error'))
        })
      })
    } catch (error) {
      if (signal.aborted) break
      ctx.report('dingtalk', { state: 'error', detail: `DingTalk Stream error: ${error instanceof Error ? error.message : String(error)}` })
      await delay(backoffMs, undefined, { signal }).catch(() => {})
      backoffMs = Math.min(backoffMs * 2, 60_000)
    }
  }
}

export const name = 'dsh-superagent-dingtalk'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(dingtalkKind), 'dingtalk: source kind')
  ctx.effect(() => {
    const controller = new AbortController()
    void runDingTalk(sourceContext(ctx.orchestrator, dingtalkKind), controller.signal)
    return () => controller.abort()
  }, 'dingtalk: stream')
}
