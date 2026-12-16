/**
 * Правка документа процесса на клиенте: вставка новой ступени и удаление.
 *
 * Мастер и «×» меняют **документ в памяти браузера** — на сервер он уходит существующим
 * `PUT` только по «Сохранить». Поэтому здесь чистые функции над `ProcessDocument`: их
 * результат — новый документ и число порядка, которое увидит человек до сохранения.
 *
 * **Правило порядка** (`priority`, 1..999). Новая ступень встаёт между соседями:
 * `prev` — порядок выбранной ступени (0 для «— в начало —»), `next` — порядок следующей
 * по возрастанию ступени, а если следующей нет — `prev + 120`. Если между ними есть
 * запас (`next - prev >= 2`), порядок — середина отрезка, `prev + floor((next - prev) / 2)`.
 * Иначе весь список перенумеровывается в `61 + 60 * i` (i — индекс по возрастанию, с 0),
 * и расчёт повторяется на новых числах. Если после перенумерации хоть одно значение
 * выходит за 999 — ступень не добавляется.
 */

import type { ProcessDocument, ProcessOutcome, ProcessStep, ProcessStepKind, ProcessStepRole } from '../api/process';

/** Текст отказа, когда диапазон порядка исчерпан: его показывает мастер над кнопкой. */
export const PLACE_OVERFLOW = 'Ступеней слишком много для этого порядка';

/** Минимальный и максимальный порядок ступени — как на сервере (`process_defaults`). */
const PRIORITY_MIN = 1;
const PRIORITY_MAX = 999;

/** Шаг перенумерации списка: тот же, что у умолчаний. */
const RENUMBER_START = 61;
const RENUMBER_STEP = 60;

/** Хвост, из которого считается «после последней»: `prev + 120`, середина — `+60`. */
const TAIL_GAP = 120;

/** Всё, что мастер собрал о новой ступени, кроме `id` и `priority`. */
export type InsertStepInput = {
  title: string;
  kind: ProcessStepKind;
  role: ProcessStepRole;
  agent: string | null;
  when: string[];
  unless: string[];
  put: string[];
  drop: string[];
  outcomes: ProcessOutcome[];
  guard: string | null;
  /** `id` ступени, после которой встать; `null` — «— в начало —». */
  afterId: string | null;
};

/** Итог расчёта места: готовый порядок или отказ с текстом. */
export type StepPlacement =
  | {
      ok: true;
      /** Порядок новой ступени. */
      priority: number;
      /**
       * Документ, на котором считается место: при перенумерации это уже переписанный
       * список (его вставляет `insertStep`), иначе исходный.
       */
      document: ProcessDocument;
    }
  | { ok: false; error: string };

/** Ступени по возрастанию порядка — так же их проверяет диспетчер. */
function sortedSteps(document: ProcessDocument): ProcessStep[] {
  return [...document.steps].sort((left, right) => left.priority - right.priority);
}

/** Соседи места: порядок предыдущей (0 для начала) и следующей. */
function neighbours(afterId: string | null, steps: ProcessStep[]): { prev: number; next: number } {
  if (afterId === null) {
    const first = steps[0];
    return { prev: 0, next: first === undefined ? TAIL_GAP : first.priority };
  }
  const index = steps.findIndex((step) => step.id === afterId);
  const current = index >= 0 ? steps[index] : undefined;
  const prev = current === undefined ? 0 : current.priority;
  const following = index >= 0 ? steps[index + 1] : undefined;
  return { prev, next: following === undefined ? prev + TAIL_GAP : following.priority };
}

/** Середина отрезка между соседями. */
function middle(prev: number, next: number): number {
  return prev + Math.floor((next - prev) / 2);
}

/** Наименьший свободный `id` вида `step-<k>`, k ≥ 1. */
export function nextStepId(steps: readonly ProcessStep[]): string {
  const taken = new Set(steps.map((step) => step.id));
  let k = 1;
  while (taken.has(`step-${k}`)) {
    k += 1;
  }
  return `step-${k}`;
}

/** Посчитать место новой ступени по текущему документу и выбранному соседу. */
export function planStepPlacement(
  document: ProcessDocument,
  afterId: string | null,
): StepPlacement {
  const steps = sortedSteps(document);
  const { prev, next } = neighbours(afterId, steps);

  if (next - prev >= 2) {
    const priority = middle(prev, next);
    if (priority < PRIORITY_MIN || priority > PRIORITY_MAX) {
      return { ok: false, error: PLACE_OVERFLOW };
    }
    return { ok: true, priority, document };
  }

  // Запас исчерпан: весь список уходит на сетку 61 + 60 * i, и место считается заново.
  const renumbered: ProcessDocument = {
    ...document,
    steps: steps.map((step, index) => ({ ...step, priority: RENUMBER_START + RENUMBER_STEP * index })),
  };
  if (renumbered.steps.some((step) => step.priority > PRIORITY_MAX)) {
    return { ok: false, error: PLACE_OVERFLOW };
  }

  const placed = neighbours(afterId, sortedSteps(renumbered));
  const priority = middle(placed.prev, placed.next);
  if (priority < PRIORITY_MIN || priority > PRIORITY_MAX) {
    return { ok: false, error: PLACE_OVERFLOW };
  }
  return { ok: true, priority, document: renumbered };
}

/** Итог вставки: новый документ и добавленная ступень или отказ с текстом. */
export type InsertResult =
  | { ok: true; document: ProcessDocument; step: ProcessStep }
  | { ok: false; error: string };

/**
 * Вставить ступень в документ. Перенумерация, если она понадобилась, уже лежит в
 * `planStepPlacement`: возвращённый документ — с новыми порядками и новой ступенью.
 */
export function insertStep(document: ProcessDocument, input: InsertStepInput): InsertResult {
  const plan = planStepPlacement(document, input.afterId);
  if (!plan.ok) {
    return { ok: false, error: plan.error };
  }
  const step: ProcessStep = {
    id: nextStepId(document.steps),
    title: input.title,
    kind: input.kind,
    role: input.role,
    agent: input.agent,
    model: null,
    when: [...input.when],
    unless: [...input.unless],
    put: [...input.put],
    drop: [...input.drop],
    outcomes: input.outcomes.map((outcome) => ({
      title: outcome.title,
      put: [...outcome.put],
      drop: [...outcome.drop],
    })),
    guard: input.guard,
    priority: plan.priority,
    enabled: true,
  };
  return {
    ok: true,
    document: { ...plan.document, steps: [...plan.document.steps, step] },
    step,
  };
}

/** Удалить ступень по `id`; порядки остальных не сдвигаются. */
export function removeStep(document: ProcessDocument, id: string): ProcessDocument {
  return { ...document, steps: document.steps.filter((step) => step.id !== id) };
}
