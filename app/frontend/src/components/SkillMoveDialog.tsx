/**
 * Окно «Переместить скилл»: та же строка скилла переезжает в другую живую роль.
 *
 * `POST /api/skills/{id}/move` сохраняет `id`, `created_at` и разделы, меняет `role_id`,
 * `updated_at` и, если задан, код. Код уникален в пределах роли, а общие скиллы
 * (`dev-workflow` у `dev-backend` и `dev-frontend`) делают конфликт реальным: у целевой
 * роли такой код может уже быть, поэтому поле кода предзаполнено текущим и редактируется.
 *
 * Текущая роль в списке не предлагается: перенос в неё — защита API, а не действие
 * экрана (та же роль с новым кодом получила бы `422 «Код скилла не меняется»`).
 * Тексты отказов показываются дословно из `detail`.
 */

import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';

import { ApiError, UNREACHABLE_TEXT } from '../api/http';
import { listRoles, moveSkill, type Role, type Skill } from '../api/roles';
import Dialog from './Dialog';

/** Предел кода скилла — тот же, что у валидаторов `app/api/roles.py`. */
const CODE_MAX_LENGTH = 64;

/** Состояние списка целевых ролей: загрузка, готовые данные или ошибка загрузки. */
type RolesState =
  | { status: 'loading' }
  | { status: 'ready'; roles: Role[] }
  | { status: 'error'; errorText: string };

type SkillMoveDialogProps = {
  /** Роль, в которой скилл живёт сейчас: из списка целей исключается. */
  role: Role;
  skill: Skill;
  onClose: () => void;
  /** Успех: окно закрывается, список скиллов и счётчики ролей перечитываются. */
  onMoved: () => void;
};

export default function SkillMoveDialog({
  role,
  skill,
  onClose,
  onMoved,
}: SkillMoveDialogProps): JSX.Element {
  const formId = useId();
  const [roles, setRoles] = useState<RolesState>({ status: 'loading' });
  const [targetId, setTargetId] = useState('');
  const [code, setCode] = useState(skill.code);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const loadRoles = useCallback(async (): Promise<void> => {
    setRoles({ status: 'loading' });
    try {
      const all = await listRoles();
      setRoles({ status: 'ready', roles: all.filter((item) => item.id !== role.id) });
    } catch (error) {
      setRoles({
        status: 'error',
        errorText: error instanceof ApiError ? error.message : UNREACHABLE_TEXT,
      });
    }
  }, [role.id]);

  useEffect(() => {
    void loadRoles();
  }, [loadRoles]);

  const targets = roles.status === 'ready' ? roles.roles : null;
  const canSubmit = !busy && targets !== null && targets.length > 0 && targetId !== '';

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!canSubmit) {
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
      await moveSkill(skill.id, { role_id: Number(targetId), code });
      onMoved();
    } catch (error) {
      setErrorText(error instanceof ApiError ? error.message : UNREACHABLE_TEXT);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      testId="skill-move-form"
      title="Переместить скилл"
      onClose={onClose}
      busy={busy}
      actions={
        <>
          <button
            className="btn"
            type="button"
            data-testid="skill-move-cancel"
            onClick={onClose}
            disabled={busy}
          >
            Отмена
          </button>
          <button
            className="btn btn--dark"
            type="submit"
            form={formId}
            data-testid="skill-move-submit"
            disabled={!canSubmit}
          >
            {busy ? 'Переношу…' : 'Переместить'}
          </button>
        </>
      }
    >
      {roles.status === 'loading' && (
        <p className="state__line" data-testid="skill-move-state">
          Загрузка…
        </p>
      )}

      {roles.status === 'error' && (
        <div className="state__error">
          <p className="error" data-testid="skill-move-error" role="alert">
            {roles.errorText}
          </p>
          <button
            className="btn"
            type="button"
            data-testid="skill-move-retry"
            onClick={() => void loadRoles()}
          >
            Повторить
          </button>
        </div>
      )}

      {targets !== null && targets.length === 0 && (
        <p className="state__line" data-testid="skill-move-empty">
          Других ролей нет
        </p>
      )}

      {targets !== null && targets.length > 0 && (
        <form className="dialog__form" id={formId} onSubmit={(event) => void handleSubmit(event)}>
          <p className="state__hint">
            {`Скилл «${skill.title}» останется той же строкой: id, дата создания и разделы не меняются. Меняются роль, дата правки и, если нужно, код.`}
          </p>

          <div className="field">
            <label className="field__label" htmlFor={`${formId}-role`}>
              Целевая роль
            </label>
            <select
              className="field__input"
              id={`${formId}-role`}
              value={targetId}
              onChange={(event) => setTargetId(event.target.value)}
              data-testid="skill-move-role"
            >
              <option value="" disabled>
                Выберите роль
              </option>
              {targets.map((item) => (
                <option key={item.id} value={item.id}>
                  {`${item.title} (${item.code})`}
                </option>
              ))}
            </select>
          </div>

          <div className="field field--machine">
            <label className="field__label" htmlFor={`${formId}-code`}>
              Код в целевой роли
            </label>
            <input
              className="field__input"
              id={`${formId}-code`}
              type="text"
              autoComplete="off"
              maxLength={CODE_MAX_LENGTH}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              data-testid="skill-move-code"
            />
            <span className="field__hint">
              Код уникален в пределах роли: если у целевой роли такой скилл уже есть, задайте
              другой код.
            </span>
          </div>
        </form>
      )}

      {errorText !== null && (
        <p className="error" data-testid="skill-move-error" role="alert">
          {errorText}
        </p>
      )}
    </Dialog>
  );
}
