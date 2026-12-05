/** Environment variables viewer and editor under Settings: manages controlled skill manifest entries (secrets masked) and shows execution variables. */
import { useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { SkillEnvDisplayItem, SkillEnvSaveItem } from '../app/tools/skill-env.ts'
import { usePoll } from './api.ts'
import { Button, Input, Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { Hint, KeyValues, LoadState, Section } from './widgets.tsx'

type SkillEnvData = ApiResponse<'GET skill-env'>
type VarType = SkillEnvDisplayItem['type']

interface DraftVar {
  key: string
  label: string
  type: VarType
  value: string
  configured: boolean
  clearSecret: boolean
}

function toDraft(skills: Record<string, SkillEnvDisplayItem[]>): Record<string, DraftVar[]> {
  return Object.fromEntries(Object.entries(skills).map(([skill, items]) => [
    skill,
    items.map(item => ({
      key: item.key,
      label: item.label,
      type: item.type,
      value: item.type === 'secret' || item.value === null || item.value === undefined ? '' : String(item.value),
      configured: item.type === 'secret' ? Boolean(item.configured) : false,
      clearSecret: false,
    })),
  ]))
}

function toPayload(draft: Record<string, DraftVar[]>): Record<string, SkillEnvSaveItem[]> {
  return Object.fromEntries(Object.entries(draft).map(([skill, items]) => [
    skill,
    items.map(item => {
      if (item.type === 'secret') {
        if (item.value) return { key: item.key.trim(), label: item.label.trim(), type: 'secret', value: item.value }
        if (item.configured && !item.clearSecret) return { key: item.key.trim(), label: item.label.trim(), type: 'secret', keepSecret: true }
        return { key: item.key.trim(), label: item.label.trim(), type: 'secret', value: '' }
      }
      if (item.type === 'number') {
        return { key: item.key.trim(), label: item.label.trim(), type: 'number', value: item.value.trim() === '' ? null : Number(item.value) }
      }
      if (item.type === 'boolean') {
        return { key: item.key.trim(), label: item.label.trim(), type: 'boolean', value: item.value === '' ? null : item.value === 'true' }
      }
      return { key: item.key.trim(), label: item.label.trim(), type: 'text', value: item.value }
    }),
  ]))
}

export function EnvPage() {
  const { call, t, notify } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET skill-env'), [])
  const [draft, setDraft] = useState<Record<string, DraftVar[]>>({})
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [saveError, setSaveError] = useState<string>()
  const [newSkill, setNewSkill] = useState('')
  const [editing, setEditing] = useState<string | null>(null)

  useEffect(() => {
    if (data && !dirty) setDraft(toDraft(data.skills))
  }, [data, dirty])

  if (!data) return <LoadState error={error} loading={!error} />

  const updateDraft = (fn: (prev: Record<string, DraftVar[]>) => Record<string, DraftVar[]>) => {
    setDirty(true)
    setSaveError(undefined)
    setDraft(fn)
  }

  const addSkill = () => {
    const id = newSkill.trim()
    if (!id || Object.hasOwn(draft, id)) return
    updateDraft(prev => ({ ...prev, [id]: [] }))
    setNewSkill('')
  }

  const removeSkill = (skill: string) => {
    if (editing?.startsWith(`${skill}:`)) setEditing(null)
    updateDraft(prev => {
      const next = { ...prev }
      delete next[skill]
      return next
    })
  }

  const addVar = (skill: string) => {
    const nextIndex = (draft[skill] ?? []).length
    updateDraft(prev => ({
      ...prev,
      [skill]: [...(prev[skill] ?? []), { key: '', label: '', type: 'text', value: '', configured: false, clearSecret: false }],
    }))
    setEditing(`${skill}:${nextIndex}`)
  }

  const updateVar = (skill: string, index: number, patch: Partial<DraftVar>) => {
    updateDraft(prev => ({
      ...prev,
      [skill]: (prev[skill] ?? []).map((item, i) => i === index ? { ...item, ...patch } : item),
    }))
  }

  const removeVar = (skill: string, index: number) => {
    if (editing === `${skill}:${index}`) setEditing(null)
    updateDraft(prev => ({
      ...prev,
      [skill]: (prev[skill] ?? []).filter((_, i) => i !== index),
    }))
  }

  const discard = () => {
    setDraft(toDraft(data.skills))
    setDirty(false)
    setEditing(null)
    setSaveError(undefined)
  }

  const save = async () => {
    setBusy(true)
    setSaveError(undefined)
    try {
      const saved: SkillEnvData = await call('PUT skill-env', { body: { skills: toPayload(draft) } })
      setDraft(toDraft(saved.skills))
      setDirty(false)
      setEditing(null)
      notify(t('envSaved'))
      await reload()
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const isEn = t('tab.settings') === 'Settings'
  const skillEntries = Object.entries(draft)
  return <div className="dt-stack">
    <Hint>{t('envIntro')}</Hint>
    {error && <p className="dt-error" role="status">{error.message}</p>}
    <Section title={t('envManifest')} hint={t('envManifestHint')} action={<div className="dt-row-buttons">
      <Input value={newSkill} onChange={event => setNewSkill(event.target.value)} placeholder={t('envNewSkillPlaceholder')} disabled={busy} />
      <Button onClick={addSkill} disabled={busy || !newSkill.trim()}>{t('envAddSkill')}</Button>
      <Button onClick={() => { void reload() }} disabled={busy}>{t('envRefresh')}</Button>
    </div>}>
      <KeyValues rows={[[t('envManifestFile'), <span className="dt-mono">{data.file}</span>]]} />
      {data.error && <p className="dt-error" role="alert">{data.error}</p>}
      {!skillEntries.length && <Hint>{t('envSkillsEmpty')}</Hint>}
      <div className="dt-stack">
        {skillEntries.map(([skill, items]) => <div key={skill} className="dt-card">
          <div className="dt-card-head">
            <div className="dt-row-main">
              <strong className="dt-card-title">{skill}</strong>
              <span className="dt-hint"> {items.length}</span>
            </div>
            <div className="dt-row-buttons">
              <Button size="sm" onClick={() => addVar(skill)} disabled={busy}>{t('envAddVar')}</Button>
              <Button size="sm" onClick={() => removeSkill(skill)} disabled={busy}>{t('envRemoveSkill')}</Button>
            </div>
          </div>
          {items.length > 0 && <table className="dt-table dt-env-table">
            <thead>
              <tr>
                <th>{t('environmentKey')}</th>
                <th>{isEn ? 'Value' : '值'}</th>
                <th>{t('environmentDescription')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((item, index) => {
                const rowId = `${skill}:${index}`
                const isEditing = editing === rowId
                if (isEditing) {
                  return <tr key={index}>
                    <td colSpan={4}>
                      <div className="dt-env-editor">
                        <div className="dt-env-grid">
                          <Input className="dt-mono" value={item.key} onChange={event => updateVar(skill, index, { key: event.target.value })} placeholder={t('envKeyPlaceholder')} disabled={busy} />
                          <Input value={item.label} onChange={event => updateVar(skill, index, { label: event.target.value })} placeholder={t('envLabelPlaceholder')} disabled={busy} />
                          <select className="dt-select" value={item.type} onChange={event => updateVar(skill, index, { type: event.target.value as VarType, value: '', configured: false, clearSecret: false })} disabled={busy}>
                            <option value="text">text</option>
                            <option value="secret">secret</option>
                            <option value="number">number</option>
                            <option value="boolean">boolean</option>
                          </select>
                        </div>
                        <div className="dt-env-secret">
                          {item.type === 'boolean' ? (
                            <select className="dt-select" value={item.value} onChange={event => updateVar(skill, index, { value: event.target.value })} disabled={busy}>
                              <option value="">{t('unsetValue')}</option>
                              <option value="true">true</option>
                              <option value="false">false</option>
                            </select>
                          ) : item.type === 'secret' ? (
                            <>
                              <Tag tone={item.configured && !item.clearSecret ? 'success' : 'warning'}>
                                {item.configured && !item.clearSecret ? t('envConfigured') : t('envUnconfigured')}
                              </Tag>
                              <Input type="password" value={item.value}
                                onChange={event => updateVar(skill, index, { value: event.target.value, clearSecret: false })}
                                placeholder={item.configured && !item.clearSecret ? t('envSecretKeepPlaceholder') : t('envSecretNewPlaceholder')}
                                disabled={busy} />
                              {item.configured && !item.clearSecret && !item.value && (
                                <Button size="sm" onClick={() => updateVar(skill, index, { clearSecret: true, value: '' })} disabled={busy}>{t('envClearSecret')}</Button>
                              )}
                            </>
                          ) : (
                            <Input type={item.type === 'number' ? 'number' : 'text'} value={item.value}
                              onChange={event => updateVar(skill, index, { value: event.target.value })}
                              placeholder={t('envValuePlaceholder')} disabled={busy} />
                          )}
                          <Button size="sm" onClick={() => setEditing(null)} disabled={busy}>{isEn ? 'Done' : '完成'}</Button>
                          <Button size="sm" onClick={() => removeVar(skill, index)} disabled={busy}>{t('envRemoveVar')}</Button>
                        </div>
                      </div>
                    </td>
                  </tr>
                }
                return <tr key={index}>
                  <td className="dt-mono">{item.key || <span className="dt-hint">{t('unsetValue')}</span>}</td>
                  <td>
                    {item.type === 'secret' ? (
                      <Tag tone={item.value || (item.configured && !item.clearSecret) ? 'success' : 'warning'}>
                        {item.value || (item.configured && !item.clearSecret) ? t('envConfigured') : t('envUnconfigured')}
                      </Tag>
                    ) : item.value !== '' ? (
                      <span className="dt-mono">{item.value}</span>
                    ) : (
                      <span className="dt-hint">{t('unsetValue')}</span>
                    )}
                  </td>
                  <td>{item.label || <span className="dt-hint">—</span>}</td>
                  <td>
                    <div className="dt-env-actions">
                      <Button size="sm" onClick={() => setEditing(rowId)} disabled={busy}>{isEn ? 'Edit' : '编辑'}</Button>
                      <Button size="sm" onClick={() => removeVar(skill, index)} disabled={busy}>{t('envRemoveVar')}</Button>
                    </div>
                  </td>
                </tr>
              })}
            </tbody>
          </table>}
        </div>)}
      </div>
      {saveError && <p className="dt-error" role="alert">{saveError}</p>}
      {dirty && <div className="dt-savebar">
        <div className="dt-row-buttons">
          <Button onClick={discard} disabled={busy}>{t('discard')}</Button>
          <Button variant="primary" onClick={() => { void save() }} disabled={busy}>{t('save')}</Button>
        </div>
      </div>}
    </Section>
    <Section title={t('envExecution')} count={data.execution.length} hint={t('envExecutionHint')}>
      {!data.execution.length
        ? <Hint>{t('envExecutionEmpty')}</Hint>
        : <table className="dt-table">
          <thead>
            <tr>
              <th>{t('environmentKey')}</th>
              <th>{isEn ? 'Value' : '值'}</th>
              <th>{t('environmentDescription')}</th>
              <th>{t('environmentOwner')}</th>
            </tr>
          </thead>
          <tbody>
            {data.execution.map(item => <tr key={item.key}>
              <td className="dt-mono">{item.key}</td>
              <td>{item.value ? <span className="dt-mono">{item.value}</span> : <span className="dt-hint">{t('unsetValue')}</span>}</td>
              <td>{isEn ? item.description.en : item.description.zh}</td>
              <td>{item.owner}</td>
            </tr>)}
          </tbody>
        </table>}
    </Section>
  </div>
}
