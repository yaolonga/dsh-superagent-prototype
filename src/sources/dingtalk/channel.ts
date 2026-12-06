/** DingTalk outbound channel: sends replies via OpenAPI / SessionWebhook and constructs channel links. */
import type { OutboundMessage } from '../../core/index.ts'
import { sendDingTalkMessage } from './client.ts'
import { boundDingTalkState, type DingTalkStateReader } from './read.ts'
import { dingtalkTriggerId, recordDingTalkReplyThread } from './trigger.ts'
import type { ChannelLink } from '../kind.ts'

export async function sendDingTalk(
  message: OutboundMessage,
  config: { clientId: string; clientSecret: string },
  state: DingTalkStateReader | undefined = boundDingTalkState(),
): Promise<'sent' | 'gone'> {
  if (message.interaction && message.channel.address.appId && message.channel.address.appId !== config.clientId) return 'gone'
  return sendDingTalkMessage(
    message,
    config,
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
