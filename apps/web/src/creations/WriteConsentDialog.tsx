/**
 * "Post this to the town as @handle?": asked the first time an app writes a
 * record for a resident (design sheet section 06, "Write-back – first ask").
 *
 * Asked once per app for now (issue #7; per kind or per write can replace it).
 * Three things keep the sheet honest, as the design says: it shows the payload
 * field by field, because "allow this app to write records" is a sentence
 * nobody can evaluate; it states attribution as a property of the platform;
 * and it says out loud that nothing is deleted.
 *
 * Drawn by the shell, outside the frame, so a creation cannot restyle it, cover
 * it or press its buttons. Every value is a React text node.
 */

import { Icon } from '../Icon.js'
import { Button, Modal } from '../ui/index.js'
import { t } from '../i18n/index.js'
import type { WriteConsentRequest } from '../actToken.js'

export interface WriteConsentDialogProps {
  /** The creation asking, by its approved manifest name. */
  creationName: string
  /** The resident's handle, which the record's history will show. */
  handle: string | null
  request: WriteConsentRequest | null
  onDeny(): void
  onAllow(): void
}

/** Long values are real but a sheet is not the place to read them whole. */
const MAX_SHOWN_VALUE_CHARS = 200

export function WriteConsentDialog({ creationName, handle, request, onDeny, onAllow }: WriteConsentDialogProps) {
  if (!request) return <Modal open={false} onClose={onDeny} title="" />
  const fields = Object.entries(request.data)
  return (
    <Modal
      open
      onClose={onDeny}
      kind="confirm"
      className="cr-consent"
      title={handle ? t('Post this to the town as @{handle}?', { handle }) : t('Post this to the town?')}
      description={
        request.mode === 'create'
          ? t(
              '{name} wants to add a record. Anyone in town will be able to see it, and any verified resident will be able to correct it.',
              { name: creationName },
            )
          : t(
              '{name} wants to change a record. Anyone in town will be able to see the change, and any verified resident will be able to correct it.',
              { name: creationName },
            )
      }
      actions={
        <>
          <Button variant="secondary" onClick={onDeny}>
            {t('Not this one')}
          </Button>
          <Button variant="primary" onClick={onAllow}>
            {t('Post it')}
          </Button>
        </>
      }
    >
      <div className="cr-leaving-dest cr-consent-payload">
        <span className="cr-leaving-label">{request.type}</span>
        <dl>
          {fields.map(([field, value]) => (
            <div key={field}>
              <dt>{field}</dt>
              <dd>{shown(value)}</dd>
            </div>
          ))}
        </dl>
      </div>
      <p className="cr-consent-note">
        <Icon name="user" size={16} />
        <span>
          <strong>{t('Your handle is attached automatically')}</strong>{' '}
          {t(
            "Town Square records who acted and which app they were in. The app's code never sees that field and cannot set it.",
          )}
        </span>
      </p>
      <p className="cr-consent-note">
        <Icon name="history" size={16} />
        <span>
          <strong>{t('Nothing here gets deleted')}</strong>{' '}
          {t('Every version is kept. A record can go out of date or be hidden by moderators, and an app cannot destroy one.')}
        </span>
      </p>
      <p className="cr-consent-note">
        <Icon name="info" size={16} />
        <span>{t("After you post once, {name} won't ask again.", { name: creationName })}</span>
      </p>
    </Modal>
  )
}

function shown(value: unknown): string {
  if (value === null) return t('(blank)')
  if (typeof value === 'object' && value !== null && 'lat' in value && 'lng' in value) {
    const { lat, lng } = value as { lat: unknown; lng: unknown }
    return `${String(lat)}, ${String(lng)}`
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > MAX_SHOWN_VALUE_CHARS ? text.slice(0, MAX_SHOWN_VALUE_CHARS - 1) + '…' : text
}
