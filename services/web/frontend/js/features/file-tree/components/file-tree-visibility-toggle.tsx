import { useTranslation } from 'react-i18next'
import { useFileTreeVisibility } from '../contexts/file-tree-visibility'
import MaterialIcon from '@/shared/components/material-icon'

export default function FileTreeVisibilityToggle() {
  const { t } = useTranslation()
  const { hasRules, showHidden, toggleHidden, error } = useFileTreeVisibility()
  if (!hasRules) return null
  const label = t(showHidden ? 'file_tree_hide_ignored' : 'file_tree_show_ignored')
  return <>
    <button className="btn file-tree-toolbar-action-button" onClick={toggleHidden}
      aria-label={label} aria-pressed={showHidden} title={label}>
      <MaterialIcon type={showHidden ? 'visibility_off' : 'visibility'} />
    </button>
    {error && <span role="status" title={t('file_tree_ignore_unavailable')}>
      <MaterialIcon type="warning" accessibilityLabel={t('file_tree_ignore_unavailable')} />
    </span>}
  </>
}
