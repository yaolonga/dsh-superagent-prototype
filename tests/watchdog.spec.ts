import { describe, expect, it } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { DEFAULT_THRESHOLDS, Watchdog, patrolFindings } from '../src/app/watchdog.ts'

const BASE = Date.parse('2026-12-02T00:00:00Z')
const iso = (offsetMs: number) => new Date(BASE + offsetMs).toISOString()

function makeTicket(id: string, overrides: Partial<Ticket> = {}): Ticket {
  return {
    id,
    title: `Ticket ${id}`,
    decisionId: 'd1',
    mandate: {
      strength: 'explicit',
      policyVersion: 'v1',
      basis: { via: 'addressed', addressed: 'mention' },
      actor: { source: 'github', id: 'alice' },
      scope: 'test',
    },
    channels: [],
    assignments: [{ id: 'a1', state: 'running', createdAt: iso(0), startedAt: iso(0) }],
    inputs: [],
    undelivered: [],
    createdAt: iso(0),
    updatedAt: iso(0),
    origin: { triggerId: 't1', triggerIds: ['t1'] },
    ...overrides,
  }
}

describe('Watchdog', () => {
  it('detects stalled workers, overdue reviews, overdue attention, and delivery failures', () => {
    const nowMs = BASE + 3 * 60 * 60_000
    const tickets: Ticket[] = [
      makeTicket('stalled', { assignments: [{ id: 'a1', state: 'running', createdAt: iso(0), startedAt: iso(0) }] }),
      makeTicket('fresh', { assignments: [{ id: 'a1', state: 'running', createdAt: iso(0), startedAt: new Date(nowMs - 5 * 60_000).toISOString() }] }),
      makeTicket('review-old', {
        assignments: [{ id: 'a1', state: 'running', createdAt: iso(0), report: { state: 'ready', summary: 'done', at: iso(0) } }],
        review: { state: 'pending', at: iso(0) },
      }),
      makeTicket('attention-old', { attention: { id: 'att1', question: 'Which port?' }, updatedAt: iso(0) }),
      makeTicket('delivery-old', { delivery: { error: 'Timeout', at: iso(0) } }),
      makeTicket('ended', { ended: { at: iso(0), by: 'executor', outcome: 'completed' } }),
    ]

    const findings = patrolFindings(tickets, nowMs, DEFAULT_THRESHOLDS)
    expect(findings.map(f => [f.ticketId, f.kind])).toEqual([
      ['stalled', 'stalled_worker'],
      ['review-old', 'review_overdue'],
      ['attention-old', 'attention_overdue'],
      ['delivery-old', 'delivery_failing'],
    ])
  })

  it('wakes the main Session only when the finding signature changes and skips while paused', () => {
    let nowMs = BASE + 60 * 60_000
    let isPaused = false
    let openTickets: Ticket[] = [makeTicket('t1')]
    const relays: { id: string; text: string }[] = []

    const watchdog = new Watchdog({
      store: { tickets: { open: () => openTickets } },
      paused: () => isPaused,
      relay: (id, text) => relays.push({ id, text }),
      intervalMs: 10 * 60_000,
      now: () => nowMs,
    })

    // Paused -> skips without waking.
    isPaused = true
    expect(watchdog.tick()).toEqual([])
    expect(relays).toHaveLength(0)

    // Unpaused -> relays once.
    isPaused = false
    expect(watchdog.tick()).toHaveLength(1)
    expect(relays).toHaveLength(1)
    expect(JSON.parse(relays[0]!.text)).toMatchObject({ kind: 'watchdog_patrol' })

    // Within interval -> skips.
    nowMs += 5 * 60_000
    expect(watchdog.tick()).toEqual([])

    // Past interval, same findings -> silent (zero token waste).
    nowMs += 10 * 60_000
    expect(watchdog.tick()).toHaveLength(1)
    expect(relays).toHaveLength(1)

    // Findings clear -> resets signature; new finding later -> relays again.
    openTickets = []
    nowMs += 10 * 60_000
    expect(watchdog.tick()).toEqual([])
    expect(relays).toHaveLength(1)

    openTickets = [makeTicket('t2')]
    nowMs += 10 * 60_000
    expect(watchdog.tick()).toHaveLength(1)
    expect(relays).toHaveLength(2)

    // Disabling via intervalMs = 0 skips automatic ticks.
    const disabled = new Watchdog({
      store: { tickets: { open: () => [makeTicket('t3')] } },
      paused: () => false,
      relay: (id, text) => relays.push({ id, text }),
      intervalMs: () => 0,
      now: () => nowMs,
    })
    expect(disabled.tick()).toEqual([])
    expect(relays).toHaveLength(2)
  })

  it('tracks delivery since, waiting-woken workers, woken blocked/failed grace, and attention created time', () => {
    const nowMs = BASE + 3 * 60 * 60_000
    const recentIso = new Date(nowMs - 2 * 60_000).toISOString()
    const oldIso = iso(0)

    const tickets: Ticket[] = [
      // Delivery failed repeatedly: `at` is recent, `since` is old -> must report delivery_failing.
      makeTicket('delivery-retried', {
        delivery: { error: 'ECONNREFUSED', at: recentIso, since: oldIso },
      }),
      // Waiting report, then new input delivered long ago -> woken worker stalled -> must report stalled_worker.
      makeTicket('waiting-woken', {
        assignments: [{
          id: 'a1',
          state: 'running',
          createdAt: oldIso,
          startedAt: oldIso,
          deliveredAt: iso(10 * 60_000),
          report: { state: 'waiting', summary: 'need info', at: oldIso },
        }],
      }),
      // Blocked report was old, human just delivered new input -> must NOT immediately false-alarm stalled_worker.
      makeTicket('blocked-woken-fresh', {
        assignments: [{
          id: 'a1',
          state: 'running',
          createdAt: oldIso,
          startedAt: oldIso,
          deliveredAt: recentIso,
          report: { state: 'blocked', summary: 'blocked earlier', at: oldIso },
        }],
        inputs: [{ id: 'in1', kind: 'trigger', triggerId: 't_human', at: recentIso, note: 'follow up' }],
      }),
      // Attention created long ago, updatedAt bumped recently -> must still report attention_overdue.
      makeTicket('attention-bumped', {
        attention: { id: 'att1', question: 'Which env?', at: oldIso },
        updatedAt: recentIso,
      }),
    ]

    const findings = patrolFindings(tickets, nowMs, DEFAULT_THRESHOLDS)
    expect(findings.map(f => [f.ticketId, f.kind])).toEqual([
      ['delivery-retried', 'delivery_failing'],
      ['waiting-woken', 'stalled_worker'],
      ['attention-bumped', 'attention_overdue'],
    ])
  })
})
