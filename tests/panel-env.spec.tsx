// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { click, find, mount, tab, text, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

it('displays skill environment variables with secrets masked and shows execution variables', async () => {
  server.skillEnv = {
    file: '/srv/dsh-superagent/credentials/skill-env.json',
    skills: {
      deploy: [
        { key: 'DEPLOY_TOKEN', label: 'Deploy Token', type: 'secret', configured: true },
        { key: 'EMPTY_SECRET', label: 'Empty Secret', type: 'secret', configured: false },
        { key: 'DEPLOY_REGION', label: 'Region', type: 'text', value: 'cn-hangzhou' },
        { key: 'DEPLOY_RETRIES', label: 'Retries', type: 'number', value: 3 },
        { key: 'DEPLOY_DRY_RUN', label: 'Dry Run', type: 'boolean', value: false },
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
  expect(page).toContain('DEPLOY_TOKEN (Deploy Token)')
  expect(page).toContain(zh.envConfigured)
  expect(page).toContain(zh.envUnconfigured)
  expect(page).toContain('cn-hangzhou')
  expect(page).toContain('3')
  expect(page).toContain('false')
  expect(page).toContain('DSH_SUPERAGENT_BASE_BRANCH')
  expect(page).toContain('dev')
})
