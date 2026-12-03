/** Gitea polling round: notifications, new issues/PRs/comments, open ticket PRs, and commit status CI checks. */
import { threadKey } from '../core/index.ts'
import { KV } from '../kv.ts'
import { sameName } from '../infra/text.ts'
import { ciCounts, ciFact, ciFailures, ciSummary, type CiSnapshot } from '../sources/github-read.ts'
import { observePull, pullsOf, readPull, type Pull } from '../sources/github-pull.ts'
import {
  ciTrigger,
  commentTrigger,
  issueTrigger,
  pullTrigger,
  SOURCE,
} from '../sources/github-trigger.ts'
import type { GithubConfig } from '../sources/github.ts'
import type { SourceContext } from '../sources/host.ts'
import { cursorAt, POLL_HORIZON_MS } from '../sources/poll.ts'
import {
  getGiteaIssue,
  listGiteaCommitStatuses,
  listGiteaIssueComments,
  listGiteaNotifications,
} from './gitea-client.ts'

function nameThread(ctx: SourceContext, number: number, title: string): void {
  ctx.threads.patch(`github:${number}`, { title })
  ctx.threads.describe(`github:${number}`, { label: `#${number} ${title}`, facts: { number: { value: `#${number}` } } })
}

export async function pullGiteaChecks(
  baseUrl: string,
  token: string,
  repository: string,
  head: string,
): Promise<CiSnapshot> {
  const raw = await listGiteaCommitStatuses(baseUrl, token, repository, head)
  const latest = new Map<string, string>()
  for (const item of raw) {
    if (item.context && !latest.has(item.context)) latest.set(item.context, item.status)
  }
  return {
    head,
    checks: [],
    statuses: [...latest].map(([context, state]) => ({ context, state })).sort((a, b) => a.context.localeCompare(b.context)),
  }
}

async function pollGiteaPullCi(
  ctx: SourceContext,
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  pr: Pull,
): Promise<void> {
  const snapshot = await pullGiteaChecks(baseUrl, token, repository, pr.head.sha)
  const fingerprint = JSON.stringify(snapshot)
  const previous = ctx.state.get(KV.github.ci(number))
  if (previous?.fingerprint === fingerprint) {
    ctx.threads.describe(`github:${number}`, { facts: { ci: ciFact(ciCounts(snapshot)) } })
    return
  }
  const revision = previous ? previous.revision + 1 : 0
  if (previous) {
    await ctx.receive(ciTrigger(pr, revision, ciSummary(snapshot, `PR #${number}`, `github/pulls/${number}/checks`)))
  }
  ctx.state.set(KV.github.ci(number), { fingerprint, revision })
  ctx.threads.describe(`github:${number}`, { facts: { ci: ciFact(ciCounts(snapshot)) } })
}

/** Executes one Gitea polling round and returns the next poll interval in seconds. */
export async function pollGiteaRound(ctx: SourceContext, signal?: AbortSignal): Promise<number> {
  const config = ctx.config<GithubConfig>(SOURCE)
  const gitea = ctx.deployment.gitea
  if (!config || !gitea) return 60

  const { baseUrl, token, login } = gitea
  const { repository } = ctx.deployment
  const started = new Date().toISOString()
  const horizon = new Date(Date.now() - POLL_HORIZON_MS).toISOString()
  const since = ctx.state.get(KV.github.since) ?? horizon
  const effectiveSince = Date.parse(since) > Date.parse(horizon) ? since : horizon

  const notifications = await listGiteaNotifications(baseUrl, token, effectiveSince)
  const touchedNumbers = new Set<number>()
  for (const notif of notifications) {
    if (signal?.aborted) break
    if (!sameName(notif.repository?.full_name ?? '', repository)) continue
    const num = Number(/\/(?:issues|pulls)\/(\d+)$/.exec(notif.subject?.url ?? '')?.[1])
    if (num) touchedNumbers.add(num)
  }

  for (const number of touchedNumbers) {
    if (signal?.aborted) break
    const issue = await getGiteaIssue(baseUrl, token, repository, number)
    const isPr = !!issue.pull_request
    const author = issue.user?.login ?? issue.user?.username ?? ''
    if (author && !sameName(author, login) && Date.parse(issue.created_at) >= Date.parse(effectiveSince)) {
      const normalized = {
        number: issue.number,
        title: issue.title,
        body: issue.body ?? '',
        html_url: issue.html_url ?? `${baseUrl}/${repository}/${isPr ? 'pulls' : 'issues'}/${issue.number}`,
        created_at: issue.created_at,
        user: { login: author, type: 'User' },
        ...(isPr ? { pull_request: {} } : {}),
      }
      await ctx.receive(isPr ? pullTrigger(normalized, login) : issueTrigger(normalized, login))
      nameThread(ctx, issue.number, issue.title)
    }

    const comments = await listGiteaIssueComments(baseUrl, token, repository, number)
    for (const c of comments) {
      const cUser = c.user?.login ?? c.user?.username ?? ''
      if (!cUser || sameName(cUser, login)) continue
      const cTime = c.updated_at ?? c.created_at
      if (Date.parse(cTime) < Date.parse(effectiveSince)) continue
      const htmlUrl = c.html_url ?? `${baseUrl}/${repository}/${isPr ? 'pulls' : 'issues'}/${number}#issuecomment-${c.id}`
      const trigger = commentTrigger({
        id: c.id,
        body: c.body ?? '',
        created_at: c.created_at,
        updated_at: c.updated_at,
        html_url: htmlUrl,
        user: { login: cUser, type: 'User' },
      }, { number, isPr, url: htmlUrl }, 'conversation', login)
      if (trigger.text) {
        await ctx.receive(trigger)
        for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), { url: htmlUrl })
      }
    }
  }

  // Observe open ticket PRs and commit status CI.
  const openPulls = new Set(ctx.tickets.open().flatMap(ticket => pullsOf(ticket, true)))
  for (const number of openPulls) {
    if (signal?.aborted) break
    const pr = await readPull(ctx, number, signal)
    const ended = await observePull(ctx, pr)
    if (!ended && pr.head.sha) {
      await pollGiteaPullCi(ctx, baseUrl, token, repository, number, pr)
    }
  }

  ctx.state.set(KV.github.since, cursorAt(started))
  ctx.report(SOURCE, { state: 'ready', detail: `Gitea (${repository})` })
  return config.pollSeconds
}
