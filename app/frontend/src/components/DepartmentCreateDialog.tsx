/**
 * Окно создания отдела: встроенный вид из справочника или свой отдел.
 *
 * Встроенный вид (`development`, `marketing`) задаёт и имя отдела, и набор блоков
 * страницы: справочник читается с сервера (`GET /api/department-kinds`), кодов и
 * названий фронт не зашивает. Вариант «Свой отдел» показывает поле названия и чекбоксы
 * блоков: название станет именем отдела и названием вида, а выбранные блоки —
 * страницей отдела. Набор блоков фиксируется при создании, поэтому о последствии
 * предупреждает тихая полоса до нажатия «Создать».
 *
 * Пустое тело, оба режима сразу, пустой или неизвестный набор блоков и длинное название
 * отказывает сервер — его тексты рисуются дословно. Своя проверка здесь одна и ради
 * удобства: «Создать» неактивна без названия или хотя бы одного блока.
 *
 * Отказ относится к выбору, а не к отдельному варианту, поэтому радиогруппа помечается
 * `aria-invalid`, а поле названия — тоже при любом отказе. Пока справочник не ответил,
 * встроенный вид не выбрать и «Создать» для него неактивна; «Свой отдел» от справочника
 * не зависит — его поля доступны и при отказе `GET /api/department-kinds`. «Отмена»
 * работает всегда — окно должно закрываться.
 */

import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';

import { ApiError, UNREACHABLE_TEXT } from '../api/http';
import {
  createDepartment,
  listDepartmentKinds,
  type CustomFieldKey,
  type DepartmentKind,
} from '../api/departments';
import Dialog from './Dialog';

/**
 * Пояснение под вариантом выбора: что именно даёт вид. Это формулировка фронта, а не
 * контракт, поэтому для кода, которого здесь нет (третий вид из новой ревизии), варианта
 * не ломаем — пояснения просто не будет.
 */
const KIND_NOTES: Record<string, string> = {
  development:
    'Время работы, роли, шесть адресов отдела, лимит возврата и уведомления',
  marketing: 'Репозиторий, ветка и два рабочих пространства',
};

/** Пояснение встроенного вида, который не попал в `KIND_NOTES`. */
const CUSTOM_KIND_NOTE = 'Название и набор блоков страницы';

/** Код варианта «Свой отдел» в радиогруппе: не вид, а режим формы. */
const CUSTOM_MODE = 'custom';

/**
 * Блоки страницы для своего отдела: подпись, ключ контракта и суффикс `data-testid`.
 * Порядок — контрактный (`KNOWN_FIELD_KEYS` на сервере): фронт его не сортирует и
 * отправляет набор в этом же порядке.
 */
const CUSTOM_FIELD_OPTIONS: readonly {
  key: CustomFieldKey;
  label: string;
  testId: string;
}[] = [
  { key: 'enabled', label: 'Работа отдела включена', testId: 'enabled' },
  { key: 'schedule', label: 'Время работы', testId: 'schedule' },
  { key: 'roles', label: 'Роли', testId: 'roles' },
  { key: 'repo_path', label: 'Путь репозитория', testId: 'repo' },
  { key: 'base_branch', label: 'Базовая ветка', testId: 'base' },
  { key: 'workspace', label: 'Рабочее пространство отдела', testId: 'workspace' },
  {
    key: 'human_workspace',
    label: 'Рабочее пространство человека',
    testId: 'human-workspace',
  },
  {
    key: 'artifacts_dir',
    label: 'Директория для сохранения документов',
    testId: 'artifacts',
  },
  { key: 'compose_project', label: 'Название проекта в Docker', testId: 'compose' },
  { key: 'max_rework', label: 'Лимит возврата задачи', testId: 'max-rework' },
  { key: 'notifications', label: 'Уведомления', testId: 'notifications' },
];

/**
 * Секции страницы, по которым разложены блоки: те же три секции, что на странице отдела.
 * Порядок групп и ключей внутри них — контрактный, как в `CUSTOM_FIELD_OPTIONS`; сами
 * варианты рисуются из него, поэтому подпись или `data-testid` здесь не дублируются.
 */
const CUSTOM_FIELD_GROUPS: readonly {
  id: string;
  title: string;
  keys: readonly CustomFieldKey[];
}[] = [
  { id: 'shift', title: 'Смена', keys: ['enabled', 'schedule', 'roles'] },
  {
    id: 'where',
    title: 'Где работает отдел',
    keys: [
      'repo_path',
      'base_branch',
      'workspace',
      'human_workspace',
      'artifacts_dir',
      'compose_project',
    ],
  },
  {
    id: 'feedback',
    title: 'Возврат и уведомления',
    keys: ['max_rework', 'notifications'],
  },
];

/** Блоки, отмеченные по умолчанию у своего отдела: смена и её часы. */
const DEFAULT_CUSTOM_FIELDS: CustomFieldKey[] = ['enabled', 'schedule'];

/** Состояние справочника видов: он либо грузится, либо прочитан, либо отказал. */
type KindsState =
  | { status: 'loading' }
  | { status: 'ready'; kinds: DepartmentKind[] }
  | { status: 'error'; errorText: string };

/**
 * Выбранный режим формы: встроенный вид по `id` или свой отдел. `null` — ещё ничего не
 * выбрано, «Создать» неактивна.
 */
type Mode = { type: 'kind'; id: number } | { type: 'custom' } | null;

type DepartmentCreateDialogProps = {
  /** Проект, в котором создаётся отдел: путь ручки вложен в него. */
  projectId: number;
  onClose: () => void;
  /** Успешное создание: окно закрывается, список отделов перечитывается с сервера. */
  onSaved: () => void;
};

export default function DepartmentCreateDialog({
  projectId,
  onClose,
  onSaved,
}: DepartmentCreateDialogProps): JSX.Element {
  const formId = useId();
  const textId = useId();
  const titleInputId = useId();
  const kindsLabelId = useId();
  const blocksLabelId = useId();
  const [kinds, setKinds] = useState<KindsState>({ status: 'loading' });
  const [mode, setMode] = useState<Mode>(null);
  const [customTitle, setCustomTitle] = useState('');
  const [selectedFields, setSelectedFields] =
    useState<CustomFieldKey[]>(DEFAULT_CUSTOM_FIELDS);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  /** Справочник читается заново по «Повторить»: отказ не запоминается навсегда. */
  const loadKinds = useCallback(async (): Promise<void> => {
    setKinds({ status: 'loading' });
    try {
      const loaded = await listDepartmentKinds();
      setKinds({ status: 'ready', kinds: loaded });
    } catch (error) {
      setKinds({
        status: 'error',
        errorText: error instanceof ApiError ? error.message : UNREACHABLE_TEXT,
      });
    }
  }, []);

  useEffect(() => {
    void loadKinds();
  }, [loadKinds]);

  /** Отметить или снять блок; порядок остаётся контрактным (`CUSTOM_FIELD_OPTIONS`). */
  function toggleField(key: CustomFieldKey, checked: boolean): void {
    setSelectedFields((current) => {
      const chosen = new Set(current);
      if (checked) {
        chosen.add(key);
      } else {
        chosen.delete(key);
      }
      return CUSTOM_FIELD_OPTIONS.filter((option) => chosen.has(option.key)).map(
        (option) => option.key,
      );
    });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || mode === null) {
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
      if (mode.type === 'kind') {
        await createDepartment(projectId, { kind_id: mode.id });
      } else {
        await createDepartment(projectId, {
          title: customTitle.trim(),
          fields: selectedFields,
        });
      }
      onSaved();
    } catch (error) {
      setErrorText(error instanceof ApiError ? error.message : UNREACHABLE_TEXT);
    } finally {
      setBusy(false);
    }
  }

  const isCustom = mode?.type === 'custom';
  const customReady = isCustom && customTitle.trim() !== '' && selectedFields.length > 0;
  // «Свой отдел» не требует готового справочника: его заявка его не читает. Встроенный
  // вид без справочника выбрать нельзя, поэтому для него готовность обязательна.
  const canSubmit =
    mode !== null &&
    !busy &&
    (mode.type === 'custom' ? customReady : kinds.status === 'ready');

  return (
    <Dialog
      testId="department-create-dialog"
      title="Новый отдел"
      describedBy={textId}
      onClose={onClose}
      busy={busy}
      actions={
        <>
          <button
            className="btn"
            type="button"
            data-testid="department-create-cancel"
            onClick={onClose}
            disabled={busy}
          >
            Отмена
          </button>
          <button
            className="btn btn--dark"
            type="submit"
            form={formId}
            data-testid="department-create-submit"
            disabled={!canSubmit}
          >
            {busy ? 'Создаю…' : 'Создать'}
          </button>
        </>
      }
    >
      <form className="dialog__form" id={formId} onSubmit={(event) => void handleSubmit(event)}>
        <p className="dialog__text" id={textId}>
          Отдел заводится видом из справочника или своим набором блоков. Название отдела
          станет названием вида.
        </p>

        <div className="field">
          <span className="field__label" id={kindsLabelId}>
            Вид отдела
          </span>

          {kinds.status === 'loading' && (
            <p className="state__line" aria-live="polite">
              Загрузка видов…
            </p>
          )}

          {kinds.status === 'error' && (
            <div className="state__error">
              <p className="error" data-testid="department-create-kinds-error" role="alert">
                {kinds.errorText}
              </p>
              <button
                className="btn"
                type="button"
                data-testid="department-create-kinds-retry"
                onClick={() => void loadKinds()}
              >
                Повторить
              </button>
            </div>
          )}

          {/* «Свой отдел» не зависит от справочника: сервер принимает `{title, fields}`
              и без него, поэтому вариант и его поля рисуются при любом состоянии. */}
          <div
            className="kind-options"
            role="radiogroup"
            aria-labelledby={kindsLabelId}
            aria-invalid={errorText !== null}
          >
            {kinds.status === 'ready' &&
              kinds.kinds.map((kind) => {
                const selected = mode?.type === 'kind' && mode.id === kind.id;
                const note = KIND_NOTES[kind.code];
                return (
                  <label
                    key={kind.id}
                    className={selected ? 'kind-option kind-option--selected' : 'kind-option'}
                  >
                    <input
                      type="radio"
                      name={formId}
                      value={kind.id}
                      checked={selected}
                      data-testid={`department-create-kind-${kind.code}`}
                      onChange={() => {
                        setMode({ type: 'kind', id: kind.id });
                        setErrorText(null);
                      }}
                    />
                    <span className="kind-option__title">{kind.title}</span>
                    {note !== undefined && <span className="kind-option__note">{note}</span>}
                  </label>
                );
              })}

            <label className={isCustom ? 'kind-option kind-option--selected' : 'kind-option'}>
              <input
                type="radio"
                name={formId}
                value={CUSTOM_MODE}
                checked={isCustom}
                data-testid="department-create-kind-custom"
                onChange={() => {
                  setMode({ type: 'custom' });
                  setErrorText(null);
                }}
              />
              <span className="kind-option__title">Свой отдел</span>
              <span className="kind-option__note">{CUSTOM_KIND_NOTE}</span>
            </label>
          </div>
        </div>

        {isCustom && (
          <>
            <div className="field">
              <label className="field__label" htmlFor={titleInputId}>
                Название отдела
              </label>
              <input
                className="field__input"
                id={titleInputId}
                type="text"
                value={customTitle}
                placeholder="Например, Технические писатели"
                data-testid="department-create-custom-title"
                aria-invalid={errorText !== null}
                onChange={(event) => setCustomTitle(event.target.value)}
              />
              <p className="field__hint">До 100 символов. Так же будет называться вид отдела.</p>
            </div>

            <div className="field">
              <div className="block-options__head">
                <p className="block-options__title" id={blocksLabelId}>
                  Блоки страницы
                </p>
                <span className="chip" data-testid="department-create-field-count">
                  {selectedFields.length} из {CUSTOM_FIELD_OPTIONS.length}
                </span>
              </div>
              {CUSTOM_FIELD_GROUPS.map((group) => (
                <div
                  className="block-options__group"
                  role="group"
                  aria-labelledby={`${blocksLabelId}-${group.id}`}
                  key={group.id}
                >
                  <p className="block-options__group-title" id={`${blocksLabelId}-${group.id}`}>
                    {group.title}
                  </p>
                  <div className="block-options">
                    {CUSTOM_FIELD_OPTIONS.filter((option) =>
                      group.keys.includes(option.key),
                    ).map((option) => (
                      <label className="checkbox" key={option.key}>
                        <input
                          type="checkbox"
                          checked={selectedFields.includes(option.key)}
                          data-testid={`department-create-field-${option.testId}`}
                          onChange={(event) => toggleField(option.key, event.target.checked)}
                        />
                        <span>{option.label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            <p className="freeze-note">
              Набор блоков фиксируется при создании: добавить или убрать блок позже нельзя —
              только удалить отдел и завести заново.
            </p>
          </>
        )}

        {errorText !== null && (
          <p className="error" data-testid="department-create-error" role="alert">
            {errorText}
          </p>
        )}
      </form>
    </Dialog>
  );
}
