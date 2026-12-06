import { createHash } from 'node:crypto'
import type { ChannelRef, OutboundMessage } from '../../../core/index.ts'
import type { OutboundInteraction } from '../../../core/interaction/model.ts'
import { family } from '../../../kv.ts'
import type { SourceContext } from '../../host.ts'

export const CARD_TOPIC = '/v1.0/card/instances/callback'
export const CARD_TTL_MS = 24 * 60 * 60 * 1000
export const CARD_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
export interface CardConfig { clientId: string; clientSecret: string; cardTemplateId?: string }
export interface DingTalkCard {
  outTrackId: string
  messageId: string
  appId: string
  corpId: string
  account: string
  deployment: string
  templateId: string
  channel: ChannelRef
  interaction: OutboundInteraction
  title: string
  text: string
  createdAt: number
  expiresAt: number
  delivery: 'creating' | 'sent' | 'fallback'
  carrierId?: string
  uncertain?: true
  status: 'pending' | 'answered' | 'expired'
  response: string
  dirty: boolean
  events: string[]
}
export const cardKey = family<DingTalkCard, [outTrackId: string]>('dingtalk-card:')
const hash = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
export const accountKey = (config: CardConfig) => hash(config.clientId, config.clientSecret)
export const deploymentKey = (ctx: SourceContext) => hash(
  ctx.deployment.stateDir, ctx.deployment.provider ?? 'github', ctx.deployment.gitea?.baseUrl ?? 'https://github.com',
  ctx.deployment.repository,
)
export const outTrackId = (ctx: SourceContext, config: CardConfig, message: OutboundMessage) =>
  `dsh_${hash(deploymentKey(ctx), config.clientId, message.id).slice(0, 48)}`

export function currentCard(ctx: SourceContext, config: CardConfig, card: DingTalkCard): boolean {
  const latest = ctx.config<CardConfig & Record<string, unknown>>('dingtalk')
  return latest !== undefined && accountKey(latest) === accountKey(config) && latest.cardTemplateId === config.cardTemplateId
    && card.account === accountKey(config) && card.deployment === deploymentKey(ctx)
    && card.templateId === config.cardTemplateId
}
export function pendingCard(ctx: SourceContext, card: DingTalkCard, now: number): boolean {
  const ticket = ctx.tickets.get(card.interaction.ticketId)
  const questions = ticket?.attentions ?? (ticket?.attention ? [ticket.attention] : [])
  return card.expiresAt > now && !!ticket && !ticket.ended
    && ticket.assignments.at(-1)?.id === card.interaction.assignmentId
    && questions.some(question => question.id === card.interaction.attentionId)
}
/** 模板变量固定为公开契约；模板应在 status 非 pending 时禁用所有按钮。 */
export function cardParameters(card: DingTalkCard): Record<string, string> {
  const parameters: Record<string, string> = { title: card.title, text: card.text, options: JSON.stringify(card.interaction.options),
    status: card.status, response: card.response }
  for (let index = 0; index < 5; index++) {
    const option = card.interaction.options[index]
    parameters[`choice${index + 1}Label`] = option?.label ?? ''
    parameters[`choice${index + 1}Visible`] = String(card.status === 'pending' && !!option)
  }
  return parameters
}
