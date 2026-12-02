/**
 * Вкладка «Процесс»: справочник имён тегов отдела и список ступеней конвейера.
 *
 * Экран — редактор одного документа: имена тегов проекта и строки ступеней. Теги и ступени
 * сохраняются **вместе**: ступень ссылается на имена тегов, поэтому половина документа —
 * документ, который никто не проверял. Отсюда одна пара `GET`/`PUT` и одна кнопка
 * «Сохранить» на весь экран.
 *
 * **Тег — имя метки GitHub.** Ступень хранит имена напрямую (`when`, `unless`, `put`,
 * `drop`), справочник `document.tags` задаёт, какие имена можно выбрать. Подписей и ключей
 * у тега нет: сервер отдаёт версию 4, а старые документы приводит к ней на чтении.
 *
 * **Раскладка — из макета `mockups/106`.** Одна строка на ступень: включена, порядок, агент,
 * название с `id` и видом, страж и роль, под ними четыре поля правила в две колонки. Поля
 * правила — мультиселект: чипсы выбранных имён и «+», панель с поиском и галочками.
 *
 * **Своих значений экран не придумывает.** Список стражей и ролей приходит с сервера тем
 * же ответом, что и документ; агенты — отдельной ручкой `GET /api/agents`. Тексты отказов
 * `422` показываются дословно, без переписывания. Порядок ступеней — колонка `priority`:
 * экран сортирует строки по ней, чтобы список совпадал с порядком исполнения.
 *
 * **Сброс к умолчанию не ходит на сервер.** Документ по умолчанию приезжает в `defaults`
 * первого `GET`, кнопка заполняет им форму и оставляет документ «не сохранённым»: пока
 * человек не нажал «Сохранить», отдел работает по прежнему процессу, а `GET` покажет
 * именно сохранённое. Так «Сбросить» — это правка формы, а не тихая запись в реестр.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { listAgents, type Agent } from '../api/agents';
import { ApiError, UNREACHABLE_TEXT } from '../api/http';
import {
  getProcess,
  saveProcess,
  type ProcessDocument,
  type ProcessGuard,
  type ProcessStep,
  type ProcessStepKind,
  type ProcessStepRole,
} from '../api/process';
import { KIND_TITLES, RESOLVER_TITLES } from '../api/processGraph';

type ProcessState =
  | { status: 'loading' }
  | {
      status: 'ready';
      defaults: ProcessDocument;
      roles: string[];
      guards: ProcessGuard[];
      agents: Agent[];
    }
  | { status: 'error'; text: string };

/** Четыре поля правила ступени, которые правятся мультиселектом. */
type PickerField = 'when' | 'unless' | 'put' | 'drop';

/** Подписи полей — дословно из комментария `7347020809`; «взятие» сохранено намеренно. */
const RULE_TITLES: Record<PickerField, string> = {
  when: 'Задача будет взята если',
  unless: 'Задача не будет взята если',
  put: 'Ставит при взятие в работу',
  drop: 'Снимает при взятие в работу',
};

/** Подсказка панели: что означает набор имён в этом поле. */
const RULE_HINTS: Record<PickerField, string> = {
  when: 'Ступень возьмёт тикет со всеми выбранными тегами.',
  unless: 'Ступень не возьмёт тикет, если стоит хотя бы один из этих тегов.',
  put: 'Эти метки появятся у тикета, когда ступень его взяла.',
  drop: 'Эти метки уйдут у тикета, когда ступень его взяла.',
};

/** Сколько чипсов видно в свёрнутом поле; остальные прячутся в «+N». */
const MAX_CHIPS = 2;

/**
 * Сохранённость формы: что показать в строке состояния над списком.
 *
 * `saved` с `revision: null` — отдельное состояние, а не «не сохранено»: `GET` ревизию не
 * отдаёт по контракту, поэтому после перезагрузки страницы про сохранённый документ
 * известно только то, что он сохранён.
 */
type SavedState =
  | { kind: 'defaults' }
  | { kind: 'reset' }
  | { kind: 'dirty' }
  | { kind: 'saved'; revision: number | null };

function savedText(saved: SavedState): string {
  switch (saved.kind) {
    case 'defaults':
      return 'Умолчания, не сохранено';
    case 'reset':
      return 'Заполнено умолчаниями — не сохранено';
    case 'dirty':
      return 'Не сохранено';
    case 'saved':
      return saved.revision === null ? 'Сохранено' : `Сохранено: ревизия ${saved.revision}`;
  }
}

/** Имена, которые стоят хотя бы у одной ступени: такое имя удалить нельзя. */
function usedTags(document: ProcessDocument): Map<string, string[]> {
  const used = new Map<string, string[]>();
  for (const step of document.steps) {
    for (const field of ['when', 'unless', 'put', 'drop'] as PickerField[]) {
      for (const name of step[field]) {
        if (!used.has(name)) {
          used.set(name, []);
        }
        const titles = used.get(name) ?? [];
        if (!titles.includes(step.title)) {
          titles.push(step.title);
          used.set(name, titles);
        }
      }
    }
  }
  return used;
}

function sortSteps(document: ProcessDocument): ProcessDocument {
  return { ...document, steps: [...document.steps].sort((left, right) => left.priority - right.priority) };
}

function withStep(document: ProcessDocument, index: number, patch: Partial<ProcessStep>): ProcessDocument {
  return {
    ...document,
    steps: document.steps.map((step, at) => (at === index ? { ...step, ...patch } : step)),
  };
}

/** Метки в наборе: включение добавляет имя, выключение убирает. */
function toggleTag(names: string[], name: string, on: boolean): string[] {
  return on ? [...names, name] : names.filter((current) => current !== name);
}

/** Мультиселект одного поля правила: чипсы в покое, панель с поиском и галочками. */
function RulePicker({
  field,
  step,
  value,
  tags,
  open,
  query,
  panelId,
  onToggle,
  onQuery,
  onChange,
  onClose,
}: {
  field: PickerField;
  step: ProcessStep;
  value: string[];
  tags: string[];
  open: boolean;
  query: string;
  panelId: string;
  onToggle: () => void;
  onQuery: (value: string) => void;
  onChange: (names: string[]) => void;
  onClose: () => void;
}): JSX.Element {
  const shown = value.slice(0, MAX_CHIPS);
  const rest = value.length - shown.length;
  const needle = query.trim().toLowerCase();
  const filtered = needle === '' ? tags : tags.filter((name) => name.toLowerCase().includes(needle));
  // Контекст для скринридера — скрытым хвостом содержимого, а не `aria-label`: `aria-label`
  // перекрывает видимые чипсы и ломает `label-content-name-mismatch` при двух и более
  // именах. Имя кнопки по-прежнему начинается с видимого текста и дополняется подписью
  // правила, ступенью и полным списком (имена за «+N» иначе не звучат).
  const spoken = `, ${RULE_TITLES[field]}, ступень «${step.title}», значения: ${
    value.length === 0 ? 'нет' : value.join(', ')
  }`;
  // Панель закрывается на кнопку «Готово», Escape и повторный клик по полю. Фокус
  // возвращается на кнопку поля до размонтирования панели, иначе он падает на `body`
  // и следующий Tab начинает обход страницы с начала.
  const triggerRef = useRef<HTMLButtonElement>(null);
  const close = () => {
    triggerRef.current?.focus();
    onClose();
  };

  return (
    <div className="rule">
      <span className="rule__label">{RULE_TITLES[field]}</span>
      <button
        ref={triggerRef}
        className="multi"
        type="button"
        data-testid={`process-step-${field}`}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onToggle}
      >
        {value.length === 0 ? (
          <span className="multi__empty">+ тег</span>
        ) : (
          shown.map((name) => (
            <span className={`tag${field === 'when' ? '' : ` tag--${field}`}`} key={name}>
              {name}
            </span>
          ))
        )}
        {rest > 0 && (
          <span className="tag tag--more" aria-hidden="true">
            +{rest}
          </span>
        )}
        <span className="multi__plus" aria-hidden="true">
          +
        </span>
        <span className="sr-only">{spoken}</span>
      </button>
      {open && (
        <div
          className="pick"
          id={panelId}
          role="dialog"
          aria-label={`Теги поля «${RULE_TITLES[field]}»`}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              close();
            }
          }}
        >
          <input
            className="field__input pick__search"
            type="search"
            placeholder="Поиск тега"
            aria-label="Поиск тега"
            value={query}
            onChange={(event) => onQuery(event.target.value)}
          />
          <ul className="pick__list">
            {filtered.map((name) => (
              <li key={name}>
                <label className="pick__opt">
                  <input
                    type="checkbox"
                    data-testid={`process-step-${field}-${name}`}
                    checked={value.includes(name)}
                    onChange={(event) => onChange(toggleTag(value, name, event.target.checked))}
                  />
                  <span className="pick__name">{name}</span>
                </label>
              </li>
            ))}
            {filtered.length === 0 && <li className="pick__hint">Ничего не найдено.</li>}
          </ul>
          <div className="pick__foot">
            <p className="pick__hint">{RULE_HINTS[field]}</p>
            <button className="btn" type="button" onClick={close}>
              Готово
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Монограмма агента: первая буква подписи, у диспетчера — «Д». */
function agentMark(title: string): string {
  return title.trim().slice(0, 1).toUpperCase() || 'Д';
}

export default function DepartmentProcess({
  departmentId,
  onProcessSaved,
}: {
  departmentId: number;
  /** Сохранение прошло: карта процесса над вкладками пересобирается по новому документу. */
  onProcessSaved?: () => void;
}): JSX.Element {
  const [state, setState] = useState<ProcessState>({ status: 'loading' });
  const [document, setDocument] = useState<ProcessDocument | null>(null);
  const [saved, setSaved] = useState<SavedState>({ kind: 'defaults' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openPicker, setOpenPicker] = useState<{ stepId: string; field: PickerField } | null>(null);
  const [tagQuery, setTagQuery] = useState('');
  const [newTag, setNewTag] = useState('');

  const load = useCallback(async () => {
    setState({ status: 'loading' });
    setError(null);
    try {
      const [body, agents] = await Promise.all([getProcess(departmentId), listAgents()]);
      // Своего процесса нет — форма заполняется умолчаниями: пустой список не даёт
      // человеку ничего, а умолчания — это то, что отдел исполняет прямо сейчас.
      const shown = body.document ?? body.defaults;
      setDocument(shown);
      setState({
        status: 'ready',
        defaults: body.defaults,
        roles: body.roles,
        guards: body.guards,
        agents,
      });
      // Сохранённый документ — «Сохранено», а не «не сохранено»: ревизию `GET` не отдаёт,
      // поэтому номер остаётся неизвестным до первого сохранения.
      setSaved(body.document === null ? { kind: 'defaults' } : { kind: 'saved', revision: null });
    } catch (failure) {
      const text = failure instanceof ApiError ? failure.message : UNREACHABLE_TEXT;
      setState({ status: 'error', text });
    }
  }, [departmentId]);

  useEffect(() => {
    void load();
  }, [load]);

  const edit = (next: ProcessDocument) => {
    setDocument(sortSteps(next));
    setSaved({ kind: 'dirty' });
  };

  const handleSave = async () => {
    if (document === null || saving) {
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const body = await saveProcess(departmentId, document);
      setDocument(sortSteps(body.document));
      setSaved({ kind: 'saved', revision: body.revision > 0 ? body.revision : null });
      onProcessSaved?.();
    } catch (failure) {
      // Отказ висит до следующего сохранения, введённое не сбрасывается.
      setError(failure instanceof ApiError ? failure.message : UNREACHABLE_TEXT);
    } finally {
      setSaving(false);
    }
  };

  const handleReset = () => {
    if (state.status !== 'ready') {
      return;
    }
    setError(null);
    setDocument(sortSteps(state.defaults));
    setSaved({ kind: 'reset' });
  };

  const togglePicker = (stepId: string, field: PickerField) => {
    setTagQuery('');
    setOpenPicker((current) =>
      current !== null && current.stepId === stepId && current.field === field ? null : { stepId, field },
    );
  };

  const addTag = () => {
    if (document === null) {
      return;
    }
    const name = newTag.trim();
    if (name === '') {
      return;
    }
    if (document.tags.includes(name)) {
      setError(`Имена тегов повторяются: «${name}»`);
      return;
    }
    setError(null);
    setNewTag('');
    edit({ ...document, tags: [...document.tags, name] });
  };

  const removeTag = (name: string) => {
    if (document === null) {
      return;
    }
    const titles = usedTags(document).get(name);
    if (titles !== undefined && titles.length > 0) {
      setError(
        `Тег «${name}» стоит в ступенях «${titles.join('», «')}». Уберите его из этих ступеней, чтобы удалить.`,
      );
      return;
    }
    setError(null);
    edit({ ...document, tags: document.tags.filter((current) => current !== name) });
  };

  if (state.status === 'loading') {
    return (
      <section className="card proc" data-testid="department-process" aria-busy="true">
        <div className="card__head">
          <div>
            <h2 className="card__title">Ступени конвейера</h2>
            <p className="card__meta">Загрузка…</p>
          </div>
        </div>
        <div className="proc-skeleton" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
      </section>
    );
  }
  if (state.status === 'error') {
    return (
      <section className="card proc" data-testid="department-process">
        <p className="error proc-error" data-testid="process-error" role="alert">
          {state.text}
        </p>
      </section>
    );
  }
  if (document === null) {
    return <></>;
  }

  const { roles, guards, agents } = state;
  const roleOptions: ProcessStepRole[] = [null, ...roles, 'by-area', 'by-findings'];
  const agentOptions = agents.filter((agent) => agent.code !== 'dsh');
  const used = usedTags(document);
  const unusedCount = document.tags.filter((name) => !used.has(name)).length;

  return (
    <section className="card proc" data-testid="department-process" aria-label="Процесс отдела">
      <div className="card__head">
        <div>
          <h2 className="card__title">Ступени конвейера</h2>
          <p className="card__meta">
            Диспетчер проверяет таблицу раз в 5 минут и берёт первую подходящую ступень. Порядок
            проверки — номер «Порядок», а не порядок строк на экране.
          </p>
        </div>
      </div>

      <p className="proc__legend">
        <b>Задача будет взята если</b> — стоят все эти теги ·{' '}
        <b>Задача не будет взята если</b> — стоит хотя бы один из них ·{' '}
        <b>Ставит при взятие в работу</b> и <b>Снимает при взятие в работу</b> — что меняется у
        тикета, когда ступень его взяла.
      </p>

      {error !== null && (
        <p className="error proc-error" data-testid="process-error" role="alert">
          {error}
        </p>
      )}

      {document.steps.length === 0 && (
        <div className="proc-empty" data-testid="process-empty">
          <p className="proc-empty__title">Ступеней нет</p>
          <p className="proc-empty__hint">
            Диспетчер не возьмёт ни одного тикета, пока в списке пусто. «Сбросить к умолчанию»
            вернёт 13 ступеней.
          </p>
        </div>
      )}

      {document.steps.length > 0 && (
        <ul className="proc-steps">
          {document.steps.map((step, index) => {
            const open = openPicker !== null && openPicker.stepId === step.id ? openPicker.field : null;
            const changeLabels = (field: PickerField, names: string[]) => {
              const patch: Partial<ProcessStep> = {};
              patch[field] = names;
              edit(withStep(document, index, patch));
            };
            const knownAgent =
              step.agent === null || agents.some((agent) => agent.code === step.agent);
            const agent = agents.find((item) => item.code === step.agent);
            const agentTitle = step.agent === null ? 'Диспетчер' : (agent?.title ?? step.agent);
            const agentCode = step.agent ?? 'dsh';
            return (
              <li
                className={!step.enabled ? 'proc-step proc-step--off' : 'proc-step'}
                key={step.id}
                data-testid="process-step-row"
                data-step-id={step.id}
              >
                <label className="proc-step__enabled checkbox">
                  <input
                    type="checkbox"
                    aria-label={`Ступень «${step.title}» включена`}
                    data-testid="process-step-enabled"
                    checked={step.enabled}
                    onChange={(event) =>
                      edit(withStep(document, index, { enabled: event.target.checked }))
                    }
                  />
                </label>

                <span className="proc-step__num">
                  <input
                    type="number"
                    min={1}
                    max={999}
                    aria-label={`Порядок ступени «${step.title}»`}
                    data-testid="process-step-priority"
                    value={step.priority}
                    onChange={(event) =>
                      edit(withStep(document, index, { priority: Number(event.target.value) || 0 }))
                    }
                  />
                </span>

                <label
                  className={`agent${step.agent === null ? ' agent--none' : ''}`}
                  aria-label={`Агент ступени «${step.title}»: ${agentTitle} (${agentCode})`}
                >
                  <span className="agent__mark" aria-hidden="true">
                    {agentMark(agentTitle)}
                  </span>
                  <span className="agent__text">
                    <span className="agent__name">{agentTitle}</span>
                    <span className="agent__code">{agentCode}</span>
                  </span>
                  <select
                    className="agent__select"
                    data-testid="process-step-agent"
                    aria-label={`Агент ступени «${step.title}»`}
                    value={step.agent ?? ''}
                    onChange={(event) =>
                      edit(
                        withStep(document, index, {
                          agent: event.target.value === '' ? null : event.target.value,
                        }),
                      )
                    }
                  >
                    <option value="">Диспетчер (dsh)</option>
                    {agentOptions.map((item) => (
                      <option key={item.code} value={item.code}>
                        {item.title} ({item.code}){item.enabled ? '' : ' — выключен'}
                      </option>
                    ))}
                    {!knownAgent && step.agent !== null && (
                      <option value={step.agent} disabled>
                        {step.agent} — не найден
                      </option>
                    )}
                  </select>
                </label>

                <span className="proc-step__main">
                  <input
                    className="proc-step__title"
                    aria-label={`Название ступени ${step.id}`}
                    data-testid="process-step-title"
                    value={step.title}
                    onChange={(event) => edit(withStep(document, index, { title: event.target.value }))}
                  />
                  <span className="proc-step__meta">
                    <code>{step.id}</code>
                    <span className="dot">·</span>
                    <select
                      className="proc-step__kind"
                      aria-label={`Вид ступени «${step.title}»`}
                      data-testid="process-step-kind"
                      value={step.kind}
                      onChange={(event) =>
                        edit(withStep(document, index, { kind: event.target.value as ProcessStepKind }))
                      }
                    >
                      {(Object.keys(KIND_TITLES) as ProcessStepKind[]).map((kind) => (
                        <option key={kind} value={kind}>
                          {KIND_TITLES[kind]}
                        </option>
                      ))}
                    </select>
                  </span>
                </span>

                <span className="proc-step__extra">
                  <label className="proc-mini">
                    <span>Страж</span>
                    <select
                      aria-label={`Страж ступени «${step.title}»`}
                      data-testid="process-step-guard"
                      value={step.guard ?? ''}
                      onChange={(event) =>
                        edit(
                          withStep(document, index, {
                            guard: event.target.value === '' ? null : event.target.value,
                          }),
                        )
                      }
                    >
                      <option value="">— нет —</option>
                      {guards.map((guard) => (
                        <option key={guard.id} value={guard.id}>
                          {guard.title}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="proc-mini">
                    <span>Роль</span>
                    <select
                      aria-label={`Роль ступени «${step.title}»`}
                      data-testid="process-step-role"
                      value={step.role ?? ''}
                      onChange={(event) =>
                        edit(
                          withStep(document, index, {
                            role: event.target.value === '' ? null : event.target.value,
                          }),
                        )
                      }
                    >
                      {roleOptions.map((role) => (
                        <option key={role ?? 'none'} value={role ?? ''}>
                          {role === null ? '— нет —' : (RESOLVER_TITLES[role] ?? role)}
                        </option>
                      ))}
                    </select>
                  </label>
                </span>

                <div className="proc-rules">
                  {(['when', 'unless', 'put', 'drop'] as PickerField[]).map((field) => (
                    <RulePicker
                      key={field}
                      field={field}
                      step={step}
                      value={step[field]}
                      tags={document.tags}
                      open={open === field}
                      query={open === field ? tagQuery : ''}
                      panelId={`process-picker-${step.id}-${field}`}
                      onToggle={() => togglePicker(step.id, field)}
                      onQuery={setTagQuery}
                      onChange={(names) => changeLabels(field, names)}
                      onClose={() => setOpenPicker(null)}
                    />
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <section className="proc-tags" data-testid="process-tags">
        <div className="proc-tags__head">
          <h3 className="proc-tags__title">Теги проекта</h3>
          <span className="proc-tags__count">
            {document.tags.length} имён · {unusedCount === 0 ? 'все используются' : `${unusedCount} не используется`}
          </span>
        </div>
        <p className="proc-tags__note proc-tags__note--hint">
          Имя — это метка на GitHub. Тег, который стоит хотя бы в одной ступени, удалить нельзя.
        </p>
        <div className="proc-tags__list">
          {document.tags.map((name) => (
            <span
              className={used.has(name) ? 'tag-edit' : 'tag-edit tag-edit--unused'}
              key={name}
              data-testid="process-tag-row"
            >
              <span data-testid="process-tag-name">{name}</span>
              <button
                className="tag-edit__x"
                type="button"
                aria-label={`Удалить тег ${name}`}
                data-testid="process-tag-remove"
                onClick={() => removeTag(name)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
        <div className="proc-tags__add">
          <label className="field" htmlFor="process-tag-new">
            <span className="field__label">Новое имя тега</span>
            <input
              className="field__input"
              id="process-tag-new"
              data-testid="process-tag-input"
              placeholder="например, needs-triage"
              aria-label="Новое имя тега"
              value={newTag}
              onChange={(event) => setNewTag(event.target.value)}
            />
          </label>
          <button className="btn" type="button" data-testid="process-tag-add" onClick={addTag}>
            Добавить тег
          </button>
        </div>
      </section>

      <div className="form-foot">
        <p className="form-foot__note">
          Сохранение сразу пересобирает документ реестра: диспетчер увидит новую таблицу при
          следующей синхронизации, в пределах 5 минут.
        </p>
        <div className="form-actions">
          <p className="proc-saved" data-testid="process-saved" aria-live="polite">
            {savedText(saved)}
          </p>
          <button
            className="btn"
            type="button"
            data-testid="process-reset"
            onClick={handleReset}
            disabled={saving}
          >
            Сбросить к умолчанию
          </button>
          <button
            className="btn btn--dark"
            type="button"
            data-testid="process-save"
            onClick={() => void handleSave()}
            disabled={saving}
          >
            {saving ? 'Сохраняю…' : 'Сохранить'}
          </button>
        </div>
      </div>
    </section>
  );
}
