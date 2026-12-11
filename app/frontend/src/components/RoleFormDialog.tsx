/**
 * Одно окно на создание и правку роли (`mode`).
 *
 * Код роли вводится только при создании: это имя каталога пресета DSH, и после сохранения
 * он не меняется — при правке поле показано, но изменить его нельзя, а в тело `PATCH`
 * `code` не попадает вовсе (сервер отвечает на него отказом «Код роли не меняется»).
 *
 * Экран отправляет только тело запроса; текст отказа рисуется дословно из `detail`, своих
 * формулировок здесь нет. Пока запрос в полёте, кнопки неактивны и окно не закрывается.
 * Пределы длины полей стоят на самих полях (`maxLength`): сервер отказывает тем же
 * пределом `422`-м, но длинный текст человек обычно видит, уже отправив форму.
 */

import { useId, useState, type FormEvent } from 'react';

import { ApiError, UNREACHABLE_TEXT } from '../api/http';
import {
  createRole,
  updateRole,
  type Role,
  type RoleMode,
  type RolePermission,
} from '../api/roles';
import Dialog from './Dialog';

/** Пределы полей роли — те же, что у валидаторов `app/api/roles.py`. */
const CODE_MAX_LENGTH = 50;
const TITLE_MAX_LENGTH = 100;
const DESCRIPTION_MAX_LENGTH = 2000;
const PROMPT_MAX_LENGTH = 20000;
const STEPS_MIN = 1;
const STEPS_MAX = 1000;

/** Режимы агента: подписи для человека, значения — как в файле агента. */
const MODES: { value: RoleMode; label: string }[] = [
  { value: 'subagent', label: 'subagent — только дочерняя сессия' },
  { value: 'primary', label: 'primary — отдельная сессия' },
  { value: 'all', label: 'all — и сессия, и дочерняя' },
];

/** Новая строка прав: безопасный старт — запретить всё, человек сузит сам. */
const NEW_PERMISSION: RolePermission = { action: 'edit', resource: '*', effect: 'deny' };

type RoleFormDialogProps = {
  mode: 'create' | 'edit';
  /** Текущие значения при правке. */
  role?: Role;
  onClose: () => void;
  /** Успешное сохранение: окно закрывается, вызывающая сторона обновляет данные. */
  onSaved: (role: Role) => void;
};

/** Поле, к которому относится текст отказа — нужно только для `aria-invalid`. */
type InvalidField = 'code' | 'title' | 'description' | 'prompt' | 'steps' | 'mode' | 'permissions' | null;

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
  if (lower.includes('промт')) {
    return 'prompt';
  }
  if (lower.includes('шаг')) {
    return 'steps';
  }
  if (lower.includes('режим')) {
    return 'mode';
  }
  if (lower.includes('прав')) {
    return 'permissions';
  }
  return null;
}

export default function RoleFormDialog({
  mode,
  role,
  onClose,
  onSaved,
}: RoleFormDialogProps): JSX.Element {
  const formId = useId();
  const editing = mode === 'edit' && role !== undefined;
  const [code, setCode] = useState(role?.code ?? '');
  const [title, setTitle] = useState(role?.title ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [prompt, setPrompt] = useState(role?.prompt ?? '');
  const [steps, setSteps] = useState(String(role?.steps ?? 120));
  const [agentMode, setAgentMode] = useState<RoleMode>(role?.mode ?? 'subagent');
  const [permissions, setPermissions] = useState<RolePermission[]>(role?.permissions ?? []);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const invalidField = errorText === null ? null : invalidFieldFor(errorText);

  function changePermission(index: number, patch: Partial<RolePermission>): void {
    setPermissions((current) =>
      current.map((permission, position) =>
        position === index ? { ...permission, ...patch } : permission,
      ),
    );
  }

  function removePermission(index: number): void {
    setPermissions((current) => current.filter((_, position) => position !== index));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) {
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
      const body = {
        title,
        description,
        prompt,
        permissions,
        steps: Number(steps),
        mode: agentMode,
      };
      const saved =
        editing && role !== undefined
          ? await updateRole(role.id, body)
          : await createRole({ code, ...body });
      onSaved(saved);
    } catch (error) {
      setErrorText(error instanceof ApiError ? error.message : UNREACHABLE_TEXT);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      testId="role-form"
      title={editing ? 'Изменить роль' : 'Новая роль'}
      onClose={onClose}
      busy={busy}
      actions={
        <>
          <button
            className="btn"
            type="button"
            data-testid="role-form-cancel"
            onClick={onClose}
            disabled={busy}
          >
            Отмена
          </button>
          <button
            className="btn btn--dark"
            type="submit"
            form={formId}
            data-testid="role-form-submit"
            disabled={busy}
          >
            {busy ? 'Сохраняю…' : 'Сохранить'}
          </button>
        </>
      }
    >
      <form className="dialog__form" id={formId} onSubmit={(event) => void handleSubmit(event)}>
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
            readOnly={editing}
            aria-invalid={invalidField === 'code'}
            onChange={(event) => setCode(event.target.value)}
            data-testid="role-form-code"
          />
          <span className="field__hint">
            {editing
              ? 'Код не меняется: это имя каталога пресета DSH.'
              : 'Латиница, цифры и дефис. Код станет именем каталога пресета DSH и не изменится.'}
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
            data-testid="role-form-title"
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
            data-testid="role-form-description"
          />
          <span className="field__hint">Описание попадает в «preset.yml» роли.</span>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={`${formId}-prompt`}>
            Промт агента
          </label>
          <textarea
            className="field__textarea field__textarea--agent"
            id={`${formId}-prompt`}
            rows={8}
            maxLength={PROMPT_MAX_LENGTH}
            value={prompt}
            aria-invalid={invalidField === 'prompt'}
            onChange={(event) => setPrompt(event.target.value)}
            data-testid="role-form-prompt"
          />
          <span className="field__hint">
            Markdown-тело агента: роль, границы, порядок работы. Уезжает после frontmatter в
            файл агента. Пустое поле допустимо, но агент останется без инструкций.
          </span>
        </div>

        <div className="role-agent-row">
          <div className="field">
            <label className="field__label" htmlFor={`${formId}-steps`}>
              Шагов
            </label>
            <input
              className="field__input"
              id={`${formId}-steps`}
              type="number"
              inputMode="numeric"
              min={STEPS_MIN}
              max={STEPS_MAX}
              value={steps}
              aria-invalid={invalidField === 'steps'}
              onChange={(event) => setSteps(event.target.value)}
              data-testid="role-form-steps"
            />
            <span className="field__hint">Предел шагов агента в одном запуске, 1–1000.</span>
          </div>

          <div className="field">
            <label className="field__label" htmlFor={`${formId}-mode`}>
              Режим
            </label>
            <select
              className="field__input"
              id={`${formId}-mode`}
              value={agentMode}
              aria-invalid={invalidField === 'mode'}
              onChange={(event) => setAgentMode(event.target.value as RoleMode)}
              data-testid="role-form-mode"
            >
              {MODES.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="field" data-testid="role-form-permissions">
          <span className="field__label">Права агента</span>
          <p className="field__hint">
            Порядок важен: срабатывает первое совпавшее правило. Пустой список — прав нет.
          </p>
          {permissions.length > 0 && (
            <ul className="perm-list">
              {permissions.map((permission, index) => (
                <li className="perm-row" data-testid="role-form-permission" key={index}>
                  <input
                    className="field__input"
                    type="text"
                    autoComplete="off"
                    value={permission.action}
                    aria-label={`Действие права ${index + 1}`}
                    aria-invalid={invalidField === 'permissions'}
                    onChange={(event) => changePermission(index, { action: event.target.value })}
                    data-testid="role-form-permission-action"
                  />
                  <input
                    className="field__input"
                    type="text"
                    autoComplete="off"
                    value={permission.resource}
                    aria-label={`Ресурс права ${index + 1}`}
                    onChange={(event) => changePermission(index, { resource: event.target.value })}
                    data-testid="role-form-permission-resource"
                  />
                  <select
                    className="field__input"
                    value={permission.effect}
                    aria-label={`Эффект права ${index + 1}`}
                    onChange={(event) =>
                      changePermission(index, { effect: event.target.value as RolePermission['effect'] })
                    }
                    data-testid="role-form-permission-effect"
                  >
                    <option value="allow">allow</option>
                    <option value="deny">deny</option>
                  </select>
                  <button
                    className="btn"
                    type="button"
                    onClick={() => removePermission(index)}
                    data-testid="role-form-permission-remove"
                  >
                    Удалить
                  </button>
                </li>
              ))}
            </ul>
          )}
          <button
            className="btn"
            type="button"
            onClick={() => setPermissions((current) => [...current, { ...NEW_PERMISSION }])}
            data-testid="role-form-permission-add"
          >
            Добавить право
          </button>
        </div>
      </form>

      {errorText !== null && (
        <p className="error" data-testid="role-form-error" role="alert">
          {errorText}
        </p>
      )}
    </Dialog>
  );
}
