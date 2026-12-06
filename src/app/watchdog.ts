/**
 * Periodic Watchdog patrol for open tickets: detects stalled workers, overdue pending reviews,
 * overdue attention requests, and persistent delivery failures, waking the main Session only when
 * the finding set signature changes.
 */
import { key, latestAssignment, pendingAttentions, ticketStage, type Ticket } from '../core/index.ts'
import type { Store } from './store.ts'

export type FindingKind = 'stalled_worker' | 'review_overdue' | 'attention_overdue' | 'delivery_failing'

export interface WatchdogFinding {
  key: string
  ticketId: string
  attentionId?: string
  kind: FindingKind
  detail: string
}

export interface WatchdogThresholds {
  stalledMs: number
  reviewOverdueMs: number
  attentionOverdueMs: number
  deliveryFailingMs: number
}

export const DEFAULT_THRESHOLDS: WatchdogThresholds = {
  stalledMs: 30 * 60_000,
  reviewOverdueMs: 15 * 60_000,
  attentionOverdueMs: 2 * 60 * 60_000,
  deliveryFailingMs: 10 * 60_000,
}

function ageMs(iso: string | undefined, nowMs: number): number {
  if (!iso) return 0
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? Math.max(0, nowMs - parsed) : 0
}

function latestTime(...values: (string | undefined)[]): string | undefined {
  let best: string | undefined
  let bestMs = -Infinity
  for (const value of values) {
    if (!value) continue
    const ms = Date.parse(value)
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms
      best = value
    }
  }
  return best
}

/** Pure inspection of open tickets against Watchdog thresholds. */
export function patrolFindings(
  tickets: readonly Ticket[],
  nowMs: number,
  thresholds: WatchdogThresholds = DEFAULT_THRESHOLDS,
): WatchdogFinding[] {
  const findings: WatchdogFinding[] = []
  for (const ticket of tickets) {
    if (ticket.ended) continue
    const stage = ticketStage(ticket)

    if (ticket.delivery) {
      const deliveryAge = ageMs(ticket.delivery.since ?? ticket.delivery.at, nowMs)
      if (deliveryAge >= thresholds.deliveryFailingMs) {
        findings.push({
          key: `delivery_failing:${ticket.id}`,
          ticketId: ticket.id,
          kind: 'delivery_failing',
          detail: `Input delivery failing for ${Math.round(deliveryAge / 60_000)}m: ${ticket.delivery.error}`,
        })
        continue
      }
    }

    let attentionOverdue = false
    for (const attention of pendingAttentions(ticket)) {
      const attentionAge = ageMs(attention.at ?? ticket.updatedAt, nowMs)
      if (attentionAge >= thresholds.attentionOverdueMs) {
        findings.push({
          key: `attention_overdue:${ticket.id}:${attention.id}`,
          ticketId: ticket.id,
          attentionId: attention.id,
          kind: 'attention_overdue',
          detail: `Attention question unanswered for ${Math.round(attentionAge / 60_000)}m`,
        })
        attentionOverdue = true
      }
    }
    if (attentionOverdue) continue

    if (ticket.review?.state === 'pending' && ageMs(ticket.review.at, nowMs) >= thresholds.reviewOverdueMs) {
      findings.push({
        key: `review_overdue:${ticket.id}:${ticket.review.at}`,
        ticketId: ticket.id,
        kind: 'review_overdue',
        detail: `Pending review gate for ${Math.round(ageMs(ticket.review.at, nowMs) / 60_000)}m`,
      })
      continue
    }

    const assignment = latestAssignment(ticket)
    const waitingWoken = stage.stage === 'idle'
      && assignment?.state === 'running'
      && !!assignment.deliveredAt
      && (!assignment.report || Date.parse(assignment.deliveredAt) > Date.parse(assignment.report.at))
    const activeWorking = stage.stage === 'working' && stage.action !== 'queued'
    if ((activeWorking || waitingWoken) && ticket.review?.state !== 'pending') {
      const since = latestTime(assignment?.report?.at, assignment?.deliveredAt) ?? assignment?.startedAt ?? ticket.updatedAt
      const elapsed = ageMs(since, nowMs)
      if (elapsed >= thresholds.stalledMs) {
        findings.push({
          key: `stalled_worker:${ticket.id}:${assignment?.id ?? 'none'}`,
          ticketId: ticket.id,
          kind: 'stalled_worker',
          detail: `Worker active with no report for ${Math.round(elapsed / 60_000)}m`,
        })
      }
    }
  }
  return findings
}

export interface WatchdogHost {
  readonly store: { readonly tickets: Pick<Store['tickets'], 'open'> }
  paused(): boolean
  relay(id: string, text: string): void
  readonly intervalMs?: number | (() => number)
  readonly thresholds?: WatchdogThresholds
  readonly now?: () => number
}

/** Signature-deduplicated periodic Watchdog runner. */
export class Watchdog {
  private lastRunAt = 0
  private lastSig = ''
  private readonly intervalMs: () => number
  private readonly now: () => number

  constructor(private readonly host: WatchdogHost) {
    const raw = host.intervalMs ?? 10 * 60_000
    this.intervalMs = typeof raw === 'function' ? raw : () => raw
    this.now = host.now ?? (() => Date.now())
  }

  /** Runs a patrol if `intervalMs` has elapsed (or `force` is true), relaying only when findings change. */
  tick(force = false): WatchdogFinding[] {
    if (this.host.paused()) return []
    const interval = this.intervalMs()
    if (interval <= 0 && !force) return []
    const nowMs = this.now()
    if (!force && this.lastRunAt && nowMs - this.lastRunAt < interval) return []
    this.lastRunAt = nowMs

    const findings = patrolFindings(this.host.store.tickets.open(), nowMs, this.host.thresholds)
    const sig = findings.map(f => f.key).sort().join('|')
    if (!findings.length) {
      this.lastSig = ''
      return []
    }
    if (sig === this.lastSig) return findings
    this.lastSig = sig

    const payload = {
      kind: 'watchdog_patrol',
      findings: findings.map(({ ticketId, attentionId, kind, detail }) => ({ ticket_id: ticketId,
        ...attentionId ? { attention_id: attentionId } : {}, kind, detail, read: `ticket/${ticketId}` })),
      note: 'Watchdog detected stalled or overdue tickets; inspect with orchestrator_read or nudge via orchestrator_ticket_review / orchestrator_ticket_retry.',
    }
    this.host.relay(key('watchdog', sig, String(nowMs)), JSON.stringify(payload))
    return findings
  }
}
