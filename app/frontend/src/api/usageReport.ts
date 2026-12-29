/**
 * Клиент отчёта «Куда идёт расход»: чтение `GET /api/projects/{id}/usage-report`.
 *
 * Отчёт — отдельный аналитический слой, не часть журнала расходов: он считает только
 * токены и шаги OpenCode по категориям действий, агентам и дням. Денег в нём нет.
 *
 * Суммы строк, доли и порядок задаёт сервер: фронт показывает числа из ответа и лишь
 * переводит `share` (дробь 0..1) в проценты (`share * 100`, один знак после запятой),
 * своих сумм и пересчётов у него нет. Общая часть запроса — таймаут, разбор `detail`
 * и собственный текст недоступного api — живёт в `http.ts`, как у журнала расходов.
 */

import { ApiError, UNREACHABLE_TEXT, isRecord, readDetail, readJson, send } from './http';

/** Четыре счётчика токенов: те же ключи, что у журнала расходов и смены. */
export type UsageReportTokens = {
  in: number;
  out: number;
  cacheRead: number;
  cacheWrite: number;
};

/** Итог отчёта: все шаги и четыре счётчика токенов отфильтрованных строк. */
export type UsageReportTotals = {
  steps: number;
  tokens: UsageReportTokens;
};

/** Строка разбивки по категории действия: доля — дробь 0..1 с четырьмя знаками. */
export type UsageCategoryRow = {
  category: string;
  steps: number;
  tokens: UsageReportTokens;
  share: number;
};

/** Строка детализации shell по виду действия: доля — внутри shell-действий агента. */
export type UsageShellActionRow = {
  action: string;
  steps: number;
  tokens: UsageReportTokens;
  share: number;
};

/** Строка разбивки по агенту: доля — дробь 0..1 с четырьмя знаками. */
export type UsageAgentRow = {
  agent: string;
  steps: number;
  tokens: UsageReportTokens;
  share: number;
  by_category: UsageCategoryRow[];
  shell_actions: UsageShellActionRow[];
};

/** Строка разбивки по дню: календарный день `ГГГГ-ММ-ДД`, шаги и токены. */
export type UsageDayRow = {
  spent_on: string;
  steps: number;
  tokens: UsageReportTokens;
};

/**
 * Ответ `GET /api/projects/{id}/usage-report`.
 *
 * Порядок строк задаёт сервер: категории и агенты — по убыванию доли, затем по имени;
 * дни — по дате убыв. Нет строк — нули в `totals` и пустые массивы, а не `404`.
 */
export type UsageReport = {
  totals: UsageReportTotals;
  by_category: UsageCategoryRow[];
  by_agent: UsageAgentRow[];
  by_day: UsageDayRow[];
};

/** Необязательный период отчёта: обе границы `ГГГГ-ММ-ДД` включительно. */
export type UsageReportPeriod = {
  from?: string;
  to?: string;
};

/** Путь отчёта одного проекта. Хост и порт не зашиты: `/api/` проксирует nginx. */
function usageReportUrl(projectId: number): string {
  return `/api/projects/${projectId}/usage-report`;
}

/** Количество токенов или шагов: целое неотрицательное; иначе ответ не разобран. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** Блок четырёх счётчиков; любой отсутствующий вид — мусор, а не ноль. */
function readTokens(payload: unknown): UsageReportTokens | null {
  if (!isRecord(payload)) {
    return null;
  }
  const { in: tokensIn, out, cacheRead, cacheWrite } = payload;
  if (!isCount(tokensIn) || !isCount(out) || !isCount(cacheRead) || !isCount(cacheWrite)) {
    return null;
  }
  return { in: tokensIn, out, cacheRead, cacheWrite };
}

/** Доля объёма: число от 0 до 1; всё остальное — не контракт. */
function readShare(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    return null;
  }
  return value;
}

function readTotals(payload: unknown): UsageReportTotals | null {
  if (!isRecord(payload) || !isCount(payload.steps)) {
    return null;
  }
  const tokens = readTokens(payload.tokens);
  return tokens === null ? null : { steps: payload.steps, tokens };
}

function readCategoryRow(payload: unknown): UsageCategoryRow | null {
  if (!isRecord(payload) || typeof payload.category !== 'string' || !isCount(payload.steps)) {
    return null;
  }
  const tokens = readTokens(payload.tokens);
  const share = readShare(payload.share);
  if (tokens === null || share === null) {
    return null;
  }
  return { category: payload.category, steps: payload.steps, tokens, share };
}

function readShellActionRow(payload: unknown): UsageShellActionRow | null {
  if (!isRecord(payload) || typeof payload.action !== 'string' || !isCount(payload.steps)) {
    return null;
  }
  const tokens = readTokens(payload.tokens);
  const share = readShare(payload.share);
  if (tokens === null || share === null) {
    return null;
  }
  return { action: payload.action, steps: payload.steps, tokens, share };
}

function readAgentRow(payload: unknown): UsageAgentRow | null {
  if (
    !isRecord(payload) ||
    typeof payload.agent !== 'string' ||
    !isCount(payload.steps) ||
    !Array.isArray(payload.by_category) ||
    !Array.isArray(payload.shell_actions)
  ) {
    return null;
  }
  const tokens = readTokens(payload.tokens);
  const share = readShare(payload.share);
  if (tokens === null || share === null) {
    return null;
  }
  const byCategory: UsageCategoryRow[] = [];
  for (const item of payload.by_category) {
    const row = readCategoryRow(item);
    if (row === null) {
      return null;
    }
    byCategory.push(row);
  }
  const shellActions: UsageShellActionRow[] = [];
  for (const item of payload.shell_actions) {
    const row = readShellActionRow(item);
    if (row === null) {
      return null;
    }
    shellActions.push(row);
  }
  return {
    agent: payload.agent,
    steps: payload.steps,
    tokens,
    share,
    by_category: byCategory,
    shell_actions: shellActions,
  };
}

function readDayRow(payload: unknown): UsageDayRow | null {
  if (!isRecord(payload) || typeof payload.spent_on !== 'string' || !isCount(payload.steps)) {
    return null;
  }
  const tokens = readTokens(payload.tokens);
  return tokens === null ? null : { spent_on: payload.spent_on, steps: payload.steps, tokens };
}

/**
 * `GET /api/projects/{id}/usage-report` — разбивка OpenCode по категориям, агентам и дням.
 *
 * Query собирается только из заданных границ: пустое поле фильтра не превращается в
 * `from=`. Отказ приходит текстом в `detail` и показывается дословно; неразборчивое
 * тело — «Сервер не отвечает», как у `listExpenses`.
 */
export async function loadUsageReport(
  projectId: number,
  period: UsageReportPeriod = {},
): Promise<UsageReport> {
  const query = new URLSearchParams();
  if (period.from !== undefined && period.from !== '') {
    query.set('from', period.from);
  }
  if (period.to !== undefined && period.to !== '') {
    query.set('to', period.to);
  }
  const suffix = query.size > 0 ? `?${query.toString()}` : '';
  const response = await send(`${usageReportUrl(projectId)}${suffix}`, { method: 'GET' });
  if (!response.ok) {
    throw new ApiError(await readDetail(response));
  }
  const payload = await readJson(response);
  if (
    !isRecord(payload) ||
    !Array.isArray(payload.by_category) ||
    !Array.isArray(payload.by_agent) ||
    !Array.isArray(payload.by_day)
  ) {
    throw new ApiError(UNREACHABLE_TEXT);
  }
  const totals = readTotals(payload.totals);
  if (totals === null) {
    throw new ApiError(UNREACHABLE_TEXT);
  }
  const byCategory: UsageCategoryRow[] = [];
  for (const item of payload.by_category) {
    const row = readCategoryRow(item);
    if (row === null) {
      throw new ApiError(UNREACHABLE_TEXT);
    }
    byCategory.push(row);
  }
  const byAgent: UsageAgentRow[] = [];
  for (const item of payload.by_agent) {
    const row = readAgentRow(item);
    if (row === null) {
      throw new ApiError(UNREACHABLE_TEXT);
    }
    byAgent.push(row);
  }
  const byDay: UsageDayRow[] = [];
  for (const item of payload.by_day) {
    const row = readDayRow(item);
    if (row === null) {
      throw new ApiError(UNREACHABLE_TEXT);
    }
    byDay.push(row);
  }
  return { totals, by_category: byCategory, by_agent: byAgent, by_day: byDay };
}
