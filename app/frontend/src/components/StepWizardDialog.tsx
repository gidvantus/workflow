/**
 * Мастер новой ступени: четыре шага над документом в памяти браузера.
 *
 * Мастер **не ходит на сервер**. Он собирает `ProcessStep` и отдаёт его таблице через
 * `onAdd`; таблица вставляет строку и помечает документ «не сохранённым». На сервер
 * ступень уходит существующим `PUT` только по «Сохранить», как любая правка формы.
 *
 * Шаги: «Кто выполняет» (исполнитель, роль), «Когда срабатывает» (входящие, кроме, страж),
 * «Что меняет» (ставит, снимает, место в порядке, исходы) и «Проверка» (сводка). Своих
 * проверок у мастера две — название и хотя бы одна входящая метка; всё остальное (лимиты
 * исходов, длина названий, допустимые метки) проверяет сервер и показывает `422` дословно
 * над таблицей. Вид `route` мастером не создаётся: у маршрутной ступени обязан быть страж.
 *
 * Поля меток правятся теми же чипсами, что и в таблице (`RulePicker` из
 * `DepartmentProcess`): второй копии контрола нет.
 */

import { useState } from 'react';

import type { Agent } from '../api/agents';
import {
  type ProcessDocument,
  type ProcessGuard,
  type ProcessOutcome,
  type ProcessStep,
  type ProcessStepRole,
} from '../api/process';
import { KIND_TITLES, RESOLVER_TITLES } from '../api/processGraph';
import Dialog from './Dialog';
import { RulePicker, toggleTag } from './DepartmentProcess';
import { OUTCOME_DROP_HINT, OUTCOME_PUT_HINT } from './processRuleTexts';
import { type InsertStepInput, nextStepId, planStepPlacement } from './processSteps';

/** Заголовки шагов — по одному на пункт шаговой линейки. */
const STEP_TITLES = ['Кто выполняет', 'Когда срабатывает', 'Что меняет', 'Проверка'] as const;

/** Заголовок окна на каждом шаге. */
const STEP_HEADINGS = [
  'Кто выполняет работу',
  'Когда срабатывает',
  'Что меняет',
  'Проверка',
] as const;

const TOTAL_STEPS = STEP_TITLES.length;

/**
 * Исполнитель «по отделу»: агент большинства включённых ступеней-сессий документа.
 * Нет таких или поровну — «Диспетчер» (`null`).
 */
function defaultAgentCode(document: ProcessDocument): string | null {
  const counts = new Map<string | null, number>();
  for (const step of document.steps) {
    if (!step.enabled || step.kind !== 'session') {
      continue;
    }
    counts.set(step.agent, (counts.get(step.agent) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  let tied = false;
  for (const [code, count] of counts) {
    if (count > bestCount) {
      best = code;
      bestCount = count;
      tied = false;
    } else if (count === bestCount) {
      tied = true;
    }
  }
  return bestCount === 0 || tied ? null : best;
}

/** Роль словами для сводки: код роли, подпись резолвера или «— нет —». */
function roleLabel(role: ProcessStepRole): string {
  if (role === null) {
    return 'Никто — только метки';
  }
  return RESOLVER_TITLES[role] ?? role;
}

/** Что исход делает с метками одной строкой. */
function outcomeText(outcome: ProcessOutcome): string {
  const parts: string[] = [];
  if (outcome.put.length > 0) {
    parts.push(`ставит ${outcome.put.join(', ')}`);
  }
  if (outcome.drop.length > 0) {
    parts.push(`снимает ${outcome.drop.join(', ')}`);
  }
  return parts.length === 0 ? 'метки не меняются' : parts.join(', ');
}

/** Карточка выбора роли: код из справочника, резолвер или «— нет —». */
type RoleCard = {
  value: ProcessStepRole;
  title: string;
  code?: string;
  note?: string;
};

export default function StepWizardDialog({
  document,
  roles,
  guards,
  agents,
  onClose,
  onAdd,
}: {
  document: ProcessDocument;
  roles: string[];
  guards: ProcessGuard[];
  agents: Agent[];
  onClose: () => void;
  /** Вставить ступень; мастер закрывает себя сам, когда вставка удалась. */
  onAdd: (input: InsertStepInput) => void;
}): JSX.Element {
  const defaultAgent = defaultAgentCode(document);
  const [step, setStep] = useState(1);
  const [title, setTitle] = useState('');
  const [role, setRole] = useState<ProcessStepRole>(null);
  const [agent, setAgent] = useState<string | null>(defaultAgent);
  const [when, setWhen] = useState<string[]>([]);
  const [unless, setUnless] = useState<string[]>([]);
  const [put, setPut] = useState<string[]>([]);
  const [drop, setDrop] = useState<string[]>([]);
  const [guard, setGuard] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<ProcessOutcome[]>([]);
  const [afterId, setAfterId] = useState<string | null>(null);
  const [errors, setErrors] = useState<{ title?: string; when?: string }>({});
  /** Открытая панель чипсов исхода: ключ `outcome:<index>:<put|drop>`. */
  const [openPicker, setOpenPicker] = useState<string | null>(null);
  const [tagQuery, setTagQuery] = useState('');

  const agentOptions = agents.filter((item) => item.code !== 'dsh');
  const knownAgent = agent === null || agentOptions.some((item) => item.code === agent);
  const kind = role === null ? 'auto' : 'session';
  /**
   * У «авто»-ступени исполнителя нет: роль «— нет —» значит «только метки». Агент,
   * выбранный до этого, в документ не уходит — иначе поллер пропустил бы ступень,
   * хотя карточка обещает, что её никто не выполняет.
   */
  const stepAgent = role === null ? null : agent;

  const nextId = nextStepId(document.steps);
  const placement = planStepPlacement(document, afterId);
  const effectiveSteps = [...(placement.ok ? placement.document : document).steps].sort(
    (left, right) => left.priority - right.priority,
  );

  const roleCards: RoleCard[] = [
    ...roles
      .filter((code) => code !== 'by-area' && code !== 'by-findings')
      .map((code) => ({ value: code, title: code })),
    {
      value: 'by-area',
      title: RESOLVER_TITLES['by-area'] ?? 'by-area',
      code: 'by-area',
      note: 'Роль подставит диспетчер по метке area:*.',
    },
    {
      value: 'by-findings',
      title: RESOLVER_TITLES['by-findings'] ?? 'by-findings',
      code: 'by-findings',
      note: 'Исполнитель тот, чей тест провалился.',
    },
    {
      value: null,
      title: 'Никто — только метки',
      code: '— нет —',
      note: 'Вид «авто»: ни агента, ни роли.',
    },
  ];

  /** Черновая ступень для подписи панелей чипсов: у неё уже есть название. */
  const draftStep: ProcessStep = {
    id: nextId,
    title: title.trim() === '' ? 'новая ступень' : title.trim(),
    kind,
    role,
    agent: stepAgent,
    model: null,
    when,
    unless,
    put,
    drop,
    outcomes,
    guard,
    priority: placement.ok ? placement.priority : 0,
    enabled: true,
  };

  const setOutcome = (index: number, patch: Partial<ProcessOutcome>) => {
    setOutcomes((current) =>
      current.map((outcome, at) => (at === index ? { ...outcome, ...patch } : outcome)),
    );
  };

  const toggleOutcomePicker = (key: string) => {
    setTagQuery('');
    setOpenPicker((current) => (current === key ? null : key));
  };

  /** Проверки шага: без названия и без входящих меток ступень не добавляется. */
  const validateStep = (current: number): boolean => {
    if (current === 1 && title.trim() === '') {
      setErrors({ title: 'Название ступени пустое' });
      return false;
    }
    if (current === 2 && when.length === 0) {
      setErrors({ when: 'Выберите хотя бы одну входящую метку' });
      return false;
    }
    return true;
  };

  const goNext = () => {
    if (!validateStep(step)) {
      return;
    }
    setErrors({});
    setOpenPicker(null);
    setStep((current) => Math.min(TOTAL_STEPS, current + 1));
  };

  const goBack = () => {
    setErrors({});
    setOpenPicker(null);
    setStep((current) => Math.max(1, current - 1));
  };

  const submit = () => {
    if (!validateStep(1)) {
      setStep(1);
      return;
    }
    if (!validateStep(2)) {
      setStep(2);
      return;
    }
    if (!placement.ok) {
      return;
    }
    onAdd({
      title: title.trim(),
      kind,
      role,
      agent: stepAgent,
      when,
      unless,
      put,
      drop,
      outcomes,
      guard,
      afterId,
    });
  };

  /** Строка о месте в порядке — та же, что увидит человек в таблице после вставки. */
  let orderSummary: JSX.Element;
  if (!placement.ok) {
    orderSummary = <>{placement.error}</>;
  } else if (afterId === null) {
    orderSummary = (
      <>
        Порядок <b>{placement.priority}</b> — в начало
      </>
    );
  } else {
    const index = effectiveSteps.findIndex((item) => item.id === afterId);
    const previous = index >= 0 ? effectiveSteps[index] : undefined;
    const following = index >= 0 ? effectiveSteps[index + 1] : undefined;
    if (previous === undefined) {
      orderSummary = (
        <>
          Порядок <b>{placement.priority}</b>
        </>
      );
    } else if (following === undefined) {
      orderSummary = (
        <>
          Порядок <b>{placement.priority}</b> — после «{previous.title}» ({previous.priority})
        </>
      );
    } else {
      orderSummary = (
        <>
          Порядок <b>{placement.priority}</b> — между «{previous.title}» ({previous.priority}) и «
          {following.title}» ({following.priority})
        </>
      );
    }
  }

  const agentTitle = stepAgent === null ? 'Диспетчер' : (agents.find((item) => item.code === stepAgent)?.title ?? stepAgent);

  const tagChips = (names: string[], variant?: string): JSX.Element =>
    names.length === 0 ? (
      <span>—</span>
    ) : (
      <span className="review__tags">
        {names.map((name) => (
          <span className={`tag${variant === undefined ? '' : ` tag--${variant}`}`} key={name}>
            {name}
          </span>
        ))}
      </span>
    );

  return (
    <Dialog
      testId="step-wizard"
      title={STEP_HEADINGS[step - 1] ?? 'Новая ступень'}
      onClose={onClose}
      busy={false}
      closeOnEscape={openPicker === null}
      onEscape={openPicker === null ? undefined : () => setOpenPicker(null)}
      actions={
        <>
          <span className="dialog__step-note">Шаг {step} из {TOTAL_STEPS}</span>
          <div className="dialog__foot-end">
            <button
              className="btn"
              type="button"
              data-testid="wizard-back"
              onClick={goBack}
              disabled={step === 1}
            >
              Назад
            </button>
            {step < TOTAL_STEPS ? (
              <button className="btn btn--dark" type="button" data-testid="wizard-next" onClick={goNext}>
                Далее
              </button>
            ) : (
              <button
                className="btn btn--dark"
                type="button"
                data-testid="wizard-submit"
                onClick={submit}
                disabled={!placement.ok}
              >
                Добавить ступень
              </button>
            )}
          </div>
        </>
      }
    >
      <div className="dialog__body" data-testid="wizard-step" data-step={step}>
        <ol className="stepper" aria-label="Шаги мастера">
          {STEP_TITLES.map((label, index) => {
            const number = index + 1;
            const state =
              number === step
                ? 'stepper__item stepper__item--on'
                : number < step
                  ? 'stepper__item stepper__item--done'
                  : 'stepper__item';
            return (
              <li className={state} key={label} data-testid="wizard-step-item">
                <span aria-hidden="true">{number < step ? '✓' : number}</span>
                {label}
              </li>
            );
          })}
        </ol>

        {step === 1 && (
          <>
            <div className="dialog__field">
              <label className="field__label" htmlFor="wizard-title-input">
                Название ступени
              </label>
              <input
                id="wizard-title-input"
                className={
                  errors.title === undefined ? 'field__input' : 'field__input field__input--error'
                }
                data-testid="step-wizard-title"
                value={title}
                aria-invalid={errors.title !== undefined}
                aria-describedby={errors.title === undefined ? undefined : 'wizard-title-error'}
                onChange={(event) => {
                  setTitle(event.target.value);
                  setErrors((current) => ({ ...current, title: undefined }));
                }}
              />
              <p className="dialog__field-meta">
                id <code>{nextId}</code> — выдаётся при добавлении, не меняется
              </p>
              {errors.title !== undefined && (
                <p className="field__error" id="wizard-title-error" role="alert" data-testid="wizard-title-error">
                  {errors.title}
                </p>
              )}
            </div>

            <p className="dialog__lead">
              Исполнитель берёт ступень, роль — кем он на ней работает. «Диспетчер» — ступень
              берёт диспетчер отдела. «— нет —» в ролях не запускает никого: ступень только
              переставит метки, вид станет «авто».
            </p>

            <div className="dialog__place">
              {role === null ? (
                <p className="dialog__order" data-testid="step-wizard-agent-none">
                  Исполнителя нет — ступень только меняет метки
                </p>
              ) : (
                <>
                  <label className="field" htmlFor="wizard-agent">
                    <span className="field__label">Исполнитель ступени</span>
                    <select
                      id="wizard-agent"
                      className="field__input"
                      data-testid="step-wizard-agent"
                      value={agent ?? ''}
                      onChange={(event) =>
                        setAgent(event.target.value === '' ? null : event.target.value)
                      }
                    >
                      <option value="">Диспетчер</option>
                      {agentOptions.map((item) => (
                        <option key={item.code} value={item.code}>
                          {item.title} ({item.code}){item.enabled ? '' : ' — выключен'}
                        </option>
                      ))}
                      {!knownAgent && agent !== null && (
                        <option value={agent} disabled>
                          {agent} — не найден
                        </option>
                      )}
                    </select>
                  </label>
                  <p className="dialog__order">
                    По отделу: <b>{defaultAgent ?? 'Диспетчер'}</b> — у большинства включённых
                    ступеней-сессий
                  </p>
                </>
              )}
            </div>

            <p className="dialog__subhead">Роль на ступени</p>

            <div className="rolecards" role="radiogroup" aria-label="Кто выполняет">
              {roleCards.map((card) => (
                <label
                  className={`rolecard${role === card.value ? ' rolecard--on' : ''}${
                    card.value === null ? ' rolecard--none' : ''
                  }`}
                  key={card.value ?? 'none'}
                >
                  <input
                    className="rolecard__radio"
                    type="radio"
                    name="wizard-role"
                    data-testid={`wizard-role-${card.value ?? 'none'}`}
                    checked={role === card.value}
                    onChange={() => setRole(card.value)}
                  />
                  <span className="rolecard__head">
                    <span className="rolecard__title">{card.title}</span>
                    <span className="rolecard__mark" aria-hidden="true">
                      {role === card.value ? '✓' : ''}
                    </span>
                  </span>
                  {card.code !== undefined && <span className="rolecard__code">{card.code}</span>}
                  {card.note !== undefined && <span className="rolecard__note">{card.note}</span>}
                </label>
              ))}
            </div>

            <p className="dialog__hint">
              Роли приходят из справочника отдела, агенты — ручкой <code>GET /api/agents</code>.
              Резолверы <code>by-area</code> и <code>by-findings</code> выбирает диспетчер, а не
              документ: он подставит конкретную роль по меткам тикета.
            </p>
          </>
        )}

        {step === 2 && (
          <>
            <p className="dialog__lead">
              Ступень берёт тикет, у которого стоят все входящие метки и ни одной из «кроме». Если
              подходят несколько ступеней, побеждает меньший порядок.
            </p>

            <div className="dialog__pair">
              <div
                className={`pickbox${errors.when === undefined ? '' : ' pickbox--error'}`}
                data-testid="wizard-when"
              >
                <p className="pickbox__title">Входящие метки — должны стоять все</p>
                <div className="pickbox__grid">
                  {document.tags.map((name) => (
                    <label className="checkbox" key={name}>
                      <input
                        type="checkbox"
                        data-testid={`wizard-when-${name}`}
                        checked={when.includes(name)}
                        onChange={(event) => {
                          setWhen(toggleTag(when, name, event.target.checked));
                          setErrors((current) => ({ ...current, when: undefined }));
                        }}
                      />
                      {name}
                    </label>
                  ))}
                </div>
                {errors.when === undefined ? (
                  <p className="pickbox__hint">
                    Выбрано {when.length}: тикет должен нести все эти метки.
                  </p>
                ) : (
                  <p className="field__error" role="alert" data-testid="wizard-when-error">
                    {errors.when}
                  </p>
                )}
              </div>

              <div className="pickbox" data-testid="wizard-unless">
                <p className="pickbox__title">Кроме — не должно быть ни одной</p>
                <div className="pickbox__grid">
                  {document.tags.map((name) => (
                    <label className="checkbox" key={name}>
                      <input
                        type="checkbox"
                        data-testid={`wizard-unless-${name}`}
                        checked={unless.includes(name)}
                        onChange={(event) => setUnless(toggleTag(unless, name, event.target.checked))}
                      />
                      {name}
                    </label>
                  ))}
                </div>
                <p className="pickbox__hint">Пусто — ступень не отсекает ничего.</p>
              </div>
            </div>

            <label className="field" htmlFor="wizard-guard">
              <span className="field__label">Страж</span>
              <select
                id="wizard-guard"
                className="field__input"
                data-testid="step-wizard-guard"
                value={guard ?? ''}
                onChange={(event) => setGuard(event.target.value === '' ? null : event.target.value)}
              >
                <option value="">— нет —</option>
                {guards.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
              </select>
            </label>
            <p className="dialog__hint">
              Страж — проверка перед сессией; список приходит с сервера. «— нет —» — без проверки.
            </p>
          </>
        )}

        {step === 3 && (
          <>
            <p className="dialog__lead">
              Метки ступень ставит и снимает, когда взяла тикет. Место в порядке — где строка
              встанет в таблице: по нему диспетчер и проверяет ступени. Исходы — что сделать с
              метками по вердикту: положительный исход и отрицательный, у каждого свои метки.
            </p>

            <div className="dialog__pair">
              <div className="pickbox" data-testid="wizard-put">
                <p className="pickbox__title">Ставит при взятие в работу</p>
                <div className="pickbox__grid">
                  {document.tags.map((name) => (
                    <label className="checkbox" key={name}>
                      <input
                        type="checkbox"
                        data-testid={`wizard-put-${name}`}
                        checked={put.includes(name)}
                        onChange={(event) => setPut(toggleTag(put, name, event.target.checked))}
                      />
                      {name}
                    </label>
                  ))}
                </div>
                <p className="pickbox__hint">Появятся у тикета, когда ступень его взяла.</p>
              </div>

              <div className="pickbox" data-testid="wizard-drop">
                <p className="pickbox__title">Снимает при взятие в работу</p>
                <div className="pickbox__grid">
                  {document.tags.map((name) => (
                    <label className="checkbox" key={name}>
                      <input
                        type="checkbox"
                        data-testid={`wizard-drop-${name}`}
                        checked={drop.includes(name)}
                        onChange={(event) => setDrop(toggleTag(drop, name, event.target.checked))}
                      />
                      {name}
                    </label>
                  ))}
                </div>
                <p className="pickbox__hint">Уйдут у тикета, когда ступень его взяла.</p>
              </div>
            </div>

            <div className="dialog__place">
              <label className="field" htmlFor="wizard-after">
                <span className="field__label">Встанет после</span>
                <select
                  id="wizard-after"
                  className="field__input"
                  data-testid="step-wizard-after"
                  value={afterId ?? ''}
                  onChange={(event) =>
                    setAfterId(event.target.value === '' ? null : event.target.value)
                  }
                >
                  <option value="">— в начало —</option>
                  {effectiveSteps.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title} ({item.priority})
                    </option>
                  ))}
                </select>
              </label>
              <p className="dialog__order" data-testid="wizard-order">
                {orderSummary}
              </p>
            </div>
            {!placement.ok && (
              <p className="field__error" role="alert" data-testid="wizard-overflow-error">
                {placement.error}
              </p>
            )}

            <p className="dialog__subhead">Исходы по вердикту</p>
            <p className="dialog__hint">
              Исход применяет агент после работы, по своему вердикту: «GREEN» — принято, «RED» — не
              принято. Заполнять не обязательно: без исходов ступень меняет метки один раз, при
              взятии. Проверяет исходы сервер — его текст появится над таблицей дословно.
            </p>

            <div className="outcomes">
              {outcomes.map((outcome, index) => (
                <div className="outcome" key={index} data-testid="wizard-outcome">
                  <div className="outcome__head">
                    <label className="field" htmlFor={`wizard-outcome-${index}`}>
                      <span className="field__label">Название исхода {index + 1}</span>
                      <input
                        id={`wizard-outcome-${index}`}
                        className="field__input"
                        maxLength={40}
                        data-testid={`step-wizard-outcome-title-${index}`}
                        value={outcome.title}
                        onChange={(event) => setOutcome(index, { title: event.target.value })}
                      />
                    </label>
                    <button
                      className="btn btn--danger outcome__remove"
                      type="button"
                      data-testid={`step-wizard-outcome-remove-${index}`}
                      aria-label={`Удалить исход ${index + 1}`}
                      onClick={() =>
                        setOutcomes((current) => current.filter((_, at) => at !== index))
                      }
                    >
                      Удалить
                    </button>
                  </div>
                  <div className="outcome__rules">
                    <RulePicker
                      field="put"
                      title="Ставит после работы"
                      hint={OUTCOME_PUT_HINT}
                      testId={`wizard-outcome-put-${index}`}
                      step={draftStep}
                      value={outcome.put}
                      tags={document.tags}
                      open={openPicker === `outcome:${index}:put`}
                      query={openPicker === `outcome:${index}:put` ? tagQuery : ''}
                      panelId={`wizard-outcome-panel-${index}-put`}
                      onToggle={() => toggleOutcomePicker(`outcome:${index}:put`)}
                      onQuery={setTagQuery}
                      onChange={(names) => setOutcome(index, { put: names })}
                      onClose={() => setOpenPicker(null)}
                    />
                    <RulePicker
                      field="drop"
                      title="Снимает после работы"
                      hint={OUTCOME_DROP_HINT}
                      testId={`wizard-outcome-drop-${index}`}
                      step={draftStep}
                      value={outcome.drop}
                      tags={document.tags}
                      open={openPicker === `outcome:${index}:drop`}
                      query={openPicker === `outcome:${index}:drop` ? tagQuery : ''}
                      panelId={`wizard-outcome-panel-${index}-drop`}
                      onToggle={() => toggleOutcomePicker(`outcome:${index}:drop`)}
                      onQuery={setTagQuery}
                      onChange={(names) => setOutcome(index, { drop: names })}
                      onClose={() => setOpenPicker(null)}
                    />
                  </div>
                </div>
              ))}
              <button
                className="btn outcomes__add"
                type="button"
                data-testid="step-wizard-outcome-add"
                disabled={outcomes.length >= 8}
                onClick={() => setOutcomes((current) => [...current, { title: '', put: [], drop: [] }])}
              >
                Добавить исход
              </button>
            </div>
            <p className="dialog__hint">
              До восьми исходов на ступень. Название — до 40 символов, уникальное в ступени;
              пустые «ставит» и «снимает» вместе значат «метки не меняются».
            </p>
          </>
        )}

        {step === 4 && (
          <>
            <p className="dialog__lead">
              Ступень добавится в форму. На сервер она уйдёт только по «Сохранить» — до этого её
              можно поправить или убрать «×», как любую строку таблицы.
            </p>

            <div className="review" data-testid="wizard-review">
              <div className="review__row">
                <span className="review__key">Название</span>
                <p className="review__val">{title.trim()}</p>
              </div>
              <div className="review__row">
                <span className="review__key">id</span>
                <p className="review__val">
                  <code>{nextId}</code>
                </p>
              </div>
              <div className="review__row">
                <span className="review__key">Кто выполняет</span>
                <p className="review__val">{roleLabel(role)}</p>
              </div>
              <div className="review__row">
                <span className="review__key">Исполнитель</span>
                <p className="review__val">
                  {role === null ? (
                    'Исполнителя нет'
                  ) : (
                    <>
                      <code>{stepAgent ?? 'dsh'}</code> · {agentTitle}
                      {stepAgent === defaultAgent ? ' · по отделу' : ''}
                    </>
                  )}
                </p>
              </div>
              <div className="review__row">
                <span className="review__key">Вид</span>
                <p className="review__val">{KIND_TITLES[kind]}</p>
              </div>
              <div className="review__row">
                <span className="review__key">Входящие</span>
                <p className="review__val">{tagChips(when)}</p>
              </div>
              <div className="review__row">
                <span className="review__key">Кроме</span>
                <p className="review__val">{tagChips(unless, 'unless')}</p>
              </div>
              <div className="review__row">
                <span className="review__key">Страж</span>
                <p className="review__val">
                  {guard === null
                    ? '— нет —'
                    : (guards.find((item) => item.id === guard)?.title ?? guard)}
                </p>
              </div>
              <div className="review__row">
                <span className="review__key">Ставит</span>
                <p className="review__val">{tagChips(put, 'put')}</p>
              </div>
              <div className="review__row">
                <span className="review__key">Снимает</span>
                <p className="review__val">{tagChips(drop, 'drop')}</p>
              </div>
              <div className="review__row">
                <span className="review__key">Исходы</span>
                <p className="review__val">
                  {outcomes.length === 0 ? (
                    '— по роли'
                  ) : (
                    outcomes.map((outcome, index) => (
                      <span key={index}>
                        {outcome.title.trim() === '' ? '—' : outcome.title} — {outcomeText(outcome)}
                        {index < outcomes.length - 1 ? <br /> : null}
                      </span>
                    ))
                  )}
                </p>
              </div>
              <div className="review__row">
                <span className="review__key">Порядок</span>
                <p className="review__val">{orderSummary}</p>
              </div>
            </div>

            {!placement.ok && (
              <p className="field__error" role="alert" data-testid="wizard-overflow-error">
                {placement.error}
              </p>
            )}
            <p className="dialog__hint">
              Например, без входящих меток сервер ответит «У ступени «step-1» нет входящих тегов»;
              текст появится над таблицей, введённое не пропадёт.
            </p>
          </>
        )}
      </div>
    </Dialog>
  );
}
