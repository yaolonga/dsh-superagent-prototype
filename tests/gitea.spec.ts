import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { Prompts, defaultPrompts } from '../src/app/prompts.ts'
import { FORGE_OPTIONS, forgeProvider, normalizeForgeBaseUrl } from '../src/sources/repo/provider.ts'
import { getGiteaRepo, getGiteaUser, createGiteaIssueComment } from '../src/sources/repo/gitea/client.ts'
import { pullGiteaChecks } from '../src/sources/repo/gitea/read.ts'
import { GithubAccountsSchema, resolveDeployment } from '../src/deployment.ts'
import { sendGithub } from '../src/sources/repo/github/channel.ts'

describe('ForgeProvider strategy & Gitea support', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('registers github and gitea strategies and normalizes Gitea base URLs', () => {
    expect(FORGE_OPTIONS.map(o => o.value)).toEqual(['github', 'gitea'])
    expect(forgeProvider('github').supportsCli).toBe(true)
    expect(forgeProvider('gitea').supportsCli).toBe(false)
    expect(normalizeForgeBaseUrl('https://git.example.com///')).toBe('https://git.example.com')

    const parsed = GithubAccountsSchema.parse({
      provider: 'gitea',
      repository: 'team/demo',
      baseUrl: 'https://git.example.com',
      token: 'tok_abc',
    })
    expect(parsed.provider).toBe('gitea')
    expect(parsed.cli).toBe('')
  })

  it('resolves Gitea deployment via REST API without invoking gh CLI', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === 'https://git.example.com/api/v1/user') {
        return new Response(JSON.stringify({ id: 7, login: 'gitea-bot', email: 'bot@example.com' }), { status: 200 })
      }
      if (url === 'https://git.example.com/api/v1/repos/team/demo') {
        return new Response(JSON.stringify({ full_name: 'team/demo', permissions: { push: true } }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const dep = await resolveDeployment(
      { stateDir: '/tmp/state', promptMaxChars: {} as never, admissionContextMaxPages: {} as never, admissionContextTimeoutMs: {} as never },
      { provider: 'gitea', repository: 'team/demo', baseUrl: 'https://git.example.com/', token: 'tok_123' },
      async () => { throw new Error('gh CLI probe must not be called for Gitea') },
    )

    expect(dep.provider).toBe('gitea')
    expect(dep.repository).toBe('team/demo')
    expect(dep.gitea).toMatchObject({ baseUrl: 'https://git.example.com', login: 'gitea-bot', token: 'tok_123' })
  })

  it('fetches Gitea user/repo/statuses and posts idempotent issue comments', async () => {
    const calls: { url: string; method?: string; body?: unknown }[] = []
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      if (url.endsWith('/api/v1/user')) return new Response(JSON.stringify({ id: 1, login: 'bot' }), { status: 200 })
      if (url.endsWith('/api/v1/repos/org/app')) return new Response(JSON.stringify({ full_name: 'org/app', permissions: { push: true } }), { status: 200 })
      if (url.endsWith('/commits/abc123/statuses')) {
        return new Response(JSON.stringify([{ id: 1, context: 'ci/build', status: 'success' }]), { status: 200 })
      }
      if (url.endsWith('/issues/12/comments') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      if (url.endsWith('/issues/12/comments') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 99, body: 'ok', created_at: '2026-12-03T00:00:00Z' }), { status: 201 })
      }
      return new Response('err', { status: 500 })
    }

    expect((await getGiteaUser('https://git.example.com', 'tok', fakeFetch)).login).toBe('bot')
    expect((await getGiteaRepo('https://git.example.com', 'tok', 'org/app', fakeFetch)).full_name).toBe('org/app')
    const checks = await pullGiteaChecks('https://git.example.com', 'tok', 'org/app', 'abc123')
      .catch(async () => {
        vi.stubGlobal('fetch', fakeFetch)
        return pullGiteaChecks('https://git.example.com', 'tok', 'org/app', 'abc123')
      })
    expect(checks.statuses).toEqual([{ context: 'ci/build', state: 'success' }])

    vi.stubGlobal('fetch', fakeFetch)
    const sent = await sendGithub({
      commands: {
        deployment: {
          provider: 'gitea',
          repository: 'org/app',
          github: { cli: '', login: 'bot', noreply: 'bot@example.com' },
          gitea: { baseUrl: 'https://git.example.com', token: 'tok', login: 'bot', noreply: 'bot@example.com' },
        },
      } as never,
    }, {
      id: 'reply_1',
      kind: 'reply',
      text: 'Fixed on Gitea',
      channel: { source: 'github', thread: 'github:12', address: { number: '12' } },
    })
    expect(sent).toBe('sent')
    expect(calls.some(c => c.method === 'POST' && String(c.url).endsWith('/issues/12/comments'))).toBe(true)
    await createGiteaIssueComment('https://git.example.com', 'tok', 'org/app', 12, 'extra', fakeFetch)
  })

  it('registers gitea skill instead of github skill when ForgeProvider is gitea', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gitea-prompts-'))
    const store = new Store(join(dir, 'db.sqlite'))
    try {
      const prompts = new Prompts(store, () => 100000, () => undefined, () => false, () => false, () => true)
      expect(prompts.skills(defaultPrompts()).map(([name]) => name)).toEqual(['gitea'])
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
