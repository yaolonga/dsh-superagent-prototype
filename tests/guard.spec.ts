import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { defaultCredentialPaths, guardAllowPaths, guardDecision } from '../src/app/guard.ts'

const ENV = { HOME: '/home/op', DSH_HOME: '/home/op/.dsh' }
const STATE_DIR = '/home/op/.dsh/state/superagent'
const WORKTREE = `${STATE_DIR}/work/fix-login-abc123def456`

function baseCfg(overrides: Partial<Parameters<typeof guardDecision>[1]> = {}) {
  return {
    protectedPaths: [STATE_DIR],
    allowPaths: guardAllowPaths({ executor: { directory: '', model: null, maxWorkers: 2, prepare: '', blockedCommands: [] } }, STATE_DIR, path.posix),
    credentialPaths: defaultCredentialPaths(ENV, path.posix),
    blockedCommands: ['curl', 'gh'],
    env: ENV,
    pathImpl: path.posix,
    ...overrides,
  }
}

describe('guardDecision', () => {
  it('blocks credential reads and writes across file tools, bash, globs, and recursive commands', () => {
    const cfg = baseCfg()
    expect(guardDecision({ name: 'read', arguments: { file_path: '/home/op/.dsh/.credentials.yaml' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('credential')
    expect(guardDecision({ name: 'read', arguments: { file_path: '~/.dsh/.env' }, role: 'orchestrator', cwd: STATE_DIR }, cfg))
      .toContain('credential')
    expect(guardDecision({ name: 'grep', arguments: { path: '/home/op/.dsh' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('credential')
    expect(guardDecision({ name: 'bash', arguments: { command: 'cat $DSH_HOME/.credentials.yaml' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('credential')
    expect(guardDecision({ name: 'bash', arguments: { command: 'cd ~/.dsh && cat .credentials.yaml' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('credential')
    expect(guardDecision({ name: 'bash', arguments: { command: 'rg sk- /home/op/.dsh' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('credential')
    expect(guardDecision({ name: 'bash', arguments: { command: 'cat /home/op/.dsh/.cred*' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('credential')
    // Benign .envrc in worktree is allowed.
    expect(guardDecision({ name: 'read', arguments: { file_path: `${WORKTREE}/.envrc` }, role: 'worker', cwd: WORKTREE }, cfg))
      .toBeUndefined()
  })

  it('protects stateDir while allowing writes inside the ticket execution root', () => {
    const cfg = baseCfg()
    expect(guardDecision({ name: 'write', arguments: { file_path: `${STATE_DIR}/orchestrator.sqlite`, content: 'x' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('State directory')
    expect(guardDecision({ name: 'edit', arguments: { path: `${STATE_DIR}/worker-bin/gh` }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('State directory')
    expect(guardDecision({ name: 'bash', arguments: { command: `sqlite3 ${STATE_DIR}/orchestrator.sqlite "delete from tickets"` }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('State directory')
    expect(guardDecision({ name: 'bash', arguments: { command: 'rm -f ../../orchestrator.sqlite' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('State directory')

    // Writes inside <stateDir>/work are allowed.
    expect(guardDecision({ name: 'write', arguments: { file_path: `${WORKTREE}/src/app.ts`, content: 'ok' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toBeUndefined()
    expect(guardDecision({ name: 'bash', arguments: { command: `echo ok > ${WORKTREE}/out.txt` }, role: 'worker', cwd: WORKTREE }, cfg))
      .toBeUndefined()
    // Read-only commands or /dev/null redirects are allowed.
    expect(guardDecision({ name: 'bash', arguments: { command: `ls -la ${STATE_DIR} 2>/dev/null` }, role: 'worker', cwd: WORKTREE }, cfg))
      .toBeUndefined()
  })

  it('enforces blockedCommands for workers even by absolute path, while preserving worker commands', () => {
    const cfg = baseCfg()
    expect(guardDecision({ name: 'bash', arguments: { command: '/usr/bin/curl https://example.com' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('curl is blocked')
    expect(guardDecision({ name: 'bash', arguments: { command: 'env curl -s https://example.com' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('curl is blocked')
    // gh is in WORKER_COMMANDS so it is never blocked even if listed.
    expect(guardDecision({ name: 'bash', arguments: { command: 'gh issue view 1' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toBeUndefined()
    // orchestrator is not restricted by worker blockedCommands.
    expect(guardDecision({ name: 'bash', arguments: { command: 'curl -s https://example.com', timeoutMs: 5000 }, role: 'orchestrator', cwd: STATE_DIR, }, { ...cfg, routed: true }))
      .toBeUndefined()
  })

  it('preserves orchestrator no-wait rules', () => {
    const cfg = baseCfg({ routed: false })
    expect(guardDecision({ name: 'bash', arguments: { command: 'sleep 5', timeoutMs: 10000 }, role: 'orchestrator', cwd: STATE_DIR }, cfg))
      .toContain('end the turn instead of waiting')
    expect(guardDecision({ name: 'bash', arguments: { command: 'gh pr checks 7 --watch' }, role: 'orchestrator', cwd: STATE_DIR }, cfg))
      .toContain('This shell waits up to 60 seconds by default')
  })
})
