/** DingTalk outbound channel: sends replies via OpenAPI / SessionWebhook and constructs channel links. */
import type { OutboundMessage } from '../../core/index.ts'
import { sendDingTalkMessage } from './client.ts'
import { boundDingTalkState, type DingTalkStateReader } from './read.ts'
import { dingtalkTriggerId, recordDingTalkReplyThread } from './trigger.ts'
import type { ChannelLink } from '../kind.ts'
import { boundCardContext, cardFallbackText, sendDingTalkCard } from './cards/runtime.ts'
import type { CardConfig } from './cards/model.ts'

export async function sendDingTalk(
  message: OutboundMessage,
  config: { clientId: string; clientSecret: string },
  state: DingTalkStateReader | undefined = boundDingTalkState(),
): Promise<'sent' | 'gone'> {
  const context = boundCardContext()
  const current = context?.config<CardConfig & Record<string, unknown>>('dingtalk')
  if (context && !current) return 'gone'
  if (context && current) {
    if (await sendDingTalkCard(context, message, current) === 'sent') return 'sent'
  }
  const text = cardFallbackText(message)
  return sendDingTalkMessage(
    { ...message, text },
    current ?? config,
    fetch,
    state && message.channel.thread
      ? sentId => recordDingTalkReplyThread(state, sentId, message.channel.thread)
      : undefined,
  )
}

export const dingtalkLink = (address: Record<string, string>): ChannelLink => ({
  url: '',
  label: { zh: '钉钉消息', en: 'DingTalk message' },
  ...(address.msgId ? { triggerId: dingtalkTriggerId(address.msgId) } : {}),
})
