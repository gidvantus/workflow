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
import { listModels, type Model } from '../api/models';
import {
  getProcess,
  saveProcess,
  type ProcessDocument,
  type ProcessGuard,
  type ProcessOutcome,
  type ProcessStep,
  type ProcessStepKind,
  type ProcessStepRole,
} from '../api/process';
import { KIND_TITLES, RESOLVER_TITLES } from '../api/processGraph';
import Dialog from './Dialog';
import StepWizardDialog from './StepWizardDialog';
import { insertStep, removeStep, type InsertStepInput } from './processSteps';
import { OUTCOME_DROP_HINT, OUTCOME_PUT_HINT } from './processRuleTexts';

type ProcessState =
  | { status: 'loading' }
  | {
      status: 'ready';
      defaults: ProcessDocument;
      roles: string[];
      guards: ProcessGuard[];
      agents: Agent[];
      models: Model[];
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
    const fields = [
      ...(['when', 'unless', 'put', 'drop'] as PickerField[]).flatMap((field) => step[field]),
      ...step.outcomes.flatMap((outcome) => [...outcome.put, ...outcome.drop]),
    ];
    for (const name of fields) {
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
  return used;
}

/** Что исход делает с метками одной строкой: `ready-for-test` или `снимает in-progress`. */
function outcomeSummary(outcome: ProcessOutcome): string {
  const parts: string[] = [];
  if (outcome.put.length > 0) {
    parts.push(outcome.put.join(', '));
  }
  if (outcome.drop.length > 0) {
    parts.push(`снимает ${outcome.drop.join(', ')}`);
  }
  return parts.length === 0 ? '—' : parts.join('; ');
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
export function toggleTag(names: string[], name: string, on: boolean): string[] {
  return on ? [...names, name] : names.filter((current) => current !== name);
}

/** Мультиселект одного поля правила: чипсы в покое, панель с поиском и галочками. */
export function RulePicker({
  field,
  step,
  value,
  tags,
  open,
  query,
  panelId,
  title,
  hint,
  testId,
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
  /** Подпись поля: у исходов она своя, у правила берётся из `RULE_TITLES`. */
  title?: string;
  /** Подсказка панели: у исходов «после работы», у правила — «при взятии». */
  hint?: string;
  /** Префикс `data-testid`: у правила `process-step-<field>`, у исхода свой. */
  testId?: string;
  onToggle: () => void;
  onQuery: (value: string) => void;
  onChange: (names: string[]) => void;
  onClose: () => void;
}): JSX.Element {
  const label = title ?? RULE_TITLES[field];
  const panelHint = hint ?? RULE_HINTS[field];
  const baseId = testId ?? `process-step-${field}`;
  const shown = value.slice(0, MAX_CHIPS);
  const rest = value.length - shown.length;
  const needle = query.trim().toLowerCase();
  const filtered = needle === '' ? tags : tags.filter((name) => name.toLowerCase().includes(needle));
  // Контекст для скринридера — скрытым хвостом содержимого, а не `aria-label`: `aria-label`
  // перекрывает видимые чипсы и ломает `label-content-name-mismatch` при двух и более
  // именах. Имя кнопки по-прежнему начинается с видимого текста и дополняется подписью
  // правила, ступенью и полным списком (имена за «+N» иначе не звучат).
  const spoken = `, ${label}, ступень «${step.title}», значения: ${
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
      <span className="rule__label">{label}</span>
      <button
        ref={triggerRef}
        className="multi"
        type="button"
        data-testid={baseId}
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
          aria-label={`Теги поля «${label}»`}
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
                    data-testid={`${baseId}-${name}`}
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
            <p className="pick__hint">{panelHint}</p>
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
  /** Открытый пикер: ключ `rule:<stepId>:<field>` или `outcome:<stepId>:<index>:<put|drop>`. */
  const [openPicker, setOpenPicker] = useState<string | null>(null);
  /** Ступень, у которой раскрыт блок исходов. */
  const [openOutcomes, setOpenOutcomes] = useState<string | null>(null);
  const [tagQuery, setTagQuery] = useState('');
  const [newTag, setNewTag] = useState('');
  /** Открыт мастер новой ступени. */
  const [wizardOpen, setWizardOpen] = useState(false);
  /** Ступень, для которой открыто подтверждение удаления. */
  const [removeTargetId, setRemoveTargetId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setState({ status: 'loading' });
    setError(null);
    try {
      const [body, agents, models] = await Promise.all([
        getProcess(departmentId),
        listAgents(),
        listModels(),
      ]);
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
        models,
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
      // Отказ сохранения — документ не сохранён: статус «Не сохранено», введённое не сбрасывается.
      setSaved({ kind: 'dirty' });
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

  /**
   * Вставка из мастера: документ собирается в браузере, на сервер уйдёт только по
   * «Сохранить». Отказ (нет порядка) мастер показывает сам, не закрываясь.
   */
  const handleAddStep = (input: InsertStepInput) => {
    if (document === null) {
      return;
    }
    const result = insertStep(document, input);
    if (!result.ok) {
      return;
    }
    edit(result.document);
    setWizardOpen(false);
  };

  const removeTarget =
    removeTargetId === null
      ? null
      : (document?.steps.find((step) => step.id === removeTargetId) ?? null);

  const confirmRemoveStep = () => {
    if (document === null || removeTargetId === null) {
      return;
    }
    edit(removeStep(document, removeTargetId));
    setRemoveTargetId(null);
  };

  const togglePicker = (key: string) => {
    setTagQuery('');
    setOpenPicker((current) => (current === key ? null : key));
  };

  const toggleOutcomes = (stepId: string) => {
    setOpenPicker(null);
    setOpenOutcomes((current) => (current === stepId ? null : stepId));
  };

  const setOutcomes = (stepIndex: number, outcomes: ProcessOutcome[]) => {
    if (document === null) {
      return;
    }
    edit(withStep(document, stepIndex, { outcomes }));
  };

  const updateOutcome = (
    stepIndex: number,
    outcomeIndex: number,
    patch: Partial<ProcessOutcome>,
  ) => {
    if (document === null) {
      return;
    }
    const step = document.steps[stepIndex];
    if (step === undefined) {
      return;
    }
    setOutcomes(
      stepIndex,
      step.outcomes.map((outcome, index) =>
        index === outcomeIndex ? { ...outcome, ...patch } : outcome,
      ),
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

  const { roles, guards, agents, models } = state;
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
            Диспетчер не возьмёт ни одного тикета, пока в списке пусто. Начните с первой — мастер
            спросит, кто её выполняет и по каким меткам. «Сбросить к умолчанию» вернёт 13 ступеней.
          </p>
          <button
            className="proc-add proc-empty__add"
            type="button"
            data-testid="process-step-add"
            onClick={() => setWizardOpen(true)}
          >
            <span className="proc-add__plus" aria-hidden="true">
              +
            </span>
            Добавить ступень
          </button>
        </div>
      )}

      {document.steps.length > 0 && (
        <ul className="proc-steps">
          {document.steps.map((step, index) => {
            const ruleOpen = (field: PickerField) => openPicker === `rule:${step.id}:${field}`;
            const changeLabels = (field: PickerField, names: string[]) => {
              const patch: Partial<ProcessStep> = {};
              patch[field] = names;
              edit(withStep(document, index, patch));
            };
            const outcomesOpen = openOutcomes === step.id;
            const outcomeKey = (outcomeIndex: number, field: 'put' | 'drop') =>
              `outcome:${step.id}:${outcomeIndex}:${field}`;
            const knownAgent =
              step.agent === null || agents.some((agent) => agent.code === step.agent);
            const agent = agents.find((item) => item.code === step.agent);
            const dispatcher = agents.find((item) => item.code === 'dsh');
            const agentColor = (step.agent === null ? dispatcher?.color : agent?.color) ?? 'slate';
            const agentTitle = step.agent === null ? 'Диспетчер' : (agent?.title ?? step.agent);
            const agentCode = step.agent ?? 'dsh';
            // Среда ступени: `null`/`dsh` — диспетчер DSH, иначе среда агента. Ступень
            // выбирает только модели своей среды; сохранённое чужое значение показывается
            // неактивной опцией «не подходит среде».
            const stepRuntime =
              step.agent === null || step.agent === 'dsh'
                ? 'dsh'
                : (agent?.runtime ?? 'dsh');
            const compatibleModels = models.filter((model) => model.runtime === stepRuntime);
            const savedModel =
              step.model === null ? null : (models.find((model) => model.name === step.model) ?? null);
            const savedModelMissing = step.model !== null && savedModel === null;
            const savedModelOtherRuntime =
              savedModel !== null && savedModel.runtime !== stepRuntime;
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
                  className={`agent agent-color--${agentColor}${
                    step.agent === null ? ' agent--none' : ''
                  }`}
                  aria-label={`Агент ступени «${step.title}»: ${agentTitle} (${agentCode})`}
                  data-agent-color={agentColor}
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
                  <label className="proc-step__model">
                    <span>Модель</span>
                    <select
                      data-testid="process-step-model"
                      aria-label={`Модель ступени «${step.title}»`}
                      value={step.model ?? ''}
                      onChange={(event) =>
                        edit(
                          withStep(document, index, {
                            model: event.target.value === '' ? null : event.target.value,
                          }),
                        )
                      }
                    >
                      <option value="" data-testid="process-step-model-none">
                        — по умолчанию —
                      </option>
                      {compatibleModels.map((model) => (
                        <option key={model.id} value={model.name}>
                          {model.title === model.name
                            ? model.name
                            : `${model.title} — ${model.name}`}
                        </option>
                      ))}
                      {savedModelMissing && step.model !== null && (
                        <option value={step.model} disabled>
                          {`${step.model} — нет в справочнике`}
                        </option>
                      )}
                      {savedModelOtherRuntime && step.model !== null && (
                        <option value={step.model} disabled>
                          {`${step.model} — не подходит среде`}
                        </option>
                      )}
                    </select>
                  </label>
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

                <button
                  className="icon-btn proc-step__remove"
                  type="button"
                  aria-label={`Удалить ступень «${step.title}»`}
                  data-testid="process-step-remove"
                  onClick={() => setRemoveTargetId(step.id)}
                >
                  ×
                </button>

                <div className="proc-rules">
                  {(['when', 'unless', 'put', 'drop'] as PickerField[]).map((field) => (
                    <RulePicker
                      key={field}
                      field={field}
                      step={step}
                      value={step[field]}
                      tags={document.tags}
                      open={ruleOpen(field)}
                      query={ruleOpen(field) ? tagQuery : ''}
                      panelId={`process-picker-${step.id}-${field}`}
                      onToggle={() => togglePicker(`rule:${step.id}:${field}`)}
                      onQuery={setTagQuery}
                      onChange={(names) => changeLabels(field, names)}
                      onClose={() => setOpenPicker(null)}
                    />
                  ))}
                </div>

                <div className="proc-outcomes">
                  <button
                    className="proc-outcomes__summary"
                    type="button"
                    data-testid="process-step-outcomes"
                    aria-expanded={outcomesOpen}
                    aria-controls={`process-outcomes-${step.id}`}
                    onClick={() => toggleOutcomes(step.id)}
                  >
                    <span className="proc-outcomes__label">Исходы</span>
                    {step.outcomes.length === 0 ? (
                      <span
                        className="proc-outcomes__empty"
                        aria-label="Исходов нет: после работы метки по роли"
                      >
                        — <span aria-hidden="true">по роли</span>
                      </span>
                    ) : (
                      <span className="proc-outcomes__list">
                        {step.outcomes.map((outcome, outcomeIndex) => (
                          <span className="proc-outcomes__item" key={outcomeIndex}>
                            {outcome.title.trim() === '' ? '—' : outcome.title} →{' '}
                            {outcomeSummary(outcome)}
                          </span>
                        ))}
                      </span>
                    )}
                  </button>

                  {outcomesOpen && (
                    <div
                      className="proc-outcomes__editor"
                      id={`process-outcomes-${step.id}`}
                      data-testid="process-step-outcomes-editor"
                    >
                      <p className="proc-outcomes__hint">
                        Агент выбирает исход по своему вердикту. Что сделать с метками после
                        работы; пусто — не менять.
                      </p>
                      <p className="proc-outcomes__hint">
                        У ступени без агента исходы только декларация: их применяет диспетчер или
                        поллер.
                      </p>

                      {step.outcomes.map((outcome, outcomeIndex) => (
                        <div className="proc-outcome" key={outcomeIndex}>
                          <label className="proc-outcome__title">
                            <span className="proc-outcome__label">
                              Название исхода {outcomeIndex + 1}
                            </span>
                            <input
                              className="field__input"
                              type="text"
                              maxLength={40}
                              aria-label={`Название исхода ${outcomeIndex + 1} ступени «${step.title}»`}
                              data-testid={`process-outcome-title-${outcomeIndex}`}
                              value={outcome.title}
                              onChange={(event) =>
                                updateOutcome(index, outcomeIndex, { title: event.target.value })
                              }
                            />
                          </label>
                          <RulePicker
                            field="put"
                            title="Ставит после работы"
                            hint={OUTCOME_PUT_HINT}
                            testId={`process-outcome-put-${outcomeIndex}`}
                            step={step}
                            value={outcome.put}
                            tags={document.tags}
                            open={openPicker === outcomeKey(outcomeIndex, 'put')}
                            query={openPicker === outcomeKey(outcomeIndex, 'put') ? tagQuery : ''}
                            panelId={`process-outcome-picker-${step.id}-${outcomeIndex}-put`}
                            onToggle={() => togglePicker(outcomeKey(outcomeIndex, 'put'))}
                            onQuery={setTagQuery}
                            onChange={(names) =>
                              updateOutcome(index, outcomeIndex, { put: names })
                            }
                            onClose={() => setOpenPicker(null)}
                          />
                          <RulePicker
                            field="drop"
                            title="Снимает после работы"
                            hint={OUTCOME_DROP_HINT}
                            testId={`process-outcome-drop-${outcomeIndex}`}
                            step={step}
                            value={outcome.drop}
                            tags={document.tags}
                            open={openPicker === outcomeKey(outcomeIndex, 'drop')}
                            query={openPicker === outcomeKey(outcomeIndex, 'drop') ? tagQuery : ''}
                            panelId={`process-outcome-picker-${step.id}-${outcomeIndex}-drop`}
                            onToggle={() => togglePicker(outcomeKey(outcomeIndex, 'drop'))}
                            onQuery={setTagQuery}
                            onChange={(names) =>
                              updateOutcome(index, outcomeIndex, { drop: names })
                            }
                            onClose={() => setOpenPicker(null)}
                          />
                          <button
                            className="btn btn--danger proc-outcome__remove"
                            type="button"
                            data-testid={`process-outcome-remove-${outcomeIndex}`}
                            aria-label={`Удалить исход ${outcomeIndex + 1} ступени «${step.title}»`}
                            onClick={() =>
                              setOutcomes(
                                index,
                                step.outcomes.filter((_, at) => at !== outcomeIndex),
                              )
                            }
                          >
                            Удалить
                          </button>
                        </div>
                      ))}

                      <button
                        className="btn proc-outcomes__add"
                        type="button"
                        data-testid="process-outcome-add"
                        disabled={step.outcomes.length >= 8}
                        onClick={() =>
                          setOutcomes(index, [
                            ...step.outcomes,
                            { title: '', put: [], drop: [] },
                          ])
                        }
                      >
                        Добавить исход
                      </button>
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {document.steps.length > 0 && (
        <button
          className="proc-add"
          type="button"
          data-testid="process-step-add"
          onClick={() => setWizardOpen(true)}
        >
          <span className="proc-add__plus" aria-hidden="true">
            +
          </span>
          Добавить ступень
          <span className="proc-add__hint">мастер спросит исполнителя, метки и порядок</span>
        </button>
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

      {wizardOpen && (
        <StepWizardDialog
          document={document}
          roles={roles}
          guards={guards}
          agents={agents}
          onClose={() => setWizardOpen(false)}
          onAdd={handleAddStep}
        />
      )}

      {removeTarget !== null && (
        <Dialog
          testId="process-step-remove-dialog"
          title={`Удалить ступень «${removeTarget.title}»?`}
          onClose={() => setRemoveTargetId(null)}
          busy={false}
          actions={
            <>
              <button
                className="btn"
                type="button"
                data-testid="process-step-remove-cancel"
                onClick={() => setRemoveTargetId(null)}
              >
                Отмена
              </button>
              <button
                className="btn btn--danger"
                type="button"
                data-testid="process-step-remove-confirm"
                onClick={confirmRemoveStep}
              >
                Удалить ступень
              </button>
            </>
          }
        >
          <ul className="dialog__list">
            <li>
              {removeTarget.when.length === 0 ? (
                'Ступень не берёт тикетов: убирать нечего.'
              ) : (
                <>
                  Тикеты с <b>{removeTarget.when.join(', ')}</b> больше никто не возьмёт: у метки
                  не останется исполнителя.
                </>
              )}
            </li>
            <li>
              {removeTarget.guard === null ? (
                'Ступень без стража: других проверок она не выключает.'
              ) : (
                <>
                  Страж{' '}
                  <b>
                    {guards.find((guard) => guard.id === removeTarget.guard)?.title ??
                      removeTarget.guard}
                  </b>{' '}
                  перестанет запускаться: его читает эта ступень.
                </>
              )}
            </li>
            <li>Начатые сессии не отменяются: уже поднятые доработают.</li>
          </ul>
          <p className="dialog__hint">
            Ступень уберётся из формы, а из процесса — только по «Сохранить». Если она нужна
            редко, снимите «включена»: строка останется, конвейер её пропустит.
          </p>
        </Dialog>
      )}
    </section>
  );
}
