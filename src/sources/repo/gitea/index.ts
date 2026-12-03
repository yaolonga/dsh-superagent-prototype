/** Gitea polling round: paginated notifications, observed issue/PR/comment/CI streams, and open ticket PRs. */
import { threadKey, type Thread } from '../../../core/index.ts'
import { family } from '../../../kv.ts'
import { sameName } from '../../../infra/text.ts'
import {
  getGiteaBranchHead,
  getGiteaIssue,
  getGiteaRepo,
  listGiteaIssueComments,
  listGiteaIssues,
  listGiteaNotifications,
  listGiteaRepoComments,
} from './client.ts'
import { pullGiteaChecks } from './read.ts'
import { observePull, pullsOf, readPull } from '../github/pull.ts'
import { ciCounts, ciFact, ciFailures, ciSummary, nameRepoThread, reconcilePullCi } from '../common.ts'
import {
  branchCiTrigger,
  commentTrigger,
  issueTrigger,
  pullTrigger,
  repoThreadId,
  repoThreadNumber,
  SOURCE,
  type ForgeOrigin,
} from '../github/trigger.ts'
import type { RepositoryConfig } from '../index.ts'
import type { SourceContext } from '../../host.ts'
import { cursorAt, pollThreads as pollEach, polled, POLL_HORIZON_MS } from '../../poll.ts'
import { repoOriginOf, sameRepoOrigin, triggerOriginOf } from '../identity.ts'

const giteaSinceKey = family<string, [scope: string]>('gitea-since:')
const giteaThreadCursorKey = family<string, [scope: string]>('gitea-thread-cursor:')
const giteaBranchCiKey = family<{ branch?: string; failures?: string[]; revision: number }, [scope: string]>('gitea-branch-ci:')

/** Executes one Gitea polling round and returns the next poll interval in seconds. */
export async function pollGiteaRound(ctx: SourceContext, signal?: AbortSignal): Promise<number> {
  const config = ctx.config<RepositoryConfig>(SOURCE)
  const gitea = ctx.deployment.gitea
  if (!config || !gitea) return 60

  const { baseUrl, token, login } = gitea
  const { repository } = ctx.deployment
  const origin: ForgeOrigin = { provider: 'gitea', baseUrl, repository }
  const scopeKey = `${baseUrl}|${repository}`
  const started = new Date().toISOString()
  const horizon = new Date(Date.now() - POLL_HORIZON_MS).toISOString()
  const storedSince = ctx.state.get(giteaSinceKey(scopeKey))
  const effectiveSince = storedSince && Date.parse(storedSince) > Date.parse(horizon) ? storedSince : horizon

  // 1. Notifications across all pages
  const notifications = await listGiteaNotifications(baseUrl, token, effectiveSince, fetch, signal)
  const touchedNumbers = new Set<number>()
  for (const notif of notifications) {
    if (signal?.aborted) break
    if (!sameName(notif.repository?.full_name ?? '', repository)) continue
    const num = Number(/\/(?:issues|pulls)\/(\d+)$/.exec(notif.subject?.url ?? '')?.[1])
    if (num) touchedNumbers.add(num)
  }

  for (const number of touchedNumbers) {
    if (signal?.aborted) break
    const issue = await getGiteaIssue(baseUrl, token, repository, number, fetch, signal)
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
      await ctx.receive(isPr ? pullTrigger(normalized, login, origin) : issueTrigger(normalized, login, origin))
      nameRepoThread(ctx, issue.number, issue.title, origin)
    }

    const comments = await listGiteaIssueComments(baseUrl, token, repository, number, fetch, signal)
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
      }, { number, isPr, url: htmlUrl }, 'conversation', login, origin)
      if (trigger.text) {
        await ctx.receive(trigger)
        for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), { url: htmlUrl })
      }
    }
  }

  // 2. Observed repository streams (`observeIssues` / `observePulls` / `observeComments` / `observeCi`)
  if (config.observeIssues || config.observePulls) {
    const listed = await listGiteaIssues(baseUrl, token, repository, effectiveSince, undefined, fetch, signal)
    for (const issue of listed) {
      if (signal?.aborted) break
      const isPr = !!issue.pull_request
      if (isPr && !config.observePulls) continue
      if (!isPr && !config.observeIssues) continue
      const author = issue.user?.login ?? issue.user?.username ?? ''
      if (!author || sameName(author, login)) continue
      if (Date.parse(issue.created_at) < Date.parse(effectiveSince)) continue
      const normalized = {
        number: issue.number,
        title: issue.title,
        body: issue.body ?? '',
        html_url: issue.html_url ?? `${baseUrl}/${repository}/${isPr ? 'pulls' : 'issues'}/${issue.number}`,
        created_at: issue.created_at,
        user: { login: author, type: 'User' },
        ...(isPr ? { pull_request: {} } : {}),
      }
      await ctx.receive(isPr ? pullTrigger(normalized, login, origin) : issueTrigger(normalized, login, origin))
      nameRepoThread(ctx, issue.number, issue.title, origin)
    }
  }

  if (config.observeComments) {
    const repoComments = await listGiteaRepoComments(baseUrl, token, repository, effectiveSince, fetch, signal)
    for (const c of repoComments) {
      if (signal?.aborted) break
      const cUser = c.user?.login ?? c.user?.username ?? ''
      if (!cUser || sameName(cUser, login)) continue
      const cTime = c.updated_at ?? c.created_at
      if (Date.parse(cTime) < Date.parse(effectiveSince)) continue
      const number = Number(/\/(?:issues|pulls)\/(\d+)$/.exec(c.issue_url ?? c.pull_request_url ?? '')?.[1]
        ?? /\/(?:issues|pulls)\/(\d+)/.exec(c.html_url ?? '')?.[1])
      if (!number) continue
      const isPr = /\/pulls?\//.test(c.html_url ?? c.pull_request_url ?? '')
      const htmlUrl = c.html_url ?? `${baseUrl}/${repository}/${isPr ? 'pulls' : 'issues'}/${number}#issuecomment-${c.id}`
      const trigger = commentTrigger({
        id: c.id,
        body: c.body ?? '',
        created_at: c.created_at,
        updated_at: c.updated_at,
        html_url: htmlUrl,
        user: { login: cUser, type: 'User' },
      }, { number, isPr, url: htmlUrl }, 'conversation', login, origin)
      if (trigger.text) {
        await ctx.receive(trigger)
        for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), { url: htmlUrl })
      }
    }
  }

  if (config.observeCi) {
    const repoInfo = await getGiteaRepo(baseUrl, token, repository, fetch, signal)
    const branch = repoInfo.default_branch
    if (branch) {
      const head = await getGiteaBranchHead(baseUrl, token, repository, branch, fetch, signal)
      const sha = head.commit?.id
      if (sha) {
        const snapshot = await pullGiteaChecks(baseUrl, token, repository, sha, signal)
        const previous = ctx.state.get(giteaBranchCiKey(scopeKey))
        const known = previous?.branch === branch ? previous.failures : undefined
        const failures = ciFailures(snapshot)
        const counts = ciCounts(snapshot)
        const now = failures.length || !counts.running ? failures : known ?? []
        let revision = previous?.revision ?? 0
        if (known && JSON.stringify(now) !== JSON.stringify(known)) {
          revision += 1
          const summary = ciSummary(snapshot, branch, `github/commits/${sha}/checks`)
          const url = `${baseUrl}/${repository}/commit/${sha}`
          await ctx.receive(branchCiTrigger(branch, sha, revision, summary, url, origin))
          ctx.threads.describe(`${SOURCE}:${repoThreadId(`ci:${branch}`, origin)}`, {
            label: `CI on ${branch}`,
            facts: { ci: ciFact(counts) },
          })
        }
        ctx.state.set(giteaBranchCiKey(scopeKey), { branch, failures: now, revision })
      }
    }
  }

  // 3. Observe open ticket PRs and commit status CI.
  const openPulls = new Set(ctx.tickets.open().flatMap(ticket => pullsOf(ticket, true, origin)))
  for (const number of openPulls) {
    if (signal?.aborted) break
    const pr = await readPull(ctx, number, signal)
    const ended = await observePull(ctx, pr)
    if (!ended && pr.head.sha) {
      const snapshot = await pullGiteaChecks(baseUrl, token, repository, pr.head.sha, signal)
      await reconcilePullCi(ctx, number, pr, snapshot, origin)
    }
  }

  // A Gitea Source must poll locally followed Issues and PRs even when notifications and repository-wide observation are off.
  await pollGiteaThreads(ctx, origin, scopeKey, signal)

  ctx.state.set(giteaSinceKey(scopeKey), cursorAt(started))
  ctx.report(SOURCE, { state: 'ready', detail: `Gitea (${repository})` })
  return config.pollSeconds
}

/** Polls locally followed Issue/PR discussions even when no notification or repository-wide comment stream is enabled. */
async function pollGiteaThreads(ctx: SourceContext, origin: ForgeOrigin, scopeKey: string, signal?: AbortSignal): Promise<void> {
  const isCurrent = (thread: Thread): number | undefined => {
    const id = thread.ref.id
    const current = repoThreadNumber(id, origin)
    if (current) return current
    // Pre-namespacing Gitea threads used a bare number. Reuse one only when its saved URL proves the exact current origin.
    if (!/^\d+$/.test(id) || !origin.baseUrl || !origin.repository) return undefined
    const latest = ctx.triggers.latest(thread.key)
    const legacyUrl = typeof thread.meta.url === 'string' ? thread.meta.url : latest?.url ?? latest?.channel?.address.url
    if (!legacyUrl) return undefined
    const legacyOrigin = latest ? triggerOriginOf(latest) : undefined
    if (legacyOrigin && !sameRepoOrigin(legacyOrigin, origin)) return undefined
    try {
      const url = new URL(legacyUrl)
      const base = new URL(origin.baseUrl)
      if (url.origin !== base.origin) return undefined
      const prefix = `${base.pathname.replace(/\/$/, '')}/${origin.repository}/`
      if (!url.pathname.startsWith(prefix)) return undefined
      const match = /^(?:issues|pulls)\/(\d+)(?:\/|$)/.exec(url.pathname.slice(prefix.length))
      return match?.[1] === id ? Number(id) : undefined
    } catch { return undefined }
  }
  await pollEach(ctx, SOURCE, () => !!signal?.aborted || !ctx.config(SOURCE), async thread => {
    const number = isCurrent(thread)
    if (!number) return
    const started = new Date().toISOString()
    const cursorKey = giteaThreadCursorKey(`${scopeKey}:${number}`)
    const since = ctx.state.get(cursorKey) ?? thread.createdAt
    const issue = await getGiteaIssue(origin.baseUrl!, ctx.deployment.gitea!.token, origin.repository!, number, fetch, signal)
    const isPr = !!issue.pull_request
    const comments = await listGiteaIssueComments(origin.baseUrl!, ctx.deployment.gitea!.token, origin.repository!, number, fetch, signal)
    for (const comment of comments) {
      signal?.throwIfAborted()
      const login = comment.user?.login ?? comment.user?.username ?? ''
      if (!login || sameName(login, ctx.deployment.github.login)) continue
      const at = comment.updated_at ?? comment.created_at
      if (Date.parse(at) < Date.parse(since)) continue
      const url = comment.html_url ?? `${origin.baseUrl}/${origin.repository}/${isPr ? 'pulls' : 'issues'}/${number}#issuecomment-${comment.id}`
      const trigger = commentTrigger({ id: comment.id, body: comment.body ?? '', created_at: comment.created_at,
        updated_at: comment.updated_at, html_url: url, user: { login, type: 'User' } },
      { number, isPr, url }, 'conversation', ctx.deployment.github.login, origin)
      if (trigger.text) {
        await ctx.receive(trigger)
        ctx.threads.describe(threadKey(trigger.threads[0]!), { url })
      }
    }
    ctx.threads.patch(thread.key, { number, isPr, ...(issue.html_url ? { url: issue.html_url } : {}) })
    ctx.state.set(cursorKey, cursorAt(started))
  }, thread => !isCurrent(thread) || !polled(ctx, thread))
}
