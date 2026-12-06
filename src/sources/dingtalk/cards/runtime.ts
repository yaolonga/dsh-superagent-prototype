import type { OutboundMessage } from '../../../core/index.ts'
import { checkedImText, choiceText } from '../../../infra/text.ts'
import type { SourceContext } from '../../host.ts'
import type { FetchLike } from '../client.ts'
import { recordDingTalkReplyThread } from '../trigger.ts'
import { CardApiError, createDingTalkCard, updateDingTalkCard } from './client.ts'
import { accountKey, CARD_RETENTION_MS, CARD_TTL_MS, cardKey, currentCard, deploymentKey, outTrackId, pendingCard,
  type CardConfig, type DingTalkCard } from './model.ts'

let context: SourceContext | undefined
const refreshing = new WeakSet<SourceContext>()
export const boundCardContext = () => context
export function bindCardContext(ctx: SourceContext): () => void {
  context = ctx
  return () => { if (context === ctx) context = undefined }
}
/** 文本兼容路径保留全部选项，并经过同一个 IM 长度门禁。 */
export function cardFallbackText(message: OutboundMessage): string {
  return checkedImText(choiceText(message.interaction?.question ?? message.text, message.interaction?.options))
}

export async function sendDingTalkCard(
  ctx: SourceContext, message: OutboundMessage, config: CardConfig, fetchImpl: FetchLike = fetch, now = Date.now(),
): Promise<'sent' | 'text'> {
  const address = message.channel.address
  if (message.interaction && address.appId && address.appId !== config.clientId) return 'sent'
  const id = outTrackId(ctx, config, message)
  let card = ctx.state.get(cardKey(id))
  // 已经进入投放流程的消息不能因动态关闭模板或账号切换而再发一份确认文字。
  if (card?.delivery === 'sent') return 'sent'
  if (card && !currentCard(ctx, config, card)) {
    ctx.atomic(() => ctx.state.set(cardKey(id), { ...card!, status: 'expired', dirty: false,
      response: '机器人账号、部署或卡片模板已变更，请查看最新消息。' }))
    return 'sent'
  }
  if (card?.delivery === 'fallback') return 'text'
  if (!message.interaction?.options.length || message.interaction.options.length > 5 || !config.cardTemplateId || !ctx.answerAttention || !address.corpId
    || address.appId !== config.clientId || !address.staffId || address.staffId !== address.senderId
    || !message.channel.thread.startsWith('dingtalk:')) return 'text'
  checkedImText(message.interaction.question)
  // 先验证降级文案，避免发卡成功后才发现它无法以合法文本恢复。
  cardFallbackText(message)
  if (!card) {
    card = { outTrackId: id, messageId: message.id, appId: config.clientId, corpId: address.corpId,
      account: accountKey(config), deployment: deploymentKey(ctx), templateId: config.cardTemplateId,
      channel: structuredClone(message.channel), interaction: structuredClone(message.interaction),
      title: 'SuperAgent · 待确认', text: message.interaction.question, createdAt: now, expiresAt: now + CARD_TTL_MS,
      delivery: 'creating', status: 'pending', response: '', dirty: false, events: [] }
    ctx.atomic(() => ctx.state.set(cardKey(id), card))
  }
  if (!currentCard(ctx, config, card)) return 'sent'
  if (!pendingCard(ctx, card, now)) return 'sent'
  try {
    const carrierId = await createDingTalkCard(card, config, fetchImpl)
    ctx.atomic(() => {
      const latest = ctx.state.get(cardKey(id))!
      if (!latest) return
      if (carrierId) recordDingTalkReplyThread(ctx.state, carrierId, latest.channel.thread)
      ctx.state.set(cardKey(id), { ...latest, delivery: 'sent', ...carrierId ? { carrierId } : {},
        ...!currentCard(ctx, config, latest) ? { status: 'expired' as const, dirty: false,
          response: '机器人账号、部署或卡片模板已变更，请查看最新消息。' } : {} })
    })
    return 'sent'
  } catch (error) {
    const latest = ctx.state.get(cardKey(id)) ?? card
    if (latest?.delivery === 'sent') return 'sent'
    if (error instanceof CardApiError && error.unsupported && !latest?.uncertain) {
      ctx.atomic(() => ctx.state.set(cardKey(id), { ...latest, delivery: 'fallback' }))
      return 'text'
    }
    ctx.atomic(() => ctx.state.set(cardKey(id), { ...latest, uncertain: true }))
    throw error
  }
}

/** 停用来源时也收回旧卡；保留30天幂等记录后清理，旧按钮不会恢复为新授权。 */
export function retireDingTalkCards(ctx: SourceContext, config: CardConfig | undefined, now = Date.now()): void {
  for (const key of ctx.state.keys(cardKey)) {
    const card = ctx.state.get(key)
    if (!card) continue
    if (now - card.createdAt >= CARD_RETENTION_MS) {
      ctx.atomic(() => ctx.state.set(key, undefined))
    } else if (card.status === 'pending' && (!config || !currentCard(ctx, config, card))) {
      ctx.atomic(() => ctx.state.set(key, { ...card, status: 'expired', dirty: false,
        response: '机器人账号、来源、部署或卡片模板已变更，请查看最新消息。' }))
    }
  }
}

/** dirty 状态与回答同事务持久化；刷新失败不重投回答，进程重启后继续刷新。 */
export async function refreshDingTalkCards(
  ctx: SourceContext, config: CardConfig, fetchImpl: FetchLike = fetch, now = Date.now(),
): Promise<void> {
  if (refreshing.has(ctx)) return
  refreshing.add(ctx)
  try {
    retireDingTalkCards(ctx, config, now)
    for (const key of ctx.state.keys(cardKey)) {
      let card = ctx.state.get(key)
      if (!card) continue
      if (card.delivery === 'fallback') continue
      if (!currentCard(ctx, config, card)) continue
      if (card.status === 'pending' && !pendingCard(ctx, card, now)) {
        card = { ...card, status: 'expired', response: '问题已更新、任务已结束或按钮已过期，请查看最新消息。', dirty: true }
        ctx.atomic(() => ctx.state.set(key, card))
      }
      if (!card.dirty) continue
      try {
        await updateDingTalkCard(card, config, fetchImpl)
        ctx.atomic(() => {
          const latest = ctx.state.get(key)
          if (latest?.status === card.status && latest.response === card.response && currentCard(ctx, config, latest)) {
            ctx.state.set(key, { ...latest, dirty: false })
          }
        })
      } catch (error) {
        ctx.report('dingtalk', { state: 'error', detail: `DingTalk card update waits for retry: ${String(error).slice(0, 500)}` })
      }
    }
  } finally { refreshing.delete(ctx) }
}
