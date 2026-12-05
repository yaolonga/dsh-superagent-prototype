/** Environment variables viewer under Settings: displays controlled skill manifest entries (secrets masked) and execution variables. */
import { usePoll } from './api.ts'
import { Button, Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { Hint, KeyValues, LoadState, Section } from './widgets.tsx'

export function EnvPage() {
  const { call, t } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET skill-env'), [])

  if (!data) return <LoadState error={error} loading={!error} />

  const skillEntries = Object.entries(data.skills)
  return <div className="dt-stack">
    <Hint>{t('envIntro')}</Hint>
    {error && <p className="dt-error" role="status">{error.message}</p>}
    <Section title={t('envManifest')} hint={t('envManifestHint')} action={<Button onClick={() => { void reload() }}>{t('envRefresh')}</Button>}>
      <KeyValues rows={[[t('envManifestFile'), <span className="dt-mono">{data.file}</span>]]} />
      {data.error && <p className="dt-error" role="alert">{data.error}</p>}
      {!data.error && !skillEntries.length && <Hint>{t('envSkillsEmpty')}</Hint>}
      {skillEntries.map(([skill, items]) => <Section key={skill} title={skill} count={items.length}>
        <KeyValues rows={items.map(item => [
          item.label ? `${item.key} (${item.label})` : item.key,
          <span className="dt-row-buttons">
            <Tag tone={item.type === 'secret' ? (item.configured ? 'success' : 'warning') : 'outline'}>{item.type}</Tag>
            {item.type === 'secret'
              ? <span>{item.configured ? t('envConfigured') : t('envUnconfigured')}</span>
              : <span className="dt-mono">{item.value === null || item.value === undefined || item.value === '' ? t('unsetValue') : String(item.value)}</span>}
          </span>,
        ])} />
      </Section>)}
    </Section>
    <Section title={t('envExecution')} count={data.execution.length} hint={t('envExecutionHint')}>
      {!data.execution.length
        ? <Hint>{t('envExecutionEmpty')}</Hint>
        : <KeyValues rows={data.execution.map(item => [
          item.key,
          <span>
            <span className="dt-mono">{item.value || t('unsetValue')}</span>
            {' '}
            <span className="dt-hint">{t('tab.settings') === 'Settings' ? item.description.en : item.description.zh}</span>
          </span>,
        ])} />}
    </Section>
  </div>
}
