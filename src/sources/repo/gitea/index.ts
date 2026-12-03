/** Gitea polling round: paginated notifications, observed issue/PR/comment/CI streams, and open ticket PRs. */
import { threadKey } from '../../../core/index.ts'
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
  SOURCE,
  type ForgeOrigin,
} from '../github/trigger.ts'
import type { RepositoryConfig } from '../index.ts'
import type { SourceContext } from '../../host.ts'
import { cursorAt, POLL_HORIZON_MS } from '../../poll.ts'

const giteaSinceKey = family<string, [scope: string]>('gitea-since:')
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
      await ctx.receive(isPr ? pullTrigger(normalized, login, origin) : issueTrigger(normalized, login, origin))
      nameRepoThread(ctx, issue.number, issue.title)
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
      }, { number, isPr, url: htmlUrl }, 'conversation', login, origin)
      if (trigger.text) {
        await ctx.receive(trigger)
        for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), { url: htmlUrl })
      }
    }
  }

  // 2. Observed repository streams (`observeIssues` / `observePulls` / `observeComments` / `observeCi`)
  if (config.observeIssues || config.observePulls) {
    const listed = await listGiteaIssues(baseUrl, token, repository, effectiveSince)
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
      nameRepoThread(ctx, issue.number, issue.title)
    }
  }

  if (config.observeComments) {
    const repoComments = await listGiteaRepoComments(baseUrl, token, repository, effectiveSince)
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
    const repoInfo = await getGiteaRepo(baseUrl, token, repository)
    const branch = repoInfo.default_branch
    if (branch) {
      const head = await getGiteaBranchHead(baseUrl, token, repository, branch)
      const sha = head.commit?.id
      if (sha) {
        const snapshot = await pullGiteaChecks(baseUrl, token, repository, sha)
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
  const openPulls = new Set(ctx.tickets.open().flatMap(ticket => pullsOf(ticket, true)))
  for (const number of openPulls) {
    if (signal?.aborted) break
    const pr = await readPull(ctx, number, signal)
    const ended = await observePull(ctx, pr)
    if (!ended && pr.head.sha) {
      const snapshot = await pullGiteaChecks(baseUrl, token, repository, pr.head.sha)
      await reconcilePullCi(ctx, number, pr, snapshot, origin)
    }
  }

  ctx.state.set(giteaSinceKey(scopeKey), cursorAt(started))
  ctx.report(SOURCE, { state: 'ready', detail: `Gitea (${repository})` })
  return config.pollSeconds
}
