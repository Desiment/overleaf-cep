import { createContext, useContext, useEffect, useMemo, useState } from 'react'
import { getJSON } from '@/infrastructure/fetch-json'
import { useProjectContext } from '@/shared/context/project-context'
import { useFileTreeData } from '@/shared/context/file-tree-data-context'
import { useSnapshotContext } from '@/features/ide-react/context/snapshot-context'
import { Folder } from '../../../../../types/folder'

const EMPTY_IDS = new Set<string>()
export const FileTreeVisibilityContext = createContext({
  hiddenIds: EMPTY_IDS,
  showHidden: false,
  toggleHidden: () => {},
  hasRules: false,
  error: false,
})

export function useFileTreeVisibility() {
  return useContext(FileTreeVisibilityContext)
}

function ignoreFileIds(folder: Folder): string[] {
  return [
    ...folder.docs.filter(doc => doc.name === '.gitignore').map(doc => doc._id),
    ...folder.fileRefs.filter(file => file.name === '.gitignore').map(file => file._id),
    ...folder.folders.flatMap(ignoreFileIds),
  ]
}

export function FileTreeVisibilityProvider({ children }: React.PropsWithChildren) {
  const { projectId } = useProjectContext()
  const { fileTreeData } = useFileTreeData()
  const { fileTreeFromHistory } = useSnapshotContext()
  const ruleIds = useMemo(() => new Set(ignoreFileIds(fileTreeData)), [fileTreeData])
  const [showHidden, setShowHidden] = useState(false)
  const [result, setResult] = useState<{
    projectId: string; tree: Folder; hiddenIds: Set<string>; error: boolean
  }>()

  useEffect(() => { setShowHidden(false) }, [projectId])
  useEffect(() => {
    if (!projectId || !ruleIds.size || fileTreeFromHistory) return
    let active = true
    let pending = false
    let running = false
    let timer: ReturnType<typeof setTimeout>
    const abort = new AbortController()
    const refresh = async () => {
      clearTimeout(timer)
      if (running) { pending = true; return }
      running = true
      try {
        const data = await getJSON<{ hiddenEntityIds: string[] }>(
          `/project/${projectId}/file-tree/visibility`,
          { signal: abort.signal, swallowAbortError: false }
        )
        if (active) setResult({ projectId, tree: fileTreeData, hiddenIds: new Set(data.hiddenEntityIds), error: false })
      } catch {
        // Visibility is not authorization. If rules cannot be read, expose the
        // complete tree with a warning instead of retaining a stale filter.
        if (active) setResult({ projectId, tree: fileTreeData, hiddenIds: EMPTY_IDS, error: true })
      } finally {
        running = false
        if (active) {
          timer = setTimeout(refresh, pending ? 250 : 15_000)
          pending = false
        }
      }
    }
    const schedule = () => {
      clearTimeout(timer)
      timer = setTimeout(refresh, 250)
    }
    const saved = (event: Event) => {
      if (ruleIds.has((event as CustomEvent<{ id: string }>).detail?.id)) schedule()
    }
    void refresh()
    window.addEventListener('doc:saved', saved)
    window.addEventListener('focus', schedule)
    return () => {
      active = false
      abort.abort()
      clearTimeout(timer)
      window.removeEventListener('doc:saved', saved)
      window.removeEventListener('focus', schedule)
    }
  }, [projectId, fileTreeData, ruleIds, fileTreeFromHistory])

  const current = result?.projectId === projectId && result.tree === fileTreeData ? result : undefined
  const hasRules = ruleIds.size > 0 && !fileTreeFromHistory
  const hiddenIds = !hasRules || showHidden ? EMPTY_IDS : current?.hiddenIds ?? ruleIds
  return <FileTreeVisibilityContext.Provider value={{
    hiddenIds, showHidden, hasRules, error: hasRules && current?.error === true,
    toggleHidden: () => setShowHidden(value => !value),
  }}>{children}</FileTreeVisibilityContext.Provider>
}
