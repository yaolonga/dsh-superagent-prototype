import { getDingTalkToken, type FetchLike } from '../client.ts'
import { cardParameters, type CardConfig, type DingTalkCard } from './model.ts'

export class CardApiError extends Error {
  constructor(readonly status: number, readonly detail: string, readonly definitelyNotCreated = true) {
    super(`DingTalk card HTTP ${status}: ${detail.slice(0, 1000)}`)
  }
  /** 这些状态明确表示接口没有处理投放；未知错误、超时、5xx 均保留同一卡片重试。 */
  get unsupported(): boolean { return this.definitelyNotCreated && (this.status === 404 || this.status === 405) }
}

function destination(card: DingTalkCard, config: CardConfig) {
  const dm = card.channel.address.conversationType === '1'
  const spaceId = dm ? card.channel.address.senderId : card.channel.address.conversationId
  const spaceType = dm ? 'IM_ROBOT' : 'IM_GROUP'
  return { spaceId, spaceType, dm, deliver: { outTrackId: card.outTrackId,
    openSpaceId: `dtv1.card//${spaceType}.${spaceId}`, userIdType: 1,
    ...(dm ? { imRobotOpenDeliverModel: { spaceType: 'IM_ROBOT', robotCode: config.clientId } }
      : { imGroupOpenDeliverModel: { robotCode: config.clientId } }) } }
}
interface DeliveryResult { spaceType?: string; spaceId?: string; success?: boolean; carrierId?: string }
function confirmedTarget(result: unknown, card: DingTalkCard, config: CardConfig): string | undefined {
  const target = destination(card, config)
  const delivered = Array.isArray(result) ? (result as DeliveryResult[]).find(item => item
    && item.spaceType === target.spaceType && item.spaceId === target.spaceId && item.success === true) : undefined
  if (!delivered) throw new CardApiError(200, 'response did not confirm delivery to the requested card target')
  return typeof delivered.carrierId === 'string' ? delivered.carrierId : undefined
}

export async function createDingTalkCard(card: DingTalkCard, config: CardConfig, fetchImpl: FetchLike = fetch): Promise<string | undefined> {
  const token = await getDingTalkToken(config.clientId, config.clientSecret, fetchImpl)
  const target = destination(card, config)
  const body = {
    ...target.deliver, cardTemplateId: card.templateId, callbackType: 'STREAM',
    cardData: { cardParamMap: cardParameters(card) },
    ...(target.dm ? { imRobotOpenSpaceModel: { supportForward: false } } : { imGroupOpenSpaceModel: { supportForward: false } }),
  }
  const response = await fetchImpl('https://api.dingtalk.com/v1.0/card/instances/createAndDeliver', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) {
    const detail = await response.text()
    let code: unknown
    try { code = (JSON.parse(detail) as { code?: unknown }).code } catch { /* 非JSON错误保留给outbox重试。 */ }
    if (response.status !== 400 || code !== 'param.cardAlreadyExist') throw new CardApiError(response.status, detail)
    // 实例已创建但投放结果曾丢失，只重投同一卡片到同一场域，不能新建第二张或改发文字。
    const delivery = await fetchImpl('https://api.dingtalk.com/v1.0/card/instances/deliver', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token },
      body: JSON.stringify(target.deliver), signal: AbortSignal.timeout(15_000),
    })
    if (!delivery.ok) throw new CardApiError(delivery.status, await delivery.text(), false)
    const delivered = await delivery.json() as { success?: boolean; result?: unknown }
    if (delivered.success !== true) throw new CardApiError(200, 'delivery response did not confirm success')
    return confirmedTarget(delivered.result, card, config)
  }
  const result = await response.json() as { success?: boolean; result?: { outTrackId?: string; deliverResults?: unknown } }
  if (result.success !== true || result.result?.outTrackId !== card.outTrackId) throw new CardApiError(200, 'response did not confirm the requested card instance')
  return confirmedTarget(result.result.deliverResults, card, config)
}

export async function updateDingTalkCard(card: DingTalkCard, config: CardConfig, fetchImpl: FetchLike = fetch): Promise<void> {
  const token = await getDingTalkToken(config.clientId, config.clientSecret, fetchImpl)
  const response = await fetchImpl('https://api.dingtalk.com/v1.0/card/instances', {
    method: 'PUT', headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token },
    body: JSON.stringify({ outTrackId: card.outTrackId, cardData: { cardParamMap: cardParameters(card) },
      cardUpdateOptions: { updateCardDataByKey: true }, userIdType: 1 }), signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new CardApiError(response.status, await response.text())
  const updated = await response.json() as { success?: boolean; result?: boolean }
  if (updated.success !== true || updated.result !== true) throw new CardApiError(200, 'response did not confirm card update')
}
