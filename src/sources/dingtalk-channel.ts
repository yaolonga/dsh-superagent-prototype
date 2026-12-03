/** DingTalk outbound channel: sends replies via OpenAPI / SessionWebhook and constructs channel links. */
import type { OutboundMessage } from '../core/index.ts'
import { sendDingTalkMessage } from './dingtalk-client.ts'
import { dingtalkTriggerId } from './dingtalk-trigger.ts'
import type { ChannelLink } from './kind.ts'

export async function sendDingTalk(
  message: OutboundMessage,
  config: { clientId: string; clientSecret: string },
): Promise<'sent' | 'gone'> {
  return sendDingTalkMessage(message, config)
}

export const dingtalkLink = (address: Record<string, string>): ChannelLink => ({
  url: '',
  label: { zh: '钉钉消息', en: 'DingTalk message' },
  ...(address.msgId ? { triggerId: dingtalkTriggerId(address.msgId) } : {}),
})
