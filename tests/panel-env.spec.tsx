// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { click, find, mount, tab, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

it('displays skill environment variables with secrets masked, allows editing and saving, and shows execution variables', async () => {
  server.skillEnv = {
    file: '/srv/dsh-superagent/credentials/skill-env.json',
    skills: {
      deploy: [
        { key: 'DEPLOY_TOKEN', label: 'Deploy Token', type: 'secret', configured: true },
        { key: 'DEPLOY_REGION', label: 'Region', type: 'text', value: 'cn-hangzhou' },
      ],
    },
    execution: [
      { key: 'DSH_SUPERAGENT_BASE_BRANCH', value: 'dev', owner: 'github', description: { zh: '目标基准分支', en: 'Target base branch' } },
    ],
  }
  await mount()
  await click(tab(zh['tab.settings']))
  await click(find(zh['settingsGroup.env'], '.dt-settings-link'))

  const page = text()
  expect(page).toContain('/srv/dsh-superagent/credentials/skill-env.json')
  expect(page).toContain(zh.envConfigured)
  expect(page).toContain('DSH_SUPERAGENT_BASE_BRANCH')
  expect(page).toContain('dev')

  // Click Edit on the DEPLOY_REGION row, update its value, add a new skill group, then save.
  const editButtons = Array.from(document.querySelectorAll('button')).filter(el => el.textContent === '编辑')
  await click(editButtons[1]!)
  const regionInput = Array.from(document.querySelectorAll('input')).find(el => el.value === 'cn-hangzhou')!
  await type(regionInput, 'us-west-2')
  const newSkillInput = document.querySelector(`input[placeholder="${zh.envNewSkillPlaceholder}"]`) as HTMLInputElement
  await type(newSkillInput, 'notify')
  await click(find(zh.envAddSkill, 'button'))
  await click(find(zh.save, 'button'))

  expect(server.requests.some(req => req.method === 'PUT' && req.path === 'skill-env')).toBe(true)
  expect(server.skillEnv!.skills.deploy).toEqual([
    { key: 'DEPLOY_TOKEN', label: 'Deploy Token', type: 'secret', configured: true },
    { key: 'DEPLOY_REGION', label: 'Region', type: 'text', value: 'us-west-2' },
  ])
  expect(server.skillEnv!.skills.notify).toEqual([])
})
