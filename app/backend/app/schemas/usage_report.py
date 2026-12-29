"""Схемы отчёта «Куда идёт расход»: ответы приёма снимка и чтения отчёта.

Тело `POST .../usage-actions` схемой не описано намеренно: его форму задаёт сборщик
`opencode/usage-actions.mjs`, а проверку и тексты отказов держит ручка
(`app.api.usage_report`) — так же, как у документа смены. Здесь только **ответы**,
которые читает фронт.

`share` — доля объёма строки (сумма четырёх счётчиков) в общем объёме отфильтрованных
строк, дробь от 0 до 1 с четырьмя знаками после запятой; считается только сервером.
У строк внутри агента (`by_agent[].by_category` и `by_agent[].shell_actions`) свой
знаменатель: объём этого агента и объём всех его shell-действий соответственно. Фронт
переводит долю в проценты для показа и своих сумм не считает.
"""

from datetime import date

from pydantic import BaseModel

from app.schemas.usage import UsageTokens


class UsageShellActionsStored(BaseModel):
    """Суммы сохранённой детализации shell: строки, шаги и четыре счётчика токенов."""

    items: int
    steps: int
    tokens: UsageTokens


class UsageActionsStored(BaseModel):
    """Ответ `POST /api/projects/{project_id}/usage-actions` по сохранённым строкам.

    `items` — сколько строк снимка сохранено, `steps` и `tokens` — их суммы;
    `shell_actions` — отдельные суммы сохранённой детализации shell. Пустой снимок
    (`items: []` и нет `shell_actions`) очищает сутки и отдаёт нули.
    """

    spent_on: date
    items: int
    steps: int
    tokens: UsageTokens
    shell_actions: UsageShellActionsStored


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


class UsageShellActionRow(BaseModel):
    """Строка детализации shell по виду действия: шаги, токены и доля внутри shell."""

    action: str
    steps: int
    tokens: UsageTokens
    share: float


class UsageAgentRow(BaseModel):
    """Строка разбивки по агенту: шаги, токены, доля и вложенная детализация.

    `by_category` — категории этого агента из `usage_actions`, доля каждой — в объёме
    агента; `shell_actions` — виды shell-действий из `usage_shell_actions`, доля
    каждого — в объёме всех shell-действий агента.
    """

    agent: str
    steps: int
    tokens: UsageTokens
    share: float
    by_category: list[UsageCategoryRow]
    shell_actions: list[UsageShellActionRow]


class UsageDayRow(BaseModel):
    """Строка разбивки по дню: календарный день, шаги и токены."""

    spent_on: date
    steps: int
    tokens: UsageTokens


class UsageReport(BaseModel):
    """Ответ `GET /api/projects/{project_id}/usage-report`.

    Порядок задаёт сервер: `by_category` и `by_agent` — по убыванию `share`, затем по
    имени; вложенные `by_agent[].by_category` и `by_agent[].shell_actions` — по убыванию
    своей доли, затем по имени; `by_day` — по `spent_on` убыв. Строки детализации shell
    в `totals`, `by_category`, `by_agent[].tokens/share` и `by_day` не входят. Нет строк —
    нули в `totals` и пустые массивы, а не `404`.
    """

    totals: UsageReportTotals
    by_category: list[UsageCategoryRow]
    by_agent: list[UsageAgentRow]
    by_day: list[UsageDayRow]
