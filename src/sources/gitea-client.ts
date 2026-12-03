/** Gitea REST API v1 client used by the `gitea` ForgeProvider strategy. */
import { normalizeForgeBaseUrl } from './forge-provider.ts'

export type FetchLike = typeof fetch

export interface GiteaUser {
  id: number
  login: string
  username?: string
  email?: string
  full_name?: string
}

export interface GiteaRepo {
  full_name: string
  html_url?: string
  permissions?: { push?: boolean; pull?: boolean; admin?: boolean }
}

export interface GiteaComment {
  id: number
  body?: string
  created_at: string
  updated_at?: string
  html_url?: string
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
  head?: { sha?: string; ref?: string }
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
): Promise<T> {
  const origin = normalizeForgeBaseUrl(baseUrl)
  if (!origin) throw new Error('Gitea baseUrl is not configured')
  const url = `${origin}/api/v1${path.startsWith('/') ? path : `/${path}`}`
  const headers = new Headers(init.headers)
  headers.set('Authorization', `token ${token}`)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const res = await fetchImpl(url, { ...init, headers })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`Gitea API ${res.status} ${path}: ${detail.slice(0, 300)}`)
  }
  return res.json() as Promise<T>
}

export const getGiteaUser = (baseUrl: string, token: string, fetchImpl: FetchLike = fetch): Promise<GiteaUser> =>
  giteaRequest<GiteaUser>(baseUrl, token, '/user', {}, fetchImpl)

export const getGiteaRepo = (
  baseUrl: string,
  token: string,
  repository: string,
  fetchImpl: FetchLike = fetch,
): Promise<GiteaRepo> => giteaRequest<GiteaRepo>(baseUrl, token, `/repos/${repository}`, {}, fetchImpl)

export const listGiteaNotifications = (
  baseUrl: string,
  token: string,
  since: string | undefined,
  fetchImpl: FetchLike = fetch,
): Promise<GiteaNotification[]> => {
  const qs = new URLSearchParams({ limit: '50' })
  if (since) qs.set('since', since)
  return giteaRequest<GiteaNotification[]>(baseUrl, token, `/notifications?${qs.toString()}`, {}, fetchImpl)
}

export const getGiteaIssue = (
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  fetchImpl: FetchLike = fetch,
): Promise<GiteaIssue> => giteaRequest<GiteaIssue>(baseUrl, token, `/repos/${repository}/issues/${number}`, {}, fetchImpl)

export const listGiteaIssueComments = (
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  fetchImpl: FetchLike = fetch,
): Promise<GiteaComment[]> =>
  giteaRequest<GiteaComment[]>(baseUrl, token, `/repos/${repository}/issues/${number}/comments`, {}, fetchImpl)

export const createGiteaIssueComment = (
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  body: string,
  fetchImpl: FetchLike = fetch,
): Promise<GiteaComment> =>
  giteaRequest<GiteaComment>(baseUrl, token, `/repos/${repository}/issues/${number}/comments`, {
    method: 'POST',
    body: JSON.stringify({ body }),
  }, fetchImpl)

export const getGiteaPull = (
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  fetchImpl: FetchLike = fetch,
): Promise<GiteaPull> => giteaRequest<GiteaPull>(baseUrl, token, `/repos/${repository}/pulls/${number}`, {}, fetchImpl)

export const listGiteaCommitStatuses = (
  baseUrl: string,
  token: string,
  repository: string,
  sha: string,
  fetchImpl: FetchLike = fetch,
): Promise<GiteaStatus[]> =>
  giteaRequest<GiteaStatus[]>(baseUrl, token, `/repos/${repository}/commits/${sha}/statuses`, {}, fetchImpl)
