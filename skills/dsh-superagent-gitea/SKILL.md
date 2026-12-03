---
name: dsh-superagent-gitea
description: Work with a Gitea repository: push branches using configured git credentials, inspect issues/PRs/CI via orchestrator_read, and interact with Gitea APIs when needed.
---

This installation uses **Gitea** as the primary repository host (`provider: gitea`). Do **not** invoke `gh` (the GitHub CLI shim will reject calls with `gh is unavailable: this installation uses Gitea`).

- **Git operations**: `git fetch`, `git push`, and branch creation work directly through the host-configured credential helper (`git-credential-forge`).
- **Reading context**: Use `orchestrator_read` on `github/issues/<number>`, `github/pulls/<number>`, `github/pulls/<number>/comments`, and `github/pulls/<number>/checks` (which route transparently to the Gitea REST API).
- **Opening or updating PRs**: If a ticket requires opening a Gitea Pull Request after `git push`, invoke the host-configured `gitea-api` shim (which already holds `$DSH_SUPERAGENT_GITEA_URL` and authentication credentials):
  `gitea-api POST "repos/$DSH_SUPERAGENT_GITHUB_REPOSITORY/pulls" '{"title":"...","head":"...","base":"main","body":"..."}'`
  Do **not** invoke `gh`.
