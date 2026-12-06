import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, UserError, ticketStage } from '../src/core/index.ts'
import type { Assessor, Executor, Outbox, Policy, SourceScope, Trigger } from '../src/core/index.ts'
import { ticketExecution } from '../src/executor/dsh.ts'
import { resultRelay } from '../src/app/notices.ts'
import { SettingsSchema } from '../src/policy.ts'

function setup(reviewGate = true) {
  const repo = new MemoryRepositories()
  const delivered: string[] = []
  const started: string[] = []
  const sent: string[] = []
  const executor: Executor = {
    start(_ticket, assignment) { started.push(assignment.id) },
    deliver(ticket) { delivered.push(ticket.id) },
    stop() {},
  }
  const assessor: Assessor = { request() {} }
  const outbox: Outbox = {
    send(msg) { sent.push(msg.id) },
    status(id) { return sent.includes(id) ? 'pending' : undefined },
    withdraw() {},
  }
  const scope: SourceScope = { scope: () => ({ listened: true, observed: false }) }
  const policy = (): Policy => ({
    version: 'v1',
    paused: false,
    evalTimeoutMs: 60_000,
    reviewGate,
    gate: () => ({
      admissible: true,
      strength: 'explicit',
      basis: { source: 'github', via: 'addressed', addressed: 'mention' },
    }),
    revalidate: () => true,
    admitsInferred: () => true,
  })
  let tick = 0
  const engine = new Engine({
    repo,
    scope,
    policy,
    assessor,
    executor,
    outbox,
    now: () => new Date(Date.parse('2026-12-01T00:00:00Z') + ++tick * 1000).toISOString(),
  })

  const trigger: Trigger = {
    id: 't1',
    source: 'github',
    threads: [{ source: 'github', id: '1' }],
    actor: { source: 'github', id: 'alice' },
    human: true,
    addressed: 'mention',
    at: '2026-12-01T00:00:00Z',
    text: '@bot fix bug',
    channel: { source: 'github', thread: 'github:1', address: { number: '1' } },
    meta: {},
  }
  engine.receive(trigger)
  engine.evaluateDue()
  const decision = engine.decide('t1', {
    kind: 'accept',
    title: 'Fix bug',
    scope: 'Fix the login bug',
    reason: 'explicit request',
    name: 'fix-bug',
  })
  const ticketId = decision.ticketId!
  const ticket = repo.tickets.get(ticketId)!
  engine.assignmentStarted(ticketId, ticket.assignments[0]!.id)
  return { engine, repo, ticketId, delivered, sent }
}

describe('Review Gate', () => {
  it('holds a ready report at pending review, rejects with worker feedback, and completes on approve', () => {
    const { engine, repo, ticketId, delivered } = setup(true)

    // 1. Worker reports ready -> held at pending review, ticket stays open.
    const afterReady = engine.report(ticketId, { state: 'ready', summary: 'Implemented fix' })
    expect(afterReady.ended).toBeUndefined()
    expect(afterReady.review?.state).toBe('pending')
    expect(ticketStage(afterReady)).toEqual({ stage: 'working' })

    // 2. Result reply is refused while review is pending.
    expect(() => engine.reply({ purpose: 'result', ticketId, text: 'Done' })).toThrow(UserError)
    expect(() => engine.reply({ purpose: 'result', ticketId, text: 'Done' })).toThrow(/review/i)

    // 3. Reject without note is refused; reject with note delivers rework feedback to worker.
    expect(() => engine.reviewTicket(ticketId, 'reject', '   ')).toThrow(/note/i)
    const afterReject = engine.reviewTicket(ticketId, 'reject', 'Add unit tests for edge case')
    expect(afterReject.review?.state).toBe('rejected')
    expect(afterReject.review?.note).toBe('Add unit tests for edge case')
    expect(afterReject.inputs.at(-1)).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Add unit tests for edge case'),
    })
    expect(delivered).toContain(ticketId)

    // 4. Worker reports ready again -> pending review again, and resultRelay flags review_pending.
    const readyAgain = engine.report(ticketId, { state: 'ready', summary: 'Added tests' })
    expect(readyAgain.review?.state).toBe('pending')
    expect(JSON.parse(resultRelay(readyAgain, 'ready', 'Added tests').text)).toMatchObject({ review_pending: true })

    // 5. Approve -> ends ticket as completed and allows result reply.
    const approved = engine.reviewTicket(ticketId, 'approve', 'Verified tests')
    expect(approved.review?.state).toBe('approved')
    expect(approved.ended?.outcome).toBe('completed')
    expect(engine.reply({ purpose: 'result', ticketId, text: 'Fixed and tested.' }).status).toBe('pending')
    expect(repo.tickets.get(ticketId)?.ended?.outcome).toBe('completed')
  })

  it('transitions a PR-backed ticket to person/review upon approval without ending it early', () => {
    const { engine, ticketId } = setup(true)
    engine.bindThread(ticketId, { source: 'github', id: '42' }, true)

    const afterReady = engine.report(ticketId, { state: 'ready', summary: 'Opened PR #42' })
    expect(afterReady.review?.state).toBe('pending')
    expect(ticketStage(afterReady)).toEqual({ stage: 'working' })

    const approved = engine.reviewTicket(ticketId, 'approve')
    expect(approved.ended).toBeUndefined()
    expect(approved.review?.state).toBe('approved')
    expect(ticketStage(approved)).toEqual({ stage: 'person', action: 'review' })
    expect(engine.reply({ purpose: 'result', ticketId, text: 'PR #42 is ready for review.' }).status).toBe('pending')
  })

  it('persists structured acceptanceCriteria on the ticket and renders them into worker execution', () => {
    const { engine, repo } = setup(true)
    const t2: Trigger = {
      id: 't2',
      source: 'github',
      threads: [{ source: 'github', id: '2' }],
      actor: { source: 'github', id: 'alice' },
      human: true,
      addressed: 'mention',
      at: '2026-12-01T00:05:00Z',
      text: '@bot add login',
      channel: { source: 'github', thread: 'github:2', address: { number: '2' } },
      meta: {},
    }
    engine.receive(t2)
    engine.evaluateDue()
    const criteria = ['Add /login route', 'Cover invalid password with unit test']
    const decision = engine.decide('t2', {
      kind: 'accept',
      title: 'Add login',
      scope: 'Add login route and tests',
      reason: 'explicit request',
      name: 'add-login',
      acceptanceCriteria: criteria,
    })
    const ticket = repo.tickets.get(decision.ticketId!)!
    expect(ticket.acceptanceCriteria).toEqual(criteria)
    const exec = ticketExecution(ticket, {
      kind: 'accept',
      title: 'Add login',
      scope: 'Add login route and tests',
      reason: 'explicit',
      name: 'add-login',
      acceptanceCriteria: criteria,
    }, SettingsSchema.parse({}), '/tmp/state')
    expect(exec.assignment).toContain('Acceptance criteria:')
    expect(exec.assignment).toContain('- Add /login route')
    expect(exec.assignment).toContain('- Cover invalid password with unit test')
  })
})
