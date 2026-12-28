"""Схемы отчёта «Куда идёт расход»: ответы приёма снимка и чтения отчёта.

Тело `POST .../usage-actions` схемой не описано намеренно: его форму задаёт сборщик
`opencode/usage-actions.mjs`, а проверку и тексты отказов держит ручка
(`app.api.usage_report`) — так же, как у документа смены. Здесь только **ответы**,
которые читает фронт.

`share` — доля объёма строки (сумма четырёх счётчиков) в общем объёме отфильтрованных
строк, дробь от 0 до 1 с четырьмя знаками после запятой; считается только сервером.
Фронт переводит её в проценты для показа и своих сумм не считает.
"""

from datetime import date

from pydantic import BaseModel

from app.schemas.usage import UsageTokens


class UsageActionsStored(BaseModel):
    """Ответ `POST /api/projects/{project_id}/usage-actions` по сохранённым строкам.

    `items` — сколько строк снимка сохранено, `steps` и `tokens` — их суммы; пустой
    снимок (`items: []`) очищает сутки и отдаёт нули.
    """

    spent_on: date
    items: int
    steps: int
    tokens: UsageTokens


class UsageReportTotals(BaseModel):
    """Итог отчёта: все шаги и все четыре счётчика токенов отфильтрованных строк."""

    steps: int
    tokens: UsageTokens


class UsageCategoryRow(BaseModel):
    """Строка разбивки по категории действия: шаги, токены и доля объёма."""

    category: str
    steps: int
    tokens: UsageTokens
    share: float


class UsageAgentRow(BaseModel):
    """Строка разбивки по агенту: шаги, токены и доля объёма."""

    agent: str
    steps: int
    tokens: UsageTokens
    share: float


class UsageDayRow(BaseModel):
    """Строка разбивки по дню: календарный день, шаги и токены."""

    spent_on: date
    steps: int
    tokens: UsageTokens


class UsageReport(BaseModel):
    """Ответ `GET /api/projects/{project_id}/usage-report`.

    Порядок задаёт сервер: `by_category` — по убыванию `share`, затем по `category`;
    `by_agent` — по убыванию `share`, затем по `agent`; `by_day` — по `spent_on`
    убыв. Нет строк — нули в `totals` и пустые массивы, а не `404`.
    """

    totals: UsageReportTotals
    by_category: list[UsageCategoryRow]
    by_agent: list[UsageAgentRow]
    by_day: list[UsageDayRow]
