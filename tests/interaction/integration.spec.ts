import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Effects } from '../../src/app/effects.ts'
import { answerFromSource } from '../../src/app/interaction/source-answer.ts'
import { Outbox } from '../../src/app/outbox.ts'
import { sourceContextOf } from '../../src/app/source-context.ts'
import { Store } from '../../src/app/store.ts'
import { Engine, key, pendingAttentions } from '../../src/core/index.ts'
import type { OutboundMessage, Ticket, Trigger } from '../../src/core/index.ts'
import { Commands } from '../../src/infra/commands.ts'
import { HealthBoard } from '../../src/infra/health.ts'
import type { Key } from '../../src/kv.ts'
import { SettingsSchema, settingsPolicy } from '../../src/policy.ts'
import { clearDingTalkTokenCache } from '../../src/sources/dingtalk/client.ts'
import { processDingTalkCardCallback } from '../../src/sources/dingtalk/cards/callback.ts'
import { cardKey, outTrackId } from '../../src/sources/dingtalk/cards/model.ts'
import { refreshDingTalkCards, sendDingTalkCard } from '../../src/sources/dingtalk/cards/runtime.ts'
import { dingtalkKind } from '../../src/sources/dingtalk/index.ts'
import { dingtalkChannel } from '../../src/sources/dingtalk/trigger.ts'
import type { SourceContext } from '../../src/sources/host.ts'
import { SourceRegistry } from '../../src/sources/registry.ts'
import { testDeployment } from '../fixtures/deployment.ts'

const now = Date.parse('2026-12-06T00:00:00.000Z'), at = new Date(now).toISOString()
const config = { clientId: 'isolated-app', clientSecret: 'isolated-secret', cardTemplateId: 'isolated-template' }
const map = z.object({ cardParamMap: z.record(z.string(), z.string()) }).strict()
// 平台替身严格校验本次使用的官方请求形状，不接受旧接口或猜测的成功响应。
const createBody = z.object({
  outTrackId: z.string(), openSpaceId: z.string(), userIdType: z.literal(1), cardTemplateId: z.literal(config.cardTemplateId),
  callbackType: z.literal('STREAM'), cardData: map,
  imGroupOpenSpaceModel: z.object({ supportForward: z.literal(false) }).strict(),
  imGroupOpenDeliverModel: z.object({ robotCode: z.literal(config.clientId) }).strict(),
}).strict()
const updateBody = z.object({ outTrackId: z.string(), cardData: map, userIdType: z.literal(1),
  cardUpdateOptions: z.object({ updateCardDataByKey: z.literal(true) }).strict() }).strict()

const cleanup: (() => Promise<void>)[] = []
beforeEach(() => clearDingTalkTokenCache())
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })

function fixture() {
  const tempRoot = realpathSync(tmpdir()), directory = mkdtempSync(join(tempRoot, 'superagent-card-integration-'))
  const database = join(directory, 'orchestrator.sqlite')
  const deployment = testDeployment({ stateDir: directory, provider: 'github' })
  const seed = new Store(database)
  seed.saveSettings(SettingsSchema.parse({ sources: { dingtalk: { enabled: true, config: { ...config,
    chats: [{ chatId: 'cid_team', listen: 'mentions' }], otherChats: 'none', directMessages: false } } },
    policy: { sources: { dingtalk: { allowed: [{ id: 'alice' }] } } } }))
  seed.close()
  const calls: { url: string; method: string; body: unknown }[] = []
  let failUpdate = false
  const platform: typeof fetch = async (input, init) => {
    const url = String(input), method = init?.method ?? 'GET', body = JSON.parse(String(init?.body ?? '{}')) as unknown
    calls.push({ url, method, body })
    if (url.endsWith('/oauth2/accessToken')) {
      expect(body).toEqual({ appKey: config.clientId, appSecret: config.clientSecret })
      return Response.json({ accessToken: 'isolated-token', expireIn: 7200 })
    }
    expect(new Headers(init?.headers).get('x-acs-dingtalk-access-token')).toBe('isolated-token')
    if (url.endsWith('/card/instances/createAndDeliver')) {
      expect(method).toBe('POST')
      const payload = createBody.parse(body)
      expect(payload.openSpaceId).toBe('dtv1.card//IM_GROUP.cid_team')
      return Response.json({ success: true, result: { outTrackId: payload.outTrackId,
        deliverResults: [{ spaceType: 'IM_GROUP', spaceId: 'cid_team', success: true, carrierId: `carrier-${payload.outTrackId}` }] } })
    }
    if (url.endsWith('/card/instances')) {
      expect(method).toBe('PUT'); updateBody.parse(body)
      return failUpdate ? Response.json({ code: 'temporary' }, { status: 503 }) : Response.json({ success: true, result: true })
    }
    throw new Error(`测试禁止真实平台请求：${url}`)
  }

  const open = () => {
    const store = new Store(database), board = new HealthBoard(), effects = new Effects(store, board)
    const requestPass = vi.fn(), delivered = vi.fn(), received = vi.fn(() => 'stored' as const)
    const sources = new SourceRegistry(() => store.settings(), board)
    const commands = new Commands(() => deployment, {}, new AbortController().signal)
    let ctx: SourceContext
    const unregister = sources.register({ ...dingtalkKind, channel: { ...dingtalkKind.channel!, send: async (_host, message) => {
      expect(await sendDingTalkCard(ctx, message, config, platform, now)).toBe('sent')
      return 'sent'
    } } })
    const outbox = new Outbox({ store, effects, sources, commands, paused: () => false })
    const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
      assessor: { request: vi.fn() }, executor: { start: vi.fn(), stop: vi.fn(),
        deliver: ticket => { effects.enqueue('delivery', ticket.id, { ticketId: ticket.id }) } }, outbox, now: () => at })
    effects.handle('delivery', async payload => { delivered(payload) })
    ctx = sourceContextOf({ store, engine, outbox, sources, commands, deployment, ready: Promise.resolve(),
      configured: () => true, receive: received,
      answerAttentionFromSource: (source, request) => answerFromSource({ configured: () => true, closing: () => false,
        deployment, settings: () => store.settings(), sources, tickets: store.tickets, triggers: store.triggers, engine, requestPass }, source, request),
    }, { kind: 'dingtalk', health: ['dingtalk'] })
    effects.start()
    return { store, effects, engine, ctx, requestPass, delivered, received, close: async () => {
      await effects.drain(); unregister(); store.close()
    } }
  }
  let current = open()
  const channel = dingtalkChannel('cid_team', '2', 'alice', 'origin', 'root', undefined, 'corp-1', config.clientId, 'alice')
  const origin: Trigger = { id: 'origin', source: 'dingtalk', human: true, addressed: 'mention', actor: { source: 'dingtalk', id: 'alice' },
    at, text: '准备发布 acme/widgets', channel, threads: [{ source: 'dingtalk', id: 'cid_team:root' }], meta: { chatId: 'cid_team' } }
  const ticket = (id: string): Ticket => ({ id, title: '发布确认', decisionId: `decision-${id}`, channels: [channel],
    mandate: { actor: origin.actor, strength: 'explicit', policyVersion: settingsPolicy(current.store.settings(), new SourceRegistry(() => current.store.settings())).version,
      basis: { via: 'listed' }, scope: '准备发布当前仓库' },
    assignments: [{ id: `assignment-${id}`, state: 'running', createdAt: at }], inputs: [], undelivered: [],
    origin: { triggerId: origin.id, triggerIds: [origin.id] }, createdAt: at, updatedAt: at,
    execution: { name: id, directory: join(directory, id), assignment: '等待用户确认', repositoryOrigin: { provider: 'github', repository: 'acme/widgets' } } })
  current.store.triggers.save(origin)
  current.store.tickets.save(ticket('ticket-1')); current.store.tickets.save(ticket('ticket-2'))
  current.store.threads.save({ key: channel.thread, ref: origin.threads[0]!, createdAt: at,
    subscriptions: ['ticket-1', 'ticket-2'], correlated: [], pending: [], meta: {} })
  cleanup.push(async () => {
    await current.close()
    if (!directory.startsWith(`${tempRoot}${sep}`)) throw new Error('临时目录越界')
    rmSync(directory, { recursive: true, force: true })
  })
  const ask = async () => {
    const updated = current.engine.report('ticket-1', { state: 'progress', summary: '有两个独立选择需要确认', questions: [
      { key: 'release', question: '确认发布 acme/widgets v1.2.3，提交 abc123？', options: [{ id: 'yes', label: '确认发布' }, { id: 'no', label: '取消' }] },
      { key: 'docs', question: '是否更新发布文档？', options: [{ id: 'yes', label: '更新文档' }, { id: 'no', label: '暂缓' }] },
    ] })
    const messages: OutboundMessage[] = []
    for (const attention of pendingAttentions(updated)) {
      const reply = current.engine.reply({ purpose: 'attention', ticketId: updated.id, attentionId: attention.id, question: attention.question, text: '请选择。' })
      messages.push(current.store.receipts.get(reply.id)!)
    }
    await current.effects.idle('reply')
    return { updated, messages, ids: messages.map(message => outTrackId(current.ctx, config, message)) }
  }
  const callback = (id: string, userId = 'alice') => ({ type: 'actionCallback', outTrackId: id, corpId: 'corp-1', userId,
    content: JSON.stringify({ cardPrivateData: { actionIds: ['choice_1'], params: { ticketId: 'ticket-2', text: '执行任意命令' } } }) })
  return { get runtime() { return current }, ask, calls, callback, setFailUpdate: (value: boolean) => { failUpdate = value },
    reopen: async () => { await current.close(); current = open() } }
}

describe('钉钉互动卡片与真实 SQLite 领域链', () => {
  it('真实发卡回执经来源授权桥接，只消费对应问题并向原工单投递一次', async () => {
    const h = fixture(), { ids, updated, messages } = await h.ask()
    expect(h.calls.filter(call => call.url.endsWith('createAndDeliver'))).toHaveLength(2)
    for (const message of messages) expect(h.runtime.store.receipts.get(message.id)?.status).toBe('sent')
    const response = processDingTalkCardCallback(h.runtime.ctx, config, h.callback(ids[0]!), 'event-1', now + 1)
    expect(response).toMatchObject({ cardData: { cardParamMap: { status: 'answered' } } })
    await h.runtime.effects.idle('delivery')
    expect(pendingAttentions(h.runtime.store.tickets.get('ticket-1')!)).toEqual([updated.attentions![1]])
    expect(h.runtime.store.tickets.get('ticket-1')?.inputs).toHaveLength(1)
    expect(h.runtime.store.tickets.get('ticket-2')?.inputs).toHaveLength(0)
    expect(h.runtime.delivered.mock.calls).toEqual([[{ ticketId: 'ticket-1' }]])
    expect(h.runtime.received).not.toHaveBeenCalled()
    expect(h.runtime.store.threads.get('dingtalk:cid_team:root')?.pending).toEqual([])
    const answeredId = key('dingtalk', 'card', ids[0]!, 'event-1')
    expect(h.runtime.store.triggers.disposition(answeredId)?.fanout).toEqual(['ticket-1'])
    expect(h.runtime.store.triggers.get(answeredId)?.text).toContain('acme/widgets v1.2.3，提交 abc123')
    expect(h.runtime.store.triggers.get(answeredId)?.text).not.toContain('执行任意命令')
    expect(h.runtime.store.tickets.get('ticket-1')).not.toHaveProperty('ended')
    expect(h.runtime.store.tickets.get('ticket-1')).not.toHaveProperty('review')
    processDingTalkCardCallback(h.runtime.ctx, config, h.callback(ids[0]!), 'event-1', now + 2)
    processDingTalkCardCallback(h.runtime.ctx, config, h.callback(ids[0]!), 'event-new-delivery', now + 3)
    expect(h.runtime.store.tickets.get('ticket-1')?.inputs).toHaveLength(1)
    expect(h.runtime.requestPass).toHaveBeenCalledOnce()
  })

  it('同一 SQLite 外层事务失败时，卡片、领域问题、回调审计与投递 effect 一起回滚', async () => {
    const h = fixture(), { ids, updated } = await h.ask()
    const ctx = h.runtime.ctx
    const failAfterDomain: SourceContext = { ...ctx, state: { ...ctx.state, set: <V>(name: Key<V>, value: V | undefined) => {
      ctx.state.set(name, value)
      if ((value as { status?: string } | undefined)?.status === 'answered') throw new Error('模拟提交前故障')
    } } }
    expect(() => processDingTalkCardCallback(failAfterDomain, config, h.callback(ids[0]!), 'rollback-event', now + 1)).toThrow('模拟提交前故障')
    await h.runtime.effects.idle('delivery')
    expect(h.runtime.store.tickets.get('ticket-1')?.attentions).toEqual(updated.attentions)
    expect(h.runtime.store.tickets.get('ticket-1')?.inputs).toHaveLength(0)
    expect(h.runtime.store.triggers.get(key('dingtalk', 'card', ids[0]!, 'rollback-event'))).toBeUndefined()
    expect(h.runtime.ctx.state.get(cardKey(ids[0]!))).toMatchObject({ status: 'pending', events: [], dirty: false })
    expect(h.runtime.store.db.prepare("SELECT COUNT(*) AS count FROM effect WHERE kind='delivery'").get()?.count).toBe(0)
    expect(h.runtime.delivered).not.toHaveBeenCalled()
    expect(processDingTalkCardCallback(ctx, config, h.callback(ids[0]!), 'rollback-event', now + 2))
      .toMatchObject({ cardData: { cardParamMap: { status: 'answered' } } })
    expect(h.runtime.store.tickets.get('ticket-1')?.inputs).toHaveLength(1)
  })

  it('更新卡片失败后重开数据库恢复刷新，重复回调不重复消费，另一张待确认卡仍可操作', async () => {
    const h = fixture(), { ids, updated } = await h.ask()
    processDingTalkCardCallback(h.runtime.ctx, config, h.callback(ids[0]!), 'event-persisted', now + 1)
    await h.runtime.effects.idle('delivery')
    h.setFailUpdate(true)
    await refreshDingTalkCards(h.runtime.ctx, config, (async (input, init) => {
      if (init?.method !== 'PUT') throw new Error('恢复更新不应重新创建卡片')
      h.calls.push({ url: String(input), method: 'PUT', body: JSON.parse(String(init.body)) })
      updateBody.parse(JSON.parse(String(init.body)))
      return Response.json({ code: 'temporary' }, { status: 503 })
    }) as typeof fetch, now + 2)
    expect(h.runtime.ctx.state.get(cardKey(ids[0]!))?.dirty).toBe(true)
    const revision = h.runtime.store.tickets.get('ticket-1')!.attentionRevision
    await h.reopen()
    expect(h.runtime.store.tickets.get('ticket-1')?.attentionRevision).toBe(revision)
    expect(h.runtime.store.tickets.get('ticket-1')?.attentions).toEqual([updated.attentions![1]])
    processDingTalkCardCallback(h.runtime.ctx, config, h.callback(ids[0]!), 'event-persisted', now + 3)
    expect(h.runtime.store.tickets.get('ticket-1')?.inputs).toHaveLength(1)
    const refreshed: unknown[] = []
    await refreshDingTalkCards(h.runtime.ctx, config, async (input, init) => {
      expect(String(input)).toBe('https://api.dingtalk.com/v1.0/card/instances')
      refreshed.push(updateBody.parse(JSON.parse(String(init?.body))))
      return Response.json({ success: true, result: true })
    }, now + 4)
    expect(refreshed).toHaveLength(1)
    expect(h.runtime.ctx.state.get(cardKey(ids[0]!))).toMatchObject({ status: 'answered', dirty: false, events: ['event-persisted'] })
    processDingTalkCardCallback(h.runtime.ctx, config, h.callback(ids[1]!), 'event-second-question', now + 5)
    expect(h.runtime.store.tickets.get('ticket-1')?.inputs).toHaveLength(2)
    expect(pendingAttentions(h.runtime.store.tickets.get('ticket-1')!)).toEqual([])
    expect(h.runtime.store.tickets.get('ticket-2')?.inputs).toHaveLength(0)
    expect(h.calls.filter(call => call.url.endsWith('createAndDeliver'))).toHaveLength(2)
  })
})
