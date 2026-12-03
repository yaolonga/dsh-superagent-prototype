/** DingTalk background Stream loop: maintains WebSocket connection, caches chat labels and history, and dispatches triggers. */
import { setTimeout as delay } from 'node:timers/promises'
import { threadKey, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import {
  openDingTalkStream,
  streamAck,
  type DingTalkBotMessage,
  type StreamFrame,
} from './dingtalk-client.ts'
import { bindDingTalkCredentials, bindDingTalkState, recordDingTalkTrigger } from './dingtalk-read.ts'
import { dingtalkTrigger, SOURCE } from './dingtalk-trigger.ts'
import { health, type SourceContext } from './host.ts'
import type { DingTalkConfig } from './dingtalk.ts'

export const consumerRetry = (previous: number | undefined, ranMs: number): number =>
  previous === undefined || ranMs >= 60_000 ? 1000 : Math.min(previous * 2, 60_000)

function cacheChatLabel(ctx: SourceContext, msg: DingTalkBotMessage): void {
  if (!msg.conversationId || !msg.conversationTitle) return
  const current = ctx.state.get(KV.sources.labels(SOURCE)) ?? {}
  if (current[msg.conversationId] === msg.conversationTitle) return
  ctx.state.set(KV.sources.labels(SOURCE), { ...current, [msg.conversationId]: msg.conversationTitle })
}

async function receiveTrigger(ctx: SourceContext, msg: DingTalkBotMessage, trigger: Trigger): Promise<void> {
  cacheChatLabel(ctx, msg)
  recordDingTalkTrigger(trigger, ctx.state)
  await ctx.receive(trigger)
  const chatId = String(trigger.meta.chatId ?? '')
  if (!chatId) return
  const name = ctx.state.get(KV.sources.labels(SOURCE))?.[chatId] ?? msg.conversationTitle ?? chatId
  const chat = trigger.meta.direct === true ? { value: { zh: '私聊', en: 'Direct message' } } : { value: name }
  for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), { facts: { chat } })
}

async function connectStream(ctx: SourceContext, config: DingTalkConfig, signal: AbortSignal): Promise<void> {
  const { endpoint, ticket } = await openDingTalkStream(config.clientId, config.clientSecret)
  const wsUrl = `${endpoint}?ticket=${encodeURIComponent(ticket)}`
  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve()
    }
    const onAbort = () => {
      try { ws.close() } catch {}
      finish()
    }
    signal.addEventListener('abort', onAbort, { once: true })

    ws.addEventListener('open', () => {
      ctx.report(SOURCE, { state: 'ready', detail: 'DingTalk Stream connected' })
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
          ws.send(streamAck(frame.headers.messageId, { status: 'SUCCESS' }))
          const payload = JSON.parse(frame.data) as DingTalkBotMessage
          const trigger = dingtalkTrigger(payload)
          if (trigger) void receiveTrigger(ctx, payload, trigger).catch(() => {})
        }
      } catch {
        // Ignore malformed frames so a single frame does not drop the stream.
      }
    })

    ws.addEventListener('close', () => finish())
    ws.addEventListener('error', () => finish(new Error('DingTalk Stream WebSocket error')))
  })
}

export async function runDingTalk(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  bindDingTalkState(ctx.state)
  let retry: number | undefined

  while (!signal.aborted) {
    const config = ctx.config<DingTalkConfig>(SOURCE)
    if (!config) {
      ctx.report(SOURCE, health('paused', 'sourceOff'))
      await delay(5000, undefined, { signal }).catch(() => {})
      continue
    }
    if (!config.clientId || !config.clientSecret) {
      ctx.report(SOURCE, health('paused', 'setupPending'))
      await delay(5000, undefined, { signal }).catch(() => {})
      continue
    }

    bindDingTalkCredentials({ clientId: config.clientId, clientSecret: config.clientSecret })

    const running = new AbortController()
    const check = setInterval(() => {
      const latest = ctx.config<DingTalkConfig>(SOURCE)
      if (!latest || latest.clientId !== config.clientId || latest.clientSecret !== config.clientSecret) {
        running.abort()
      }
    }, 5000)
    const onAbort = () => running.abort()
    signal.addEventListener('abort', onAbort, { once: true })

    const began = Date.now()
    try {
      await connectStream(ctx, config, running.signal)
    } catch (error) {
      if (!running.signal.aborted) ctx.report(SOURCE, { state: 'error', detail: String(error) })
    } finally {
      clearInterval(check)
      signal.removeEventListener('abort', onAbort)
    }

    if (running.signal.aborted) continue
    retry = consumerRetry(retry, Date.now() - began)
    await delay(retry, undefined, { signal }).catch(() => {})
  }
}
