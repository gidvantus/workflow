/**
 * Окно «Копировать роль»: шапка копии, остальное переезжает из исходной роли.
 *
 * Промт, права, шаги, режим и все живые скиллы копирует сервер (`POST /api/roles/{id}/copy`).
 * Здесь только код, название и описание: код предзаполнен `<code>-copy`, название —
 * `<title> (копия)`, описание — как у исходной роли. Суффиксы обрезаны так, чтобы поле
 * уложилось в предел сервера (`maxLength` повторяет те же пределы).
 *
 * Связи с отделами в копию не входят — окно говорит об этом до отправки. Тексты отказов
 * показываются дословно из `detail`; пока запрос в полёте, окно не закрывается.
 */

import { useId, useState, type FormEvent } from 'react';

import { ApiError, UNREACHABLE_TEXT } from '../api/http';
import { copyRole, type Role } from '../api/roles';
import Dialog from './Dialog';

/** Пределы полей роли — те же, что у валидаторов `app/api/roles.py`. */
const CODE_MAX_LENGTH = 50;
const TITLE_MAX_LENGTH = 100;
const DESCRIPTION_MAX_LENGTH = 2000;

const CODE_SUFFIX = '-copy';
const TITLE_SUFFIX = ' (копия)';

/** `<code>-copy` в пределах кода: длинная часть исходного кода обрезается. */
export function copyCode(code: string): string {
  const room = CODE_MAX_LENGTH - CODE_SUFFIX.length;
  return `${code.slice(0, room)}${CODE_SUFFIX}`;
}

/** `<title> (копия)` в пределах названия: исходное название при необходимости короче. */
export function copyTitle(title: string): string {
  const room = TITLE_MAX_LENGTH - TITLE_SUFFIX.length;
  return `${title.slice(0, room)}${TITLE_SUFFIX}`;
}

type RoleCopyDialogProps = {
  role: Role;
  onClose: () => void;
  /** Успех: окно закрывается, список ролей перечитывается. */
  onCopied: () => void;
};

/** Поле, к которому относится текст отказа — нужно только для `aria-invalid`. */
type InvalidField = 'code' | 'title' | 'description' | null;

function invalidFieldFor(text: string): InvalidField {
  const lower = text.toLowerCase();
  if (lower.includes('код')) {
    return 'code';
  }
  if (lower.includes('назван')) {
    return 'title';
  }
  if (lower.includes('описан')) {
    return 'description';
  }
  return null;
}

export default function RoleCopyDialog({
  role,
  onClose,
  onCopied,
}: RoleCopyDialogProps): JSX.Element {
  const formId = useId();
  const [code, setCode] = useState(() => copyCode(role.code));
  const [title, setTitle] = useState(() => copyTitle(role.title));
  const [description, setDescription] = useState(role.description);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const invalidField = errorText === null ? null : invalidFieldFor(errorText);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) {
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
      await copyRole(role.id, { code, title, description });
      onCopied();
    } catch (error) {
      setErrorText(error instanceof ApiError ? error.message : UNREACHABLE_TEXT);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      testId="role-copy-form"
      title="Копия роли"
      onClose={onClose}
      busy={busy}
      actions={
        <>
          <button
            className="btn"
            type="button"
            data-testid="role-copy-cancel"
            onClick={onClose}
            disabled={busy}
          >
            Отмена
          </button>
          <button
            className="btn btn--dark"
            type="submit"
            form={formId}
            data-testid="role-copy-submit"
            disabled={busy}
          >
            {busy ? 'Копирую…' : 'Скопировать'}
          </button>
        </>
      }
    >
      <form className="dialog__form" id={formId} onSubmit={(event) => void handleSubmit(event)}>
        <p className="state__hint">
          {`Промт, права, шаги, режим и все живые скиллы роли «${role.title}» перейдут в копию. Скиллы сохранят свои коды. Отделы не копируются.`}
        </p>

        <div className="field field--machine">
          <label className="field__label" htmlFor={`${formId}-code`}>
            Код
          </label>
          <input
            className="field__input"
            id={`${formId}-code`}
            type="text"
            autoComplete="off"
            maxLength={CODE_MAX_LENGTH}
            value={code}
            aria-invalid={invalidField === 'code'}
            onChange={(event) => setCode(event.target.value)}
            data-testid="role-copy-code"
          />
          <span className="field__hint">
            Латиница, цифры и дефис. Код станет именем каталога пресета DSH и не изменится.
          </span>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={`${formId}-title`}>
            Название
          </label>
          <input
            className="field__input"
            id={`${formId}-title`}
            type="text"
            autoComplete="off"
            maxLength={TITLE_MAX_LENGTH}
            value={title}
            aria-invalid={invalidField === 'title'}
            onChange={(event) => setTitle(event.target.value)}
            data-testid="role-copy-title"
          />
        </div>

        <div className="field">
          <label className="field__label" htmlFor={`${formId}-description`}>
            Описание
          </label>
          <textarea
            className="field__textarea"
            id={`${formId}-description`}
            rows={3}
            maxLength={DESCRIPTION_MAX_LENGTH}
            value={description}
            aria-invalid={invalidField === 'description'}
            onChange={(event) => setDescription(event.target.value)}
            data-testid="role-copy-description"
          />
        </div>
      </form>

      {errorText !== null && (
        <p className="error" data-testid="role-copy-error" role="alert">
          {errorText}
        </p>
      )}
    </Dialog>
  );
}
