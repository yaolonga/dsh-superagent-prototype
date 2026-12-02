import { beforeEach, describe, expect, it } from 'vitest'
import { clearDingTalkTokenCache, openDingTalkStream, sendDingTalkMessage, streamAck } from '../src/sources/dingtalk-client.ts'
import { DingTalkConfigSchema, dingtalkKind, dingtalkTrigger, dingtalkTriggerId } from '../src/sources/dingtalk.ts'

describe('DingTalk source', () => {
  beforeEach(() => clearDingTalkTokenCache())

  it('translates group mentions, quoted replies, and DMs into domain Triggers', () => {
    const groupMsg = dingtalkTrigger({
      msgId: 'm1',
      conversationId: 'cidGroup1',
      conversationType: '2',
      senderStaffId: 'staff_alice',
      isInAtList: true,
      text: { content: '  @bot fix login  ' },
      createAt: Date.parse('2026-12-02T00:00:00Z'),
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
    })!
    expect(groupMsg).toMatchObject({
      id: dingtalkTriggerId('m1'),
      source: 'dingtalk',
      threads: [{ source: 'dingtalk', id: 'cidGroup1:m1' }],
      actor: { source: 'dingtalk', id: 'staff_alice' },
      human: true,
      addressed: 'mention',
      text: '@bot fix login',
      meta: { chatId: 'cidGroup1', messageId: 'm1', direct: false, mentioned: true },
    })

    const replyMsg = dingtalkTrigger({
      msgId: 'm2',
      conversationId: 'cidGroup1',
      conversationType: '2',
      senderStaffId: 'staff_alice',
      isInAtList: false,
      text: { content: 'follow up' },
      repliedMsg: { msgId: 'm1' },
    })!
    expect(replyMsg.threads).toEqual([{ source: 'dingtalk', id: 'cidGroup1:m1' }])
    expect(dingtalkKind.repliesTo!(replyMsg)).toBe(dingtalkTriggerId('m1'))

    const dmMsg = dingtalkTrigger({
      msgId: 'm3',
      conversationId: 'cidDm1',
      conversationType: '1',
      senderId: 'user_bob',
      text: { content: 'hello' },
    })!
    expect(dmMsg.addressed).toBe('direct')
    expect(dmMsg.actor.id).toBe('user_bob')

    expect(dingtalkTrigger({ msgId: 'm4', conversationId: 'cid', conversationType: '2', senderId: 'u', text: { content: '   ' } }))
      .toBeUndefined()
  })

  it('enforces scope rules for configured chats, other chats, and direct messages', () => {
    const config = DingTalkConfigSchema.parse({
      chats: [{ chatId: 'cid1', listen: 'mentions' }, { chatId: 'cid2', listen: 'all' }],
      directMessages: false,
      otherChats: 'mentions',
    })
    expect(dingtalkKind.scope!({ meta: { chatId: 'cid1', direct: false } }, config))
      .toEqual({ listened: true, observed: false, row: 'cid1' })
    expect(dingtalkKind.scope!({ meta: { chatId: 'cid2', direct: false } }, config))
      .toEqual({ listened: true, observed: true, row: 'cid2' })
    expect(dingtalkKind.scope!({ meta: { chatId: 'cidOther', direct: false } }, config))
      .toEqual({ listened: true, observed: false, row: 'other' })
    expect(dingtalkKind.scope!({ meta: { chatId: 'cidDm', direct: true } }, config))
      .toEqual({ listened: false, reason: 'direct_messages_not_allowed' })
  })

  it('opens Stream connections and sends group/DM/gone replies via OpenAPI and webhook fallback', async () => {
    const calls: { url: string; body: unknown }[] = []
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, body })
      if (url.endsWith('/gateway/connections/open')) return new Response(JSON.stringify({ endpoint: 'wss://dt.example/ws', ticket: 'tk1' }), { status: 200 })
      if (url.endsWith('/oauth2/accessToken')) return new Response(JSON.stringify({ accessToken: 'tok1', expireIn: 7200 }), { status: 200 })
      if (url.endsWith('/groupMessages/send')) return new Response('{}', { status: 200 })
      if (url.endsWith('/oToMessages/batchSend')) return new Response('not found', { status: 404 })
      if (url.includes('sendBySession')) return new Response('{}', { status: 200 })
      return new Response('err', { status: 500 })
    }

    expect(await openDingTalkStream('app1', 'sec1', fakeFetch)).toEqual({ endpoint: 'wss://dt.example/ws', ticket: 'tk1' })
    expect(JSON.parse(streamAck('msg1', { response: null }))).toMatchObject({ code: 200, headers: { messageId: 'msg1' } })

    const groupOut = await sendDingTalkMessage({
      id: 'out1',
      kind: 'reply',
      text: 'Done',
      channel: { source: 'dingtalk', thread: 'dingtalk:cid1:m1', address: { conversationId: 'cid1', conversationType: '2', senderId: 'u1' } },
    }, { clientId: 'app1', clientSecret: 'sec1' }, fakeFetch)
    expect(groupOut).toBe('sent')

    const goneOut = await sendDingTalkMessage({
      id: 'out2',
      kind: 'reply',
      text: 'Done',
      channel: { source: 'dingtalk', thread: 'dingtalk:cidDm:m2', address: { conversationId: 'cidDm', conversationType: '1', senderId: 'u1' } },
    }, { clientId: 'app1', clientSecret: 'sec1' }, fakeFetch)
    expect(goneOut).toBe('gone')

    const webhookOut = await sendDingTalkMessage({
      id: 'out3',
      kind: 'reply',
      text: 'Done',
      channel: { source: 'dingtalk', thread: 'dingtalk:cid1:m3', address: { conversationId: 'cid1', conversationType: '2', senderId: 'u1', sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=s1' } },
    }, { clientId: '', clientSecret: '' }, fakeFetch)
    expect(webhookOut).toBe('sent')
    expect(calls.some(c => c.url.endsWith('/groupMessages/send'))).toBe(true)
  })
})
