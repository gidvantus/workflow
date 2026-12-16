/**
 * Клиент процесса отдела: таблица переходов, по которой диспетчер исполняет конвейер.
 *
 * Процесс — документ (`version`, имена тегов, ступени), а не набор полей отдела: его
 * читают и сохраняют **целиком** парой `GET`/`PUT /api/departments/{id}/process`.
 * `PUT` принимает документ как тело запроса, а не `{document: …}`: половины сохранённой
 * таблицы не бывает, поэтому «частичного» сохранения у ручки нет.
 *
 * `GET` отдаёт три вещи, и все три нужны экрану: `document` (`null` — своего процесса у
 * отдела нет, диспетчер исполняет `defaults`), `defaults` — документ по умолчанию сразу,
 * чтобы кнопка «Сбросить к умолчанию» работала без второго запроса, `roles` и `guards` —
 * справочники для выпадающих списков. Своей копии каталога стражей фронт не держит.
 * Агенты для выбора в строке ступени приходят отдельной ручкой `GET /api/agents`.
 *
 * **Версия документа.** Сервер отдаёт и пишет версию 4: тег — имя метки на GitHub,
 * ступень хранит имена напрямую (`when`, `unless`, `put`, `drop` — массивы строк).
 * Старый документ сервер приводит к версии 4 на чтении, поэтому нормализации старого
 * формата на клиенте нет.
 *
 * `priority` — порядок, целое 1..999; шаг между соседними ступенями умолчаний — 60, чтобы
 * новую вставлять между любыми двумя без перенумерации.
 *
 * Тексты отказов пишет сервер (`422`), фронт показывает их дословно: список текстов —
 * часть контракта, переписывать их на клиенте нельзя.
 */

import { ApiError, isRecord, readDetail, readJson, send } from './http';

/** Вид ступени: `session` — сессия роли, `route` — страж без сессии, `auto` — только метки. */
export type ProcessStepKind = 'session' | 'route' | 'auto';

/**
 * Роль ступени: `null` — без роли (`route`, `auto`), код роли из `roles` — конкретная
 * сессия, `by-area` и `by-findings` — резолверы кода (половина маршрута и владелец
 * замечаний), их выбирает диспетчер, а не документ.
 */
export type ProcessStepRole = null | string;

/**
 * Условный исход работы ступени: агент выбирает его по своему вердикту и применяет метки
 * после работы. Пустые `put` и `drop` — исход «ничего не менять».
 */
export type ProcessOutcome = {
  /** Название исхода, которое агент называет в комментарии к issue. */
  title: string;
  /** Что поставить после работы. */
  put: string[];
  /** Что снять после работы. */
  drop: string[];
};

/** Ступень таблицы переходов. */
export type ProcessStep = {
  /** Уникальный id ступени: по нему экран рисует строки и подписывает отказы. */
  id: string;
  title: string;
  kind: ProcessStepKind;
  role: ProcessStepRole;
  /** Код агента, который берёт ступень; `null` — ступень берёт диспетчер (`dsh`). */
  agent: string | null;
  /**
   * Имя записи справочника моделей (`GET /api/models`); `null` — модель по умолчанию
   * среды агента ступени (OpenCode или DSH). Справочник грузит экран отдельно, вместе
   * с ролями и агентами.
   */
  model: string | null;
  /** Входящие метки: все должны стоять (не пусто — у ступени без входа нет смысла). */
  when: string[];
  /** Исключающие метки: ни одной не должно стоять. */
  unless: string[];
  /** Что ступень ставит. */
  put: string[];
  /** Что ступень снимает. */
  drop: string[];
  /** Условные исходы работы; пусто — метки после работы меняются по роли. */
  outcomes: ProcessOutcome[];
  /** Id стража из `guards` или `null`: стражей пишет код, документ только выбирает. */
  guard: string | null;
  /** Порядок исполнения: целое 1..999. */
  priority: number;
  /** Выключенная ступень пропускается и в конвейере не участвует. */
  enabled: boolean;
};

/** Документ процесса: то, что лежит в колонке отдела и уходит в `PUT` целиком. */
export type ProcessDocument = {
  version: number;
  /** Справочник имён меток проекта. Имена ступеней обязаны быть в нём. */
  tags: string[];
  steps: ProcessStep[];
};

/** Страж из каталога `guards`: id и подпись для выпадающего списка. */
export type ProcessGuard = {
  id: string;
  title: string;
};

/** Ответ `GET /api/departments/{id}/process`. */
export type ProcessResponse = {
  /** `null` — своего процесса у отдела нет, диспетчер исполняет `defaults`. */
  document: ProcessDocument | null;
  /** Документ по умолчанию: по нему заполняется «Сбросить к умолчанию». */
  defaults: ProcessDocument;
  /** Коды ролей из справочника: из них выбирается `role` ступени. */
  roles: string[];
  /** Каталог стражей: подписи приходят с сервера, своей копии фронт не держит. */
  guards: ProcessGuard[];
};

/** Ответ `PUT /api/departments/{id}/process`: номер ревизии реестра и сохранённый документ. */
export type ProcessSaveResponse = {
  revision: number;
  document: ProcessDocument;
};

const DEPARTMENTS_URL = '/api/departments';

/** Ответ с документом не в версии 4: показать причину, а не пустой справочник. */
export const UNREADABLE_PROCESS =
  'Сервер вернул документ процесса в неизвестном формате — обновите страницу.';

function readTagNames(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((name): name is string => typeof name === 'string' && name !== '');
}

/**
 * Исходы ступени из ответа сервера. Не массив → `[]`; запись без непустого названия
 * отбрасывается, `put`/`drop` читаются как имена меток. Канон и тексты отказов — на сервере,
 * клиент только не теряет уже введённое.
 */
function readOutcomes(value: unknown): ProcessOutcome[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isRecord).flatMap((outcome) => {
    const title = typeof outcome.title === 'string' ? outcome.title : '';
    if (title === '') {
      return [];
    }
    return [{ title, put: readTagNames(outcome.put), drop: readTagNames(outcome.drop) }];
  });
}

function readSteps(value: unknown): ProcessStep[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isRecord).map((step) => ({
    id: String(step.id ?? ''),
    title: String(step.title ?? ''),
    kind: (step.kind === 'route' || step.kind === 'auto' ? step.kind : 'session') as ProcessStepKind,
    role: step.role === null || step.role === undefined ? null : String(step.role),
    agent: typeof step.agent === 'string' && step.agent !== '' ? step.agent : null,
    model: typeof step.model === 'string' && step.model.trim() !== '' ? step.model.trim() : null,
    when: readTagNames(step.when),
    unless: readTagNames(step.unless),
    put: readTagNames(step.put),
    drop: readTagNames(step.drop),
    outcomes: readOutcomes(step.outcomes),
    guard: step.guard === null || step.guard === undefined ? null : String(step.guard),
    priority: typeof step.priority === 'number' ? step.priority : 0,
    enabled: step.enabled !== false,
  }));
}

function readDocument(value: unknown): ProcessDocument | null {
  if (
    !isRecord(value) ||
    value.version !== 4 ||
    !Array.isArray(value.tags) ||
    !Array.isArray(value.steps)
  ) {
    return null;
  }
  // Не-строковое имя — не «пустой справочник», а нечитаемый документ: иначе редактор
  // показал бы пустой список тегов и соврал бы о состоянии отдела.
  if (!value.tags.every((name): name is string => typeof name === 'string' && name !== '')) {
    return null;
  }
  return {
    version: 4,
    tags: [...value.tags],
    steps: readSteps(value.steps),
  };
}

function readGuards(value: unknown): ProcessGuard[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isRecord).map((guard) => ({
    id: String(guard.id ?? ''),
    title: String(guard.title ?? ''),
  }));
}

function readProcessBody(value: unknown): ProcessResponse {
  const body = isRecord(value) ? value : {};
  const defaults = readDocument(body.defaults);
  return {
    document: readDocument(body.document),
    // Без умолчаний экран нечего сбрасывать: пустой документ честнее выдуманного.
    defaults: defaults ?? { version: 4, tags: [], steps: [] },
    roles: Array.isArray(body.roles) ? body.roles.filter((role): role is string => typeof role === 'string') : [],
    guards: readGuards(body.guards),
  };
}

/** `GET /api/departments/{id}/process` — сохранённый документ, умолчания, роли, стражи. */
export async function getProcess(departmentId: number): Promise<ProcessResponse> {
  const response = await send(`${DEPARTMENTS_URL}/${departmentId}/process`, { method: 'GET' });
  if (!response.ok) {
    throw new ApiError(await readDetail(response));
  }
  const raw = await readJson(response);
  const body = isRecord(raw) ? raw : {};
  // Сервер обязан приводить старые документы к v4. Пришёл нечитаемый — говорим об этом,
  // а не рисуем пустой справочник: пустой экран без объяснения врёт о состоянии отдела.
  if (body.document !== null && body.document !== undefined && readDocument(body.document) === null) {
    throw new ApiError(UNREADABLE_PROCESS);
  }
  if (body.defaults !== undefined && readDocument(body.defaults) === null) {
    throw new ApiError(UNREADABLE_PROCESS);
  }
  return readProcessBody(raw);
}

/** `PUT /api/departments/{id}/process` — сохранить документ целиком. */
export async function saveProcess(
  departmentId: number,
  document: ProcessDocument,
): Promise<ProcessSaveResponse> {
  const response = await send(`${DEPARTMENTS_URL}/${departmentId}/process`, {
    method: 'PUT',
    body: JSON.stringify(document),
  });
  if (!response.ok) {
    throw new ApiError(await readDetail(response));
  }
  const body = await readJson(response);
  const saved = isRecord(body) ? readDocument(body.document) : null;
  return {
    revision: isRecord(body) && typeof body.revision === 'number' ? body.revision : 0,
    document: saved ?? document,
  };
}
