/** Read-only Gitea issue, PR, comment, and commit-status inspection for assessments and workers. */
import type { Commands } from '../../../infra/commands.ts'
import { getGiteaIssue, getGiteaPull, listGiteaCommitStatuses, listGiteaIssueComments } from './client.ts'
import type { CiSnapshot } from '../common.ts'
import type { ContextMessage } from '../../kind.ts'

export async function pullGiteaChecks(
  baseUrl: string,
  token: string,
  repository: string,
  head: string,
): Promise<CiSnapshot> {
  const raw = await listGiteaCommitStatuses(baseUrl, token, repository, head)
  const latest = new Map<string, string>()
  for (const s of raw) if (s.context && !latest.has(s.context)) latest.set(s.context, s.status)
  return {
    head,
    checks: [],
    statuses: [...latest].map(([context, state]) => ({ context, state })).sort((a, b) => a.context.localeCompare(b.context)),
  }
}

export async function readGitea(
  commands: Commands,
  kind: 'issues' | 'pulls',
  number: number,
  section: string | undefined,
): Promise<unknown> {
  const gitea = commands.deployment.gitea
  if (!gitea) throw new Error('Missing Gitea deployment configuration')
  const { baseUrl, token } = gitea
  const repo = commands.deployment.repository
  if (section === 'checks') {
    const pr = await getGiteaPull(baseUrl, token, repo, number)
    return pullGiteaChecks(baseUrl, token, repo, pr.head?.sha ?? '')
  }
  if (!section) {
    if (kind === 'pulls') {
      const pr = await getGiteaPull(baseUrl, token, repo, number)
      return {
        number: pr.number,
        title: pr.title,
        state: pr.state,
        ...(pr.merged ? { merged: true } : {}),
        ...(pr.head?.ref ? { head: pr.head.ref } : {}),
        ...(pr.base?.ref ? { base: pr.base.ref } : {}),
        id: String(pr.number),
        from: pr.user?.login ?? pr.user?.username ?? '',
        at: pr.created_at,
        text: pr.body ?? '',
      }
    }
    const issue = await getGiteaIssue(baseUrl, token, repo, number)
    return {
      number: issue.number,
      title: issue.title,
      state: issue.state,
      id: String(issue.number),
      from: issue.user?.login ?? issue.user?.username ?? '',
      at: issue.created_at,
      text: issue.body ?? '',
    }
  }
  if (section === 'comments') {
    const comments = await listGiteaIssueComments(baseUrl, token, repo, number)
    return {
      messages: comments.map(c => ({
        id: String(c.id),
        from: c.user?.login ?? c.user?.username ?? '',
        at: c.created_at,
        text: c.body ?? '',
        ...(c.html_url ? { url: c.html_url } : {}),
      })),
    }
  }
  return { messages: [] }
}

export async function giteaConversationPage(
  commands: Commands,
  number: number,
  page: number,
): Promise<{ messages: ContextMessage[]; next_resource: string | null }> {
  const gitea = commands.deployment.gitea
  if (!gitea) throw new Error('Missing Gitea deployment configuration')
  const { baseUrl, token } = gitea
  const repo = commands.deployment.repository
  const messages: ContextMessage[] = []
  if (page === 1) {
    const issue = await getGiteaIssue(baseUrl, token, repo, number)
    messages.push({
      id: issue.html_url ?? String(issue.number),
      from: issue.user?.login ?? issue.user?.username ?? '',
      at: issue.created_at,
      text: `${issue.title}\n\n${issue.body ?? ''}`,
      ...(issue.html_url ? { url: issue.html_url } : {}),
    })
    const comments = await listGiteaIssueComments(baseUrl, token, repo, number)
    messages.push(...comments.map(c => ({
      id: c.html_url ?? String(c.id),
      from: c.user?.login ?? c.user?.username ?? '',
      at: c.created_at,
      text: c.body ?? '',
      ...(c.html_url ? { url: c.html_url } : {}),
    })))
  }
  return { messages, next_resource: null }
}
