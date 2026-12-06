import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OutboundMessage, Ticket } from '../../src/core/index.ts'
import type { AnswerAttentionRequest } from '../../src/core/interaction/model.ts'
import type { SourceContext } from '../../src/sources/host.ts'
import { clearDingTalkTokenCache, openDingTalkStream } from '../../src/sources/dingtalk/client.ts'
import { dingtalkTrigger } from '../../src/sources/dingtalk/trigger.ts'
import { processDingTalkCardCallback } from '../../src/sources/dingtalk/cards/callback.ts'
import { CARD_TOPIC, CARD_RETENTION_MS, CARD_TTL_MS, cardKey, type CardConfig, type DingTalkCard } from '../../src/sources/dingtalk/cards/model.ts'
import { cardFallbackText, refreshDingTalkCards, sendDingTalkCard } from '../../src/sources/dingtalk/cards/runtime.ts'

const NOW = Date.parse('2026-12-06T01:00:00Z')
function successResponse(input: Parameters<typeof fetch>[0], init?: RequestInit): Response {
  if (String(input).endsWith('accessToken')) return new Response('{"accessToken":"token1"}')
  if (init?.method === 'PUT') return new Response('{"success":true,"result":true}')
  const body = JSON.parse(String(init?.body))
  const match = /^dtv1.card\/\/(IM_[A-Z]+)\.(.+)$/.exec(body.openSpaceId)!
  const delivered = [{ spaceType: match[1], spaceId: match[2], success: true, carrierId: `carrier-${body.outTrackId}` }]
  return new Response(JSON.stringify({ success: true, result: String(input).endsWith('/deliver')
    ? delivered : { outTrackId: body.outTrackId, deliverResults: delivered } }))
}
function setup() {
  const values = new Map<string, unknown>()
  let config: (CardConfig & Record<string, unknown>) | undefined = { clientId: 'app1', clientSecret: 'secret1', cardTemplateId: 'template1' }
  const initialConfig = { ...config }
  const message: OutboundMessage = { id: 'message1', kind: 'reply', text: '是否按当前方案继续？', ticketId: 'ticket1',
    channel: { source: 'dingtalk', thread: 'dingtalk:cid1:root1',
      address: { conversationId: 'cid1', conversationType: '2', senderId: 'alice', staffId: 'alice', corpId: 'corp1', appId: 'app1' } },
    interaction: { ticketId: 'ticket1', attentionId: 'attention1', assignmentId: 'assignment1', policyVersion: 'policy1',
      question: '是否按当前方案继续？', options: [{ id: 'yes', label: '继续' }, { id: 'no', label: '取消' }] } }
  const ticket = { id: 'ticket1', attention: { id: 'attention1' }, attentions: [{ id: 'attention1' }],
    assignments: [{ id: 'assignment1', state: 'running' }] } as unknown as Ticket
  const answer = vi.fn((_request: AnswerAttentionRequest) => ({ status: 'accepted' as const, option: { id: 'yes', label: '继续' } }))
  const ctx = { deployment: { stateDir: '/state/project1', provider: 'github', repository: 'team/repo' },
    config: () => config, answerAttention: answer, atomic: <T>(work: () => T) => work(),
    state: { get: (name: string) => structuredClone(values.get(name)),
      set: (name: string, value: unknown) => value === undefined ? values.delete(name) : values.set(name, structuredClone(value)),
      keys: (prefix: { prefix: string }) => [...values.keys()].filter(key => key.startsWith(prefix.prefix)) },
    tickets: { get: (id: string) => id === ticket.id ? ticket : undefined }, report: vi.fn(),
  } as unknown as SourceContext
  const requests: { url: string; body: any; method?: string }[] = []
  const http: typeof fetch = vi.fn(async (input, init) => {
    const url = String(input)
    requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined, method: init?.method })
    return successResponse(input, init)
  })
  const card = () => [...values.values()].find(value => (value as DingTalkCard).outTrackId) as DingTalkCard
  const event = (actionId = 'choice_1', overrides: Record<string, unknown> = {}) => ({ type: 'actionCallback',
    outTrackId: card().outTrackId, corpId: 'corp1', userId: 'alice',
    content: JSON.stringify({ cardPrivateData: { actionIds: [actionId], params: { ticketId: 'forged-ticket', text: 'forged text' } } }), ...overrides })
  return { ctx, message, ticket, answer, http, requests, initialConfig, values, card, event,
    setConfig: (next: typeof config) => { config = next } }
}

describe('钉钉互动确认卡片', () => {
  beforeEach(() => clearDingTalkTokenCache())

  it('群聊创建固定模板变量与 STREAM 回调；重复投递复用持久化记录', async () => {
    const t = setup()
    expect(await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)).toBe('sent')
    expect(await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)).toBe('sent')
    const cards = t.requests.filter(request => request.url.endsWith('createAndDeliver'))
    expect(cards).toHaveLength(1)
    expect(cards[0]!.body).toMatchObject({ callbackType: 'STREAM', userIdType: 1,
      cardTemplateId: 'template1', openSpaceId: 'dtv1.card//IM_GROUP.cid1',
      imGroupOpenDeliverModel: { robotCode: 'app1' }, imGroupOpenSpaceModel: { supportForward: false },
      cardData: { cardParamMap: { title: 'SuperAgent · 待确认', text: t.message.text, status: 'pending', response: '',
        choice1Label: '继续', choice1Visible: 'true', choice2Label: '取消', choice2Visible: 'true', choice3Visible: 'false',
        options: JSON.stringify(t.message.interaction!.options) } } })
    expect(cards[0]!.body).not.toHaveProperty('callbackRouteKey')
    expect(t.card().delivery).toBe('sent')
  })

  it('机器人单聊投递使用原始员工身份并绑定企业和 AppKey', async () => {
    const t = setup()
    t.message.channel.address.conversationType = '1'
    await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)
    expect(t.requests.at(-1)!.body).toMatchObject({ openSpaceId: 'dtv1.card//IM_ROBOT.alice',
      imRobotOpenDeliverModel: { spaceType: 'IM_ROBOT', robotCode: 'app1' } })
    expect(t.card()).toMatchObject({ appId: 'app1', corpId: 'corp1' })
  })

  it('卡片和文字均显示真实批准问题，固定slot不会被原始option id碰撞改变含义', async () => {
    const t = setup()
    t.message.text = '是否继续？'
    t.message.interaction!.question = '确认发布 team/repo 的 v1.2.3，提交 abcdef？'
    t.message.interaction!.options = [{ id: 'choice_2', label: '发布指定版本' }, { id: 'choice_1', label: '取消发布' }]
    expect(cardFallbackText(t.message)).toContain('确认发布 team/repo 的 v1.2.3，提交 abcdef？')
    await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)
    expect(t.requests.at(-1)!.body.cardData.cardParamMap.text).toBe(t.message.interaction!.question)
    processDingTalkCardCallback(t.ctx, t.initialConfig, t.event('choice_1'), 'event1', NOW)
    expect(t.answer).toHaveBeenCalledWith(expect.objectContaining({ optionId: 'choice_2' }))
  })

  it('普通回复、开放问题或缺少模板/可信企业/机器人身份/主机能力均选择文本', async () => {
    const scenarios = [
      (t: ReturnType<typeof setup>) => { delete t.message.interaction },
      (t: ReturnType<typeof setup>) => { t.message.interaction!.options = [] },
      (t: ReturnType<typeof setup>) => { delete t.initialConfig.cardTemplateId },
      (t: ReturnType<typeof setup>) => { delete t.message.channel.address.corpId },
      (t: ReturnType<typeof setup>) => { delete t.message.channel.address.appId },
      (t: ReturnType<typeof setup>) => { delete t.message.channel.address.staffId },
      (t: ReturnType<typeof setup>) => { delete t.ctx.answerAttention },
    ]
    for (const scenario of scenarios) {
      const t = setup()
      scenario(t)
      expect(await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)).toBe('text')
      expect(t.requests).toHaveLength(0)
    }
    const t = setup()
    expect(cardFallbackText(t.message)).toContain('1. 继续\n2. 取消')
    t.message.interaction!.question = 'word '.repeat(101)
    expect(() => cardFallbackText(t.message)).toThrow('maximum is 100')
  })

  it('来自平台的真实点击只消费一次，回调 params 不能改变任务、问题或文字', async () => {
    const t = setup()
    await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)
    const response = processDingTalkCardCallback(t.ctx, t.initialConfig, t.event(), 'event1', NOW)
    expect(response).toMatchObject({ cardData: { cardParamMap: { status: 'answered' } } })
    const request = t.answer.mock.calls[0]![0] as any
    expect(request).toMatchObject({ ticketId: 'ticket1', attentionId: 'attention1', assignmentId: 'assignment1', optionId: 'yes',
      trigger: { human: true, actor: { source: 'dingtalk', id: 'alice' }, text: '', addressed: 'mention',
        meta: { chatId: 'cid1', direct: false, corpId: 'corp1' }, threads: [{ source: 'dingtalk', id: 'cid1:root1' }] } })
    expect(JSON.stringify(request)).not.toContain('forged')
    processDingTalkCardCallback(t.ctx, t.initialConfig, t.event(), 'event1', NOW)
    processDingTalkCardCallback(t.ctx, t.initialConfig, t.event('choice_2'), 'event2', NOW)
    expect(t.answer).toHaveBeenCalledTimes(1)
    expect(t.card()).toMatchObject({ status: 'answered', dirty: true, events: ['event1'] })
  })

  it('不同企业、DM 非接收人、无效选项、伪造多 action 和未知卡不进入核心', async () => {
    const t = setup()
    t.message.channel.address.conversationType = '1'
    await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)
    for (const payload of [t.event('choice_1', { corpId: 'corp2' }), t.event('choice_1', { userId: 'mallory' }),
      t.event('unknown'), t.event('choice_1', { outTrackId: 'unknown' }), t.event('choice_5'), t.event('yes'),
      t.event('choice_1', { content: { cardPrivateData: { actionIds: ['choice_1', 'choice_2'] } } })]) {
      processDingTalkCardCallback(t.ctx, t.initialConfig, payload, 'event1', NOW)
    }
    expect(t.answer).not.toHaveBeenCalled()
    expect(t.card().status).toBe('pending')
  })

  it('旧 assignment、已清除问题和过期卡片均拒绝迟到点击', async () => {
    for (const [index, mutate] of [
      (t: ReturnType<typeof setup>) => { t.ticket.assignments[0]!.id = 'new-assignment' },
      (t: ReturnType<typeof setup>) => { t.ticket.attentions = []; delete t.ticket.attention },
      (t: ReturnType<typeof setup>) => { t.ticket.ended = { at: new Date(NOW).toISOString(), by: 'human', outcome: 'stopped' } },
      (_t: ReturnType<typeof setup>) => {},
    ].entries()) {
      const t = setup()
      await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)
      mutate(t)
      processDingTalkCardCallback(t.ctx, t.initialConfig, t.event(), 'event1', index === 3 ? NOW + CARD_TTL_MS : NOW)
      expect(t.answer).not.toHaveBeenCalled()
      expect(t.card().status).toBe('expired')
    }
  })

  it('源关闭、凭据切换、模板切换及部署切换后旧连接也不能消费', async () => {
    for (const mutate of [
      (t: ReturnType<typeof setup>) => t.setConfig(undefined),
      (t: ReturnType<typeof setup>) => t.setConfig({ ...t.initialConfig, clientSecret: 'new-secret' }),
      (t: ReturnType<typeof setup>) => t.setConfig({ ...t.initialConfig, cardTemplateId: 'new-template' }),
      (t: ReturnType<typeof setup>) => { t.ctx.deployment.stateDir = '/state/another-project' },
    ]) {
      const t = setup()
      await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)
      mutate(t)
      processDingTalkCardCallback(t.ctx, t.initialConfig, t.event(), 'event1', NOW)
      expect(t.answer).not.toHaveBeenCalled()
    }
  })

  it('核心拒绝权限时卡片仍待答；核心判定 stale 时卡片失效', async () => {
    const t = setup()
    await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)
    t.answer.mockReturnValue({ status: 'forbidden' } as never)
    processDingTalkCardCallback(t.ctx, t.initialConfig, t.event(), 'event1', NOW)
    expect(t.card().status).toBe('pending')
    t.answer.mockReturnValue({ status: 'stale' } as never)
    processDingTalkCardCallback(t.ctx, t.initialConfig, t.event(), 'event2', NOW)
    expect(t.card().status).toBe('expired')
  })

  it('创建超时后保持同 outTrackId 重试，绝不自动发另一条文字授权', async () => {
    const t = setup()
    const creating: string[] = []
    let fail = true
    const http: typeof fetch = async (input, init) => {
      if (String(input).endsWith('accessToken')) return new Response('{"accessToken":"token1"}')
      creating.push(JSON.parse(String(init?.body)).outTrackId)
      if (fail) throw new DOMException('timeout', 'TimeoutError')
      return successResponse(input, init)
    }
    await expect(sendDingTalkCard(t.ctx, t.message, t.initialConfig, http, NOW)).rejects.toThrow('timeout')
    expect(t.card()).toMatchObject({ delivery: 'creating', uncertain: true })
    fail = false
    expect(await sendDingTalkCard(t.ctx, t.message, t.initialConfig, http, NOW + 1000)).toBe('sent')
    expect(creating).toHaveLength(2)
    expect(new Set(creating).size).toBe(1)
  })

  it('明确不支持可降级；已有模糊投放后不能因下一次404降级', async () => {
    const t = setup()
    const unsupported: typeof fetch = async input => String(input).endsWith('accessToken')
      ? new Response('{"accessToken":"token1"}') : new Response('unsupported', { status: 404 })
    expect(await sendDingTalkCard(t.ctx, t.message, t.initialConfig, unsupported, NOW)).toBe('text')
    expect(t.card().delivery).toBe('fallback')
    clearDingTalkTokenCache()
    const uncertain = setup()
    const timeout: typeof fetch = async input => String(input).endsWith('accessToken')
      ? new Response('{"accessToken":"token1"}') : Promise.reject(new Error('network'))
    await expect(sendDingTalkCard(uncertain.ctx, uncertain.message, uncertain.initialConfig, timeout, NOW)).rejects.toThrow('network')
    await expect(sendDingTalkCard(uncertain.ctx, uncertain.message, uncertain.initialConfig, unsupported, NOW)).rejects.toThrow('404')
    expect(uncertain.card().delivery).toBe('creating')
  })

  it('HTTP200或顶层success不等于目标投递成功，空结果/错误目标/失败投递都保留待重试', async () => {
    for (const result of [
      {}, { success: true, result: {} },
      { success: true, result: { deliverResults: [{ spaceType: 'IM_GROUP', spaceId: 'cid1', success: false }] } },
      { success: true, result: { deliverResults: [{ spaceType: 'IM_GROUP', spaceId: 'another-chat', success: true }] } },
    ]) {
      clearDingTalkTokenCache()
      const t = setup()
      const http: typeof fetch = async (input, init) => {
        if (String(input).endsWith('accessToken')) return successResponse(input, init)
        const body = JSON.parse(String(init?.body))
        return new Response(JSON.stringify({ ...result, ...'result' in result
          ? { result: { ...result.result, outTrackId: body.outTrackId } } : {} }))
      }
      await expect(sendDingTalkCard(t.ctx, t.message, t.initialConfig, http, NOW)).rejects.toThrow('did not confirm')
      expect(t.card()).toMatchObject({ delivery: 'creating', uncertain: true })
    }
  })

  it('精确实例已存在错误只重投同实例同场域，并严格检查投递响应', async () => {
    const t = setup()
    const calls: { url: string; body: any }[] = []
    const http: typeof fetch = async (input, init) => {
      const url = String(input), body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, body })
      if (url.endsWith('createAndDeliver')) return new Response('{"code":"param.cardAlreadyExist"}', { status: 400 })
      return successResponse(input, init)
    }
    expect(await sendDingTalkCard(t.ctx, t.message, t.initialConfig, http, NOW)).toBe('sent')
    const create = calls.find(call => call.url.endsWith('createAndDeliver'))!.body
    const delivery = calls.find(call => call.url.endsWith('/deliver'))!.body
    expect(delivery).toEqual({ outTrackId: create.outTrackId, openSpaceId: create.openSpaceId,
      userIdType: 1, imGroupOpenDeliverModel: { robotCode: 'app1' } })
    expect(t.card().carrierId).toBe(`carrier-${create.outTrackId}`)
    clearDingTalkTokenCache()
    const ambiguous = setup()
    const invalid: typeof fetch = async (input, init) => String(input).endsWith('/deliver')
      ? new Response('{"success":true,"result":[]}') : http(input, init)
    await expect(sendDingTalkCard(ambiguous.ctx, ambiguous.message, ambiguous.initialConfig, invalid, NOW)).rejects.toThrow('did not confirm')
    expect(ambiguous.card().delivery).toBe('creating')
    const absent = setup()
    const missingDelivery: typeof fetch = async (input, init) => String(input).endsWith('/deliver')
      ? new Response('delivery route missing', { status: 404 }) : http(input, init)
    await expect(sendDingTalkCard(absent.ctx, absent.message, absent.initialConfig, missingDelivery, NOW)).rejects.toThrow('404')
    expect(absent.card().delivery).toBe('creating')
  })

  it('卡片更新失败持久化 dirty，重试只更新卡片而不重复回答', async () => {
    const t = setup()
    await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)
    processDingTalkCardCallback(t.ctx, t.initialConfig, t.event(), 'event1', NOW)
    const failedUpdate: typeof fetch = async () => new Response('retry', { status: 503 })
    await refreshDingTalkCards(t.ctx, t.initialConfig, failedUpdate, NOW)
    expect(t.card().dirty).toBe(true)
    await refreshDingTalkCards(t.ctx, t.initialConfig, t.http, NOW)
    expect(t.requests.at(-1)).toMatchObject({ method: 'PUT', body: { outTrackId: t.card().outTrackId,
      cardData: { cardParamMap: { status: 'answered' } }, cardUpdateOptions: { updateCardDataByKey: true } } })
    expect(t.card().dirty).toBe(false)
    processDingTalkCardCallback(t.ctx, t.initialConfig, t.event(), 'event1', NOW)
    expect(t.answer).toHaveBeenCalledTimes(1)
  })

  it('更新HTTP200但result=false不清除dirty', async () => {
    const t = setup()
    await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)
    processDingTalkCardCallback(t.ctx, t.initialConfig, t.event(), 'event1', NOW)
    await refreshDingTalkCards(t.ctx, t.initialConfig, async () => new Response('{"success":true,"result":false}'), NOW)
    expect(t.card().dirty).toBe(true)
  })

  it('多个独立问题分别持久化和消费，不混用确认结果', async () => {
    const t = setup()
    t.ticket.attentions!.push({ id: 'attention2', question: '另一个问题' })
    await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)
    const first = t.card()
    const second = structuredClone(t.message)
    second.id = 'message2'; second.interaction!.attentionId = 'attention2'
    await sendDingTalkCard(t.ctx, second, t.initialConfig, t.http, NOW)
    const records = [...t.values.values()].filter(value => (value as DingTalkCard).outTrackId) as DingTalkCard[]
    expect(records).toHaveLength(2)
    const other = records.find(card => card.interaction.attentionId === 'attention2')!
    processDingTalkCardCallback(t.ctx, t.initialConfig, t.event('choice_1', { outTrackId: first.outTrackId }), 'event1', NOW)
    expect(t.ctx.state.get(cardKey(other.outTrackId))!.status).toBe('pending')
    processDingTalkCardCallback(t.ctx, t.initialConfig, t.event('choice_2', { outTrackId: other.outTrackId }), 'event2', NOW)
    expect(t.answer).toHaveBeenCalledTimes(2)
  })

  it('刷新互斥且保留更新期间的新状态，切换账号后不清除旧 dirty', async () => {
    const t = setup()
    await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)
    processDingTalkCardCallback(t.ctx, t.initialConfig, t.event(), 'event1', NOW)
    let release!: () => void
    const response = new Promise<void>(resolve => { release = resolve })
    const update = vi.fn<typeof fetch>(async (input, init) => { await response; return successResponse(input, init) })
    const first = refreshDingTalkCards(t.ctx, t.initialConfig, update, NOW)
    await refreshDingTalkCards(t.ctx, t.initialConfig, update, NOW)
    expect(update).toHaveBeenCalledTimes(1)
    t.setConfig({ ...t.initialConfig, clientSecret: 'changed' })
    release(); await first
    expect(t.card().dirty).toBe(true)
  })

  it('创建期间更换模板后旧响应不会恢复可用卡片或触发文本降级', async () => {
    const t = setup()
    let release!: () => void
    const response = new Promise<void>(resolve => { release = resolve })
    const http: typeof fetch = async (input, init) => {
      if (String(input).endsWith('accessToken')) return new Response('{"accessToken":"token1"}')
      await response; return successResponse(input, init)
    }
    const sending = sendDingTalkCard(t.ctx, t.message, t.initialConfig, http, NOW)
    await Promise.resolve(); await Promise.resolve()
    t.setConfig({ ...t.initialConfig, cardTemplateId: '' })
    release(); expect(await sending).toBe('sent')
    expect(t.card()).toMatchObject({ status: 'expired', delivery: 'sent' })
    expect(await sendDingTalkCard(t.ctx, t.message, { ...t.initialConfig, clientId: 'another-app' }, t.http, NOW)).toBe('sent')
    expect(t.requests).toHaveLength(0)
  })

  it('更换模板仅本地失效旧卡且30天清理，旧回调不能恢复已清理记录', async () => {
    const t = setup()
    await sendDingTalkCard(t.ctx, t.message, t.initialConfig, t.http, NOW)
    const event = t.event()
    const changed = { ...t.initialConfig, cardTemplateId: '' }
    t.setConfig(changed)
    await refreshDingTalkCards(t.ctx, changed, t.http, NOW + 1000)
    expect(t.card()).toMatchObject({ status: 'expired', dirty: false })
    expect(t.requests.filter(request => request.method === 'PUT')).toHaveLength(0)
    await refreshDingTalkCards(t.ctx, changed, t.http, NOW + CARD_RETENTION_MS)
    expect(t.ctx.state.keys(cardKey)).toHaveLength(0)
    processDingTalkCardCallback(t.ctx, changed, event, 'event-late', NOW + CARD_RETENTION_MS)
    expect(t.answer).not.toHaveBeenCalled()
  })

  it('可选卡片 Stream 订阅兼容旧参数；平台企业和接收机器人身份保留在 channel', async () => {
    const t = setup()
    const http: typeof fetch = async (_input, init) => {
      t.requests.push({ url: 'gateway', body: JSON.parse(String(init?.body)) })
      return new Response('{"endpoint":"wss://example.invalid","ticket":"isolated"}')
    }
    await openDingTalkStream('app1', 'secret1', http)
    expect(t.requests.at(-1)!.body.subscriptions).toHaveLength(1)
    await openDingTalkStream('app1', 'secret1', http, true)
    expect(t.requests.at(-1)!.body.subscriptions).toContainEqual({ type: 'CALLBACK', topic: CARD_TOPIC })
    const trigger = dingtalkTrigger({ msgId: 'm1', conversationId: 'cid1', conversationType: '2', senderStaffId: 'alice',
      senderCorpId: 'corp1', robotCode: 'app1', text: { content: '确认问题' } })!
    expect(trigger.channel!.address).toMatchObject({ corpId: 'corp1', appId: 'app1' })
  })
})
