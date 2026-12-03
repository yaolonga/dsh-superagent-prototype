/** Repository deployment checks for restoring and launching a persisted worker assignment. */
import type { Trigger } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { repoOriginOf, sameRepoOrigin, triggerOriginOf } from '../sources/repo/identity.ts'

type RepositoryDeployment = Pick<Deployment, 'provider' | 'repository'> & { gitea?: Pick<NonNullable<Deployment['gitea']>, 'baseUrl'> }

/**
 * A repository ticket may execute only in the deployment that received its origin Trigger.
 * Legacy triggers without a recoverable repository identity fail closed; non-repository tickets
 * such as Feishu requests remain independent of the configured forge.
 */
export function ticketMatchesDeployment(trigger: Trigger | undefined, deployment?: RepositoryDeployment): boolean {
  if (!deployment || !trigger || trigger.source !== 'github') return true
  const origin = triggerOriginOf(trigger)
  return !!origin && sameRepoOrigin(origin, repoOriginOf({ provider: deployment.provider,
    repository: deployment.repository, baseUrl: deployment.gitea?.baseUrl }))
}
