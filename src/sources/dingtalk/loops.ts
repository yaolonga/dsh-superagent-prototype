/** DingTalk background Stream loop: maintains WebSocket connection, caches chat labels and history, and dispatches triggers. */
import { setTimeout as delay } from 'node:timers/promises'
import { threadKey, type Trigger } from '../../core/index.ts'
import { KV } from '../../kv.ts'
import {
  openDingTalkStream,
  streamAck,
  type DingTalkBotMessage,
  type StreamFrame,
} from './client.ts'
import { bindDingTalkCredentials, bindDingTalkState, recordDingTalkTrigger } from './read.ts'
import { dingtalkTrigger, lookupDingTalkReplyThread, SOURCE } from './trigger.ts'
import { dingtalkKind, type DingTalkConfig } from './index.ts'
import { health, type SourceContext } from '../host.ts'
import { processDingTalkCardCallback } from './cards/callback.ts'
import { CARD_TOPIC } from './cards/model.ts'
import { bindCardContext, refreshDingTalkCards, retireDingTalkCards } from './cards/runtime.ts'

const MAX_CACHED_LABELS = 200

export const consumerRetry = (previous: number | undefined, ranMs: number): number =>
  previous === undefined || ranMs >= 60_000 ? 1000 : Math.min(previous * 2, 60_000)

function cacheChatLabel(ctx: SourceContext, msg: DingTalkBotMessage): void {
  if (!msg.conversationId || !msg.conversationTitle) return
  const current = ctx.state.get(KV.sources.labels(SOURCE)) ?? {}
  if (current[msg.conversationId] === msg.conversationTitle) return
  const entries = Object.entries({ ...current, [msg.conversationId]: msg.conversationTitle })
  const bounded = entries.length > MAX_CACHED_LABELS ? entries.slice(entries.length - MAX_CACHED_LABELS) : entries
  ctx.state.set(KV.sources.labels(SOURCE), Object.fromEntries(bounded))
}

export async function processDingTalkMessage(
  ctx: SourceContext,
  config: DingTalkConfig,
  msg: DingTalkBotMessage,
): Promise<void> {
  const trigger = dingtalkTrigger({ ...msg, robotCode: config.clientId }, id => lookupDingTalkReplyThread(ctx.state, id))
  if (!trigger) return
  const scope = dingtalkKind.scope!(trigger, config)
  // Cache group display title when the chat is listened or explicitly @mentioned so newly discovered chats show names instead of raw IDs.
  if (scope.listened || msg.isInAtList) {
    cacheChatLabel(ctx, msg)
  }
  if (scope.listened) {
    recordDingTalkTrigger(trigger, ctx.state)
  }
  await ctx.receive(trigger)
  if (!scope.listened) return
  const chatId = String(trigger.meta.chatId ?? '')
  if (!chatId) return
  const name = ctx.state.get(KV.sources.labels(SOURCE))?.[chatId] ?? msg.conversationTitle ?? chatId
  const chat = trigger.meta.direct === true ? { value: { zh: '私聊', en: 'Direct message' } } : { value: name }
  for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), { facts: { chat } })
}

async function connectStream(ctx: SourceContext, config: DingTalkConfig, signal: AbortSignal): Promise<void> {
  const { endpoint, ticket } = await openDingTalkStream(config.clientId, config.clientSecret, fetch,
    Boolean(config.cardTemplateId && ctx.answerAttention))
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

    let chain = Promise.resolve()
    ws.addEventListener('message', event => {
      chain = chain.then(async () => {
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
          if (frame.type === 'CALLBACK' && frame.headers.topic === CARD_TOPIC) {
            // 身份来自建立此 Stream 连接的凭据；headers.appId 不一定是 AppKey，不能据此猜测账号。
            const response = processDingTalkCardCallback(ctx, config, JSON.parse(frame.data), frame.headers.messageId)
            ws.send(streamAck(frame.headers.messageId, response))
            return
          }
          if (frame.type === 'CALLBACK' && frame.headers.topic === '/v1.0/im/bot/messages/get') {
            const currentConfig = ctx.config<DingTalkConfig>(SOURCE)
            if (!currentConfig || currentConfig.clientId !== config.clientId || currentConfig.clientSecret !== config.clientSecret) return
            const payload = JSON.parse(frame.data) as DingTalkBotMessage
            await processDingTalkMessage(ctx, currentConfig, payload)
            // Ack only after parsing, scope-checked caching, and durable ctx.receive() succeed.
            ws.send(streamAck(frame.headers.messageId, { status: 'SUCCESS' }))
          }
        } catch (error) {
          ctx.report(SOURCE, {
            state: 'error',
            detail: `DingTalk message handling failed: ${error instanceof Error ? error.message : String(error)}`,
          })
        }
      })
    })

    ws.addEventListener('close', () => finish())
    ws.addEventListener('error', () => finish(new Error('DingTalk Stream WebSocket error')))
  })
}

export async function runDingTalk(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  bindDingTalkState(ctx.state)
  const unbindCards = bindCardContext(ctx)
  let refreshing: Promise<void> | undefined
  const cardTimer = setInterval(() => {
    if (refreshing || signal.aborted) return
    refreshing = Promise.resolve().then(async () => {
      const config = ctx.config<DingTalkConfig>(SOURCE)
      retireDingTalkCards(ctx, config)
      if (config?.clientId && config.clientSecret) await refreshDingTalkCards(ctx, config)
    }).catch(error => {
      ctx.report(SOURCE, { state: 'error', detail: `DingTalk card refresh failed: ${String(error)}` })
    }).finally(() => { refreshing = undefined })
  }, 5000)
  let retry: number | undefined

  try {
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
        if (!latest || latest.clientId !== config.clientId || latest.clientSecret !== config.clientSecret
          || latest.cardTemplateId !== config.cardTemplateId) {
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
  } finally {
    clearInterval(cardTimer)
    unbindCards()
    await refreshing
  }
}
