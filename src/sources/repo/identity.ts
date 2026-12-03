/** Canonical identity helpers for the one repository configured on this deployment. */
import type { Deployment } from '../../deployment.ts'
import { sameName } from '../../infra/text.ts'
import { normalizeForgeBaseUrl, type ForgeKind } from './provider.ts'
import type { ForgeOrigin } from './github/trigger.ts'
import type { Trigger } from '../../core/index.ts'

export type RepoOriginInput = {
  provider?: ForgeKind
  baseUrl?: string
  repository?: string
  gitea?: { baseUrl?: string }
}

/** Resolves deployment or repository settings into the canonical provider/host/repository tuple. */
export function repoOriginOf(input: RepoOriginInput | Pick<Deployment, 'provider' | 'repository' | 'gitea'>): ForgeOrigin {
  const provider = input.provider ?? (input.gitea ? 'gitea' : 'github')
  const baseUrl = provider === 'gitea' ? normalizeForgeBaseUrl(('baseUrl' in input ? input.baseUrl : undefined) ?? input.gitea?.baseUrl ?? '') : undefined
  return { provider, ...(baseUrl ? { baseUrl } : {}), ...(input.repository ? { repository: input.repository.trim() } : {}) }
}

/** Compares canonical origins. Repository and host paths are case-insensitive as Git forges resolve them. */
export function sameRepoOrigin(left: ForgeOrigin | undefined, right: ForgeOrigin | undefined): boolean {
  if (!left || !right || left.provider !== right.provider || !sameName(left.repository ?? '', right.repository ?? '')) return false
  if (left.provider === 'github') return true
  try {
    return normalizeForgeBaseUrl(left.baseUrl ?? '') === normalizeForgeBaseUrl(right.baseUrl ?? '')
  } catch { return false }
}

/** Reads identity on current and legacy repository Triggers, including older Gitea channel addresses. */
export function triggerOriginOf(trigger: Pick<Trigger, 'meta' | 'channel' | 'url' | 'source'>): ForgeOrigin | undefined {
  const meta = trigger.meta.origin
  if (meta && typeof meta === 'object') {
    const raw = meta as Record<string, unknown>
    if (raw.provider === 'github' || raw.provider === 'gitea') {
      const addr = trigger.channel?.address ?? {}
      return repoOriginOf({ provider: raw.provider, baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : addr.baseUrl,
        repository: typeof raw.repository === 'string' ? raw.repository : addr.repository })
    }
  }
  const address = trigger.channel?.address
  if (address?.provider === 'gitea' || address?.provider === 'github') {
    return repoOriginOf({ provider: address.provider, baseUrl: address.baseUrl, repository: address.repository })
  }
  if (trigger.source === 'github' && typeof trigger.url === 'string') {
    try {
      const url = new URL(trigger.url)
      if (url.hostname === 'github.com' || url.hostname === 'api.github.com') {
        const match = /^\/([^/]+\/[^/]+)\/(?:issues|pulls?)\/\d+/.exec(url.pathname)
        if (match) return repoOriginOf({ provider: 'github', repository: match[1] })
      }
    } catch { /* Non-URL source links do not identify a repository. */ }
  }
  return undefined
}
