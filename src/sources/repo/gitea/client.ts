/** Gitea REST API v1 client used by the `gitea` ForgeProvider strategy. */
import { normalizeForgeBaseUrl } from '../provider.ts'

export type FetchLike = typeof fetch
/** Maximum duration of one Gitea request. Callers may still cancel sooner with `signal`. */
export const GITEA_TIMEOUT_MS = 30_000

export interface GiteaUser {
  id: number
  login: string
  username?: string
  email?: string
  full_name?: string
}

export interface GiteaRepo {
  full_name: string
  default_branch?: string
  html_url?: string
  permissions?: { push?: boolean; pull?: boolean; admin?: boolean }
}

export interface GiteaComment {
  id: number
  body?: string
  created_at: string
  updated_at?: string
  html_url?: string
  issue_url?: string
  pull_request_url?: string
  user?: GiteaUser
}

export interface GiteaIssue {
  id: number
  number: number
  title: string
  body?: string
  state: 'open' | 'closed' | string
  html_url?: string
  created_at: string
  updated_at: string
  user?: GiteaUser
  pull_request?: { merged?: boolean; merged_at?: string | null } | null
}

export interface GiteaPull {
  id: number
  number: number
  title: string
  body?: string
  state: 'open' | 'closed' | string
  merged?: boolean
  merged_at?: string | null
  html_url?: string
  created_at: string
  updated_at: string
  user?: GiteaUser
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null }
  base?: { sha?: string; ref?: string }
}

export interface GiteaStatus {
  id: number
  context: string
  status: 'pending' | 'success' | 'error' | 'failure' | 'warning' | string
  description?: string
  target_url?: string
  created_at?: string
}

export interface GiteaNotification {
  id: number
  unread: boolean
  updated_at: string
  subject?: {
    title?: string
    url?: string
    latest_comment_url?: string
    type?: string
  }
  repository?: { full_name?: string }
}

async function giteaRequest<T>(
  baseUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<T> {
  const origin = normalizeForgeBaseUrl(baseUrl)
  if (!origin) throw new Error('Gitea baseUrl is not configured')
  const url = `${origin}/api/v1${path.startsWith('/') ? path : `/${path}`}`
  const headers = new Headers(init.headers)
  headers.set('Authorization', `token ${token}`)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(GITEA_TIMEOUT_MS)]) : AbortSignal.timeout(GITEA_TIMEOUT_MS)
  const res = await fetchImpl(url, { ...init, headers, signal: requestSignal })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`Gitea API ${res.status} ${path}: ${detail.slice(0, 300)}`)
  }
  return res.json() as Promise<T>
}

export const getGiteaUser = (baseUrl: string, token: string, fetchImpl: FetchLike = fetch, signal?: AbortSignal): Promise<GiteaUser> =>
  giteaRequest<GiteaUser>(baseUrl, token, '/user', {}, fetchImpl, signal)

export const getGiteaRepo = (
  baseUrl: string,
  token: string,
  repository: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaRepo> => giteaRequest<GiteaRepo>(baseUrl, token, `/repos/${repository}`, {}, fetchImpl, signal)

export async function listGiteaNotifications(
  baseUrl: string,
  token: string,
  since: string | undefined,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaNotification[]> {
  const all: GiteaNotification[] = []
  const limit = 50
  for (let page = 1; ; page++) {
    const qs = new URLSearchParams({ all: 'true', limit: String(limit), page: String(page) })
    if (since) qs.set('since', since)
    signal?.throwIfAborted()
    const batch = await giteaRequest<GiteaNotification[]>(baseUrl, token, `/notifications?${qs.toString()}`, {}, fetchImpl, signal)
    all.push(...batch)
    if (batch.length < limit) break
  }
  return all
}

export async function listGiteaIssues(
  baseUrl: string,
  token: string,
  repository: string,
  since: string | undefined,
  type?: 'issues' | 'pulls',
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaIssue[]> {
  const all: GiteaIssue[] = []
  const limit = 50
  for (let page = 1; ; page++) {
    const qs = new URLSearchParams({ state: 'all', limit: String(limit), page: String(page) })
    if (since) qs.set('since', since)
    if (type) qs.set('type', type)
    signal?.throwIfAborted()
    const batch = await giteaRequest<GiteaIssue[]>(baseUrl, token, `/repos/${repository}/issues?${qs.toString()}`, {}, fetchImpl, signal)
    all.push(...batch)
    if (batch.length < limit) break
  }
  return all
}

export async function listGiteaRepoComments(
  baseUrl: string,
  token: string,
  repository: string,
  since: string | undefined,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaComment[]> {
  const all: GiteaComment[] = []
  const limit = 50
  for (let page = 1; ; page++) {
    const qs = new URLSearchParams({ limit: String(limit), page: String(page) })
    if (since) qs.set('since', since)
    signal?.throwIfAborted()
    const batch = await giteaRequest<GiteaComment[]>(baseUrl, token, `/repos/${repository}/issues/comments?${qs.toString()}`, {}, fetchImpl, signal)
    all.push(...batch)
    if (batch.length < limit) break
  }
  return all
}

export const getGiteaBranchHead = (
  baseUrl: string,
  token: string,
  repository: string,
  branch: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<{ commit?: { id?: string } }> =>
  giteaRequest<{ commit?: { id?: string } }>(baseUrl, token, `/repos/${repository}/branches/${encodeURIComponent(branch)}`, {}, fetchImpl, signal)

export interface GiteaContentEntry {
  name: string
  type: 'file' | 'dir' | string
  content?: string
  encoding?: string
}

export const getGiteaContents = (
  baseUrl: string,
  token: string,
  repository: string,
  filePath: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaContentEntry | GiteaContentEntry[]> =>
  giteaRequest<GiteaContentEntry | GiteaContentEntry[]>(
    baseUrl,
    token,
    `/repos/${repository}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}`,
    {},
    fetchImpl, signal,
  )

export const getGiteaIssue = (
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaIssue> => giteaRequest<GiteaIssue>(baseUrl, token, `/repos/${repository}/issues/${number}`, {}, fetchImpl, signal)

export const listGiteaIssueComments = (
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaComment[]> =>
  giteaRequest<GiteaComment[]>(baseUrl, token, `/repos/${repository}/issues/${number}/comments`, {}, fetchImpl, signal)

export const createGiteaIssueComment = (
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  body: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaComment> =>
  giteaRequest<GiteaComment>(baseUrl, token, `/repos/${repository}/issues/${number}/comments`, {
    method: 'POST',
    body: JSON.stringify({ body }),
  }, fetchImpl, signal)

export const getGiteaPull = (
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaPull> => giteaRequest<GiteaPull>(baseUrl, token, `/repos/${repository}/pulls/${number}`, {}, fetchImpl, signal)

export const listGiteaCommitStatuses = (
  baseUrl: string,
  token: string,
  repository: string,
  sha: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaStatus[]> =>
  giteaRequest<GiteaStatus[]>(baseUrl, token, `/repos/${repository}/commits/${sha}/statuses`, {}, fetchImpl, signal)
