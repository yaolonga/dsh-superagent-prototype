/** Placeholder tab that only proves a new commit reached the running panel. */
import { usePanel } from './provider.tsx'
import { StatusHead } from './widgets.tsx'

export function LabPage() {
  const { t } = usePanel()
  return <>
    <StatusHead hint={t('labIntro')} />
    <p className="dt-hint">{t('labBody')}</p>
  </>
}
