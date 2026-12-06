import { key, type Trigger } from '../../../core/index.ts'
import type { SourceContext } from '../../host.ts'
import { cardKey, cardParameters, currentCard, pendingCard, type CardConfig, type DingTalkCard } from './model.ts'

interface CardEvent { type: string; outTrackId: string; corpId: string; userId: string; actionId: string }
function cardEvent(raw: unknown): CardEvent | undefined {
  if (!raw || typeof raw !== 'object') return
  const input = raw as Record<string, unknown>
  if (input.type !== 'actionCallback'
    || !['outTrackId', 'corpId', 'userId'].every(field => typeof input[field] === 'string' && input[field] && String(input[field]).length <= 500)) return
  let content = input.content
  if (typeof content === 'string') {
    try { content = JSON.parse(content) } catch { return }
  }
  if (!content || typeof content !== 'object') return
  const actions = (content as { cardPrivateData?: { actionIds?: unknown } }).cardPrivateData?.actionIds
  if (!Array.isArray(actions) || actions.length !== 1 || typeof actions[0] !== 'string') return
  // params 来自按钮数据，不可用来选择工单、问题、操作文本或权限范围。
  return { type: 'actionCallback', outTrackId: String(input.outTrackId), corpId: String(input.corpId),
    userId: String(input.userId), actionId: actions[0] }
}
const privateResponse = (text: string) => ({ userPrivateData: { cardParamMap: { response: text } } })
const publicResponse = (card: DingTalkCard) => ({ cardData: { cardParamMap: cardParameters(card) } })

/** 必须在经过凭据认证的 Stream 连接中调用；回答与幂等标记同事务提交后才能 ACK。 */
export function processDingTalkCardCallback(
  ctx: SourceContext, config: CardConfig, raw: unknown, eventId: string, now = Date.now(),
): Record<string, unknown> {
  const event = cardEvent(raw)
  if (!event || !eventId || eventId.length > 500 || !ctx.answerAttention) return privateResponse('无法识别此确认操作，请查看最新消息。')
  return ctx.atomic(() => {
    const recordKey = cardKey(event.outTrackId)
    const card = ctx.state.get(recordKey)
    if (!card || card.delivery === 'fallback' || !currentCard(ctx, config, card)) return privateResponse('此卡片已失效，请查看最新消息。')
    if (card.appId !== config.clientId || card.corpId !== event.corpId
      || (card.channel.address.conversationType === '1' && card.channel.address.senderId !== event.userId)) {
      return privateResponse('当前账号无权确认此操作。')
    }
    if (card.status !== 'pending' || card.events.includes(eventId)) return publicResponse(card)
    const expire = () => {
      const expired: DingTalkCard = { ...card, status: 'expired', dirty: true,
        response: '问题已更新、任务已结束或按钮已过期，请查看最新消息。', events: [...card.events, eventId].slice(-32) }
      ctx.state.set(recordKey, expired)
      return publicResponse(expired)
    }
    if (!pendingCard(ctx, card, now)) return expire()
    const slot = /^choice_([1-5])$/.exec(event.actionId)
    const option = slot ? card.interaction.options[Number(slot[1]) - 1] : undefined
    if (!option) return privateResponse('无效选项，请使用卡片上的按钮。')
    const address = card.channel.address
    const direct = address.conversationType === '1'
    const trigger: Trigger = {
      id: key('dingtalk', 'card', event.outTrackId, eventId), source: 'dingtalk', human: true,
      actor: { source: 'dingtalk', id: event.userId }, addressed: direct ? 'direct' : 'mention',
      threads: [{ source: 'dingtalk', id: card.channel.thread.slice('dingtalk:'.length) }],
      at: new Date(now).toISOString(), text: '',
      channel: structuredClone(card.channel),
      meta: { chatId: address.conversationId, direct, mentioned: !direct, corpId: event.corpId,
        cardOutTrackId: event.outTrackId, cardEventId: eventId },
    }
    const result = ctx.answerAttention!({ ...card.interaction, optionId: option.id, trigger })
    if (result.status === 'forbidden') return privateResponse('当前账号无权确认此操作，或授权已改变。')
    if (result.status === 'stale') return expire()
    const label = result.option?.label ?? option.label
    const answered: DingTalkCard = { ...card, status: 'answered', delivery: 'sent', dirty: true,
      response: `已由 ${event.userId} 选择：${label}`, events: [...card.events, eventId].slice(-32) }
    ctx.state.set(recordKey, answered)
    return publicResponse(answered)
  })
}
