import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { Sessions } from '../src/app/sessions.ts'
import { defaultPrompts, type PromptVersion } from '../src/app/prompts.ts'

describe('Session skill bindings', () => {
  it('refreshes enabled Source skills when configuration changes at the same prompt revision', () => {
    let dingtalkEnabled = false
    const registrations = new Map<string, { name: string; content: string }>()
    const scope = { skills: { register: (skill: { name: string; content: string }) => {
      registrations.set(skill.name, skill)
      return () => { registrations.delete(skill.name) }
    } } } as unknown as Context
    const version: PromptVersion = { revision: 4, previousRevision: 3, savedAt: '', source: 'panel', config: defaultPrompts() }
    const bind = Sessions.prototype as unknown as { bindSkills: (binding: object, version: PromptVersion) => void }
    const sessions = Object.create(Sessions.prototype) as { host: { prompts: { skills: () => [string, string][] } } }
    sessions.host = { prompts: { skills: () => dingtalkEnabled
      ? [['dingtalk', 'Bundled DingTalk instructions.']]
      : [['github', 'Bundled GitHub instructions.']] } }
    const binding: { scope: Context; skills?: { revision: number; fingerprint: string; dispose: () => void } } = { scope }

    bind.bindSkills.call(sessions, binding, version)
    expect([...registrations.keys()]).toEqual(['dsh-superagent-github'])
    dingtalkEnabled = true
    bind.bindSkills.call(sessions, binding, version)

    expect([...registrations.keys()]).toEqual(['dsh-superagent-dingtalk'])
    expect(registrations.get('dsh-superagent-dingtalk')!.content).toContain('Bundled DingTalk instructions.')
  })
})
