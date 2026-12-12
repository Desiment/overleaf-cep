import { useTranslation } from 'react-i18next'
import { useDetachCompileContext } from '@/shared/context/detach-compile-context'

// These warnings belong to the displayed PDF, not to a later failed compile.
export default function SnapshotBuildWarnings() {
  const { pdfFile } = useDetachCompileContext()
  const { t } = useTranslation()
  if (!pdfFile?.snapshotBuild) return null
  const warnings = pdfFile.snapshotWarnings || []
  const key = pdfFile.synctexAvailable === false
    ? warnings.includes('synctex-unavailable')
      ? 'build_warning_synctex_unavailable' : 'build_warning_synctex_missing'
    : warnings.includes('synctex-unmapped-inputs') ? 'build_warning_synctex_unmapped' : null
  return key ? <div role="status" className="alert alert-warning mb-0">{t(key)}</div> : null
}
