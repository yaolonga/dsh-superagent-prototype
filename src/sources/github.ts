/** Compatibility entry re-exporting the unified repository source and GitHub polling helpers. */
export {
  repositoryKind as githubKind,
  RepositoryConfigSchema as GithubConfigSchema,
  type RepositoryConfig as GithubConfig,
  name,
  inject,
  apply,
  pollFailure,
} from './repo/index.ts'
export { pollGithubRound, pollRound, pollTicketPulls, pollThreads, type Retry } from './repo/github/index.ts'
export { commentTrigger, type GithubComment } from './repo/github/trigger.ts'
