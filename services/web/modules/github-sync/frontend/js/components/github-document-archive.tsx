import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getJSON } from '@/infrastructure/fetch-json'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormSelect from '@/shared/components/ol/ol-form-select'
import OLFormLabel from '@/shared/components/ol/ol-form-label'
import Notification from '@/shared/components/notification'
import {
  OLModal,
  OLModalHeader,
  OLModalTitle,
  OLModalBody,
  OLModalFooter,
} from '@/shared/components/ol/ol-modal'

type ArchivedDocument = { _id: string; name: string; deletedAt: string }
type Author = { first_name?: string; last_name?: string; id?: string }
type Archive = ArchivedDocument & {
  content: string
  version: number
  comments: { op: { t: string; c: string; p: number } }[]
  threads: Record<
    string,
    {
      resolved?: boolean
      resolved_by_user?: Author
      messages: {
        id: string
        content: string
        timestamp: string
        user?: Author
        user_id: string
      }[]
    }
  >
}

function authorName(author?: Author) {
  return (
    [author?.first_name, author?.last_name].filter(Boolean).join(' ') ||
    author?.id
  )
}

export default function GitHubDocumentArchive({
  projectId,
}: {
  projectId: string
}) {
  const { t } = useTranslation()
  const [show, setShow] = useState(false)
  const [documents, setDocuments] = useState<ArchivedDocument[]>([])
  const [selected, setSelected] = useState('')
  const [archive, setArchive] = useState<Archive>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)

  useEffect(() => {
    if (!show) return
    let active = true
    setLoading(true)
    setError(false)
    setArchive(undefined)
    setSelected('')
    setDocuments([])
    getJSON<{ documents: ArchivedDocument[] }>(
      `/project/${projectId}/github-sync/archive`
    )
      .then(data => {
        if (active) setDocuments(data.documents)
      })
      .catch(() => {
        if (active) setError(true)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [show, projectId])

  useEffect(() => {
    if (!show || !selected) return
    let active = true
    setLoading(true)
    setError(false)
    setArchive(undefined)
    getJSON<Archive>(`/project/${projectId}/github-sync/archive/${selected}`)
      .then(data => {
        if (active) setArchive(data)
      })
      .catch(() => {
        if (active) setError(true)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [show, selected, projectId])

  return (
    <>
      <OLButton variant="secondary" onClick={() => setShow(true)}>
        {t('github_document_archive')}
      </OLButton>
      <OLModal show={show} onHide={() => setShow(false)} size="lg">
        <OLModalHeader closeButton>
          <OLModalTitle>{t('github_document_archive')}</OLModalTitle>
        </OLModalHeader>
        <OLModalBody>
          <p>{t('github_document_archive_description')}</p>
          <OLFormLabel htmlFor="github-archived-document">
            {t('github_document_archive')}
          </OLFormLabel>
          <OLFormSelect
            id="github-archived-document"
            value={selected}
            disabled={loading || documents.length === 0}
            onChange={event => {
              setArchive(undefined)
              setSelected(event.target.value)
            }}
          >
            <option value="">{t('github_select_archived_document')}</option>
            {documents.map(doc => (
              <option key={doc._id} value={doc._id}>
                {doc.name} — {new Date(doc.deletedAt).toLocaleString()} —{' '}
                {doc._id}
              </option>
            ))}
          </OLFormSelect>
          {loading && <p role="status">{t('loading')}</p>}
          {!loading && !error && documents.length === 0 && (
            <p>{t('github_archive_empty')}</p>
          )}
          {error && (
            <Notification
              type="error"
              content={t('generic_something_went_wrong')}
            />
          )}
          {archive && (
            <>
              <h3>{archive.name}</h3>
              <pre
                style={{
                  maxHeight: '40vh',
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                }}
              >
                {archive.content}
              </pre>
              {archive.comments.map(({ op }) => {
                const thread = archive.threads[op.t]
                if (!thread) return null
                return (
                  <article key={op.t} className="border-top mt-3 pt-2">
                    <p>
                      {thread.resolved
                        ? t('github_archived_resolved')
                        : t('github_archived_open')}
                    </p>
                    {thread.resolved && thread.resolved_by_user && (
                      <p>{authorName(thread.resolved_by_user)}</p>
                    )}
                    {op.c ? (
                      <blockquote>
                        <small>
                          {t('github_archive_line', {
                            line: archive.content.slice(0, op.p).split('\n')
                              .length,
                          })}
                        </small>
                        <p>{op.c}</p>
                      </blockquote>
                    ) : (
                      <p>{t('github_archived_detached')}</p>
                    )}
                    {thread.messages.map(message => (
                      <div key={message.id}>
                        <strong>
                          {authorName(message.user) || message.user_id}
                        </strong>{' '}
                        <time>
                          {new Date(message.timestamp).toLocaleString()}
                        </time>
                        <p style={{ whiteSpace: 'pre-wrap' }}>
                          {message.content}
                        </p>
                      </div>
                    ))}
                  </article>
                )
              })}
            </>
          )}
        </OLModalBody>
        <OLModalFooter>
          <OLButton variant="secondary" onClick={() => setShow(false)}>
            {t('close')}
          </OLButton>
        </OLModalFooter>
      </OLModal>
    </>
  )
}
