"""Ручки журнала расходов проекта: объединённый список с итогом и запись за день.

Журнал один на два источника факта. Человек вводит запись формой (`POST`), смену пишет
отдел сам (`POST /api/usage/shifts`, см. `app.api.usage`), а читаются обе половины одной
ручкой: вкладка «Расходы» показывает их одной ведомостью, и второго экрана у денег нет.

Путь вложен в проект (`/api/projects/{project_id}/expenses`), поэтому обе ручки сначала
проверяют, что проект жив: несуществующий или мягко удалённый проект — это `404` с тем
же текстом, что у остальных вложенных ручек. Проверка берётся из `app.api.projects`, а не
переписывается здесь.

Сумму считает **только сервер**, и считает её одна функция (`app.money.amount_for`):
количества, умноженные на цены проекта за 1 000 000 токенов, делённые на миллион и
округлённые до шести знаков `ROUND_HALF_UP` один раз на строку. Итог проекта — сумма уже
округлённых сумм обеих половин, поэтому сумма строк на экране сходится с итогом.

Итог проекта прибавляется SQL-инкрементом в той же транзакции, что и вставка: два
одновременных `POST` не теряют сумму, а чтение-изменение-запись в Python потеряло бы.
Пересчёт строки и удаление (#88) итог не прибавляют, а **пересобирают суммой строк**
(`app.project_totals.store_project_total`): после удаления или пересчёта инкремент
оставил бы в колонке прежнее число. Обе ручки идут одной транзакцией и коммитят сами.

Тексты отказов — часть контракта: фронт показывает их пользователю дословно и не
переписывает, поэтому они собраны здесь константами и нигде больше не сочиняются.
"""

import re
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session, selectinload

from app.api.agents import CODE_FORMAT, CODE_MAX_LENGTH, CODE_PATTERN, CODE_TOO_LONG
from app.api.projects import (
    PROJECT_NOT_FOUND,
    _get_alive_project,
    prices_of,
)
from app.api.usage import (
    MAX_COST,
    MAX_MANUAL_COST,
    SHIFT_NOT_FOUND,
    rates_snapshot,
)
from app.db import get_db
from app.models.agent import DISPATCHER_AGENT_CODE, Agent
from app.models.expense import ProjectExpense
from app.models.project import Project
from app.models.usage_session import UsageSession
from app.models.usage_shift import UsageShift
from app.money import TOKEN_PRICE_FIELDS, amount_for
from app.project_refs import project_ref_keys, shifts_of_project
from app.project_totals import store_project_total
from app.schemas.expense import (
    MANUAL_KIND,
    SHIFT_KIND,
    DailyTotal,
    ExpenseCreate,
    ExpenseDeleted,
    ExpenseListResponse,
    ExpenseRecalculated,
    JournalEntry,
    JournalTokensInput,
    OverviewJournalEntry,
    OverviewJournalResponse,
)
from app.schemas.usage import usage_tokens

router = APIRouter(prefix="/api/projects/{project_id}/expenses", tags=["expenses"])

# Обзор всех живых проектов: путь не вложен в проект, потому что проект здесь —
# необязательный фильтр. Ручки чтения и записи одного проекта остались у `router`.
overview_router = APIRouter(prefix="/api/expenses", tags=["expenses"])

# Сессия на запрос: одна и та же зависимость у обеих ручек.
DbSession = Annotated[Session, Depends(get_db)]

# Дата приходит строкой `ГГГГ-ММ-ДД`: формат проверяется шаблоном, календарная
# существующая дата — разбором (`2026-02-30` шаблон пропускает, разбор — нет).
DATE_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}$")

# Количество — целое без знака. Схема запроса пропускает свободные типы, поэтому
# строку вида `"1500000"` разбирает ручка, а `"1 500"` и `"abc"` — тот же отказ.
TOKENS_PATTERN = re.compile(r"^\d+$")

# Потолок одного количества: `BIGINT` больше, но 10^12 токенов за день — уже заведомо
# ошибка ввода, а не расход.
TOKENS_MAX = 1_000_000_000_000

# Поля контракта и колонки, в которых живут те же количества: ключ `in` — слово Python,
# атрибутом к нему не обратиться, поэтому пара «ключ контракта → колонка» выписана здесь.
CONTRACT_TOKENS: tuple[tuple[str, str], ...] = (
    ("in", "tokens_input"),
    ("out", "tokens_output"),
    ("cacheRead", "tokens_cache_read"),
    ("cacheWrite", "tokens_cache_write"),
)

SPENT_ON_INVALID = "Дата указывается как ГГГГ-ММ-ДД, например 2026-11-05"
PERIOD_DATE_INVALID = "Дата периода указывается как ГГГГ-ММ-ДД, например 2026-11-05"
PERIOD_ORDER_INVALID = "Начало периода позже конца"
TOKENS_INVALID = "Количество токенов указывается целым неотрицательным числом"
NO_TOKENS = "Укажите хотя бы одно количество токенов"
NO_PRICES = "Цены проекта не заполнены"
ROW_NOT_FOUND = "Запись не найдена"
COST_OVERFLOW = "Сумма строки слишком велика для журнала — проверьте цены проекта"
AGENT_NOT_FOUND = "Агент не найден"


def _reject(detail: str) -> HTTPException:
    """Отказ проверки: `422` с текстом, который фронт показывает дословно."""
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail)


def validate_spent_on(value: object) -> date:
    """Дата расхода: вернуть `date` или отказать `422` текстом про формат.

    Принимается строго строка `ГГГГ-ММ-ДД`: `05.11.2026`, `2026-11-5` и не строка
    (`20261105`, `null`) — тот же отказ, что и несуществующее `2026-02-30`.
    """
    if not isinstance(value, str):
        raise _reject(SPENT_ON_INVALID)
    text = value.strip()
    if not DATE_PATTERN.match(text):
        raise _reject(SPENT_ON_INVALID)
    try:
        return date.fromisoformat(text)
    except ValueError as error:
        raise _reject(SPENT_ON_INVALID) from error


def validate_period_date(value: object) -> date:
    """Граница периода `ГГГГ-ММ-ДД`: вернуть `date` или отказать `422` текстом периода.

    Тот же разбор, что у `spent_on`, но свой текст отказа: период — часть запроса чтения,
    и его ошибка не должна звучать как ошибка записи.
    """
    if not isinstance(value, str):
        raise _reject(PERIOD_DATE_INVALID)
    text = value.strip()
    if not DATE_PATTERN.match(text):
        raise _reject(PERIOD_DATE_INVALID)
    try:
        return date.fromisoformat(text)
    except ValueError as error:
        raise _reject(PERIOD_DATE_INVALID) from error


def validate_agent_code(value: object) -> str | None:
    """Код агента автоматики (#111): слаг или `None` для ручной записи.

    Пустая строка, `None` и отсутствие значения — ручная запись; непустое значение
    проверяется теми же правилами и текстами, что код агента в `/api/agents`. Живость
    кода не проверяется: это снимок, как `project_title` у смены.
    """
    if value is None:
        return None
    if not isinstance(value, str):
        raise _reject(CODE_FORMAT)
    text = value.strip()
    if text == "":
        return None
    if len(text) > CODE_MAX_LENGTH:
        raise _reject(CODE_TOO_LONG)
    if not CODE_PATTERN.match(text):
        raise _reject(CODE_FORMAT)
    return text


def validate_tokens(
    value: object,
    *,
    limit: int = TOKENS_MAX,
    detail: str = TOKENS_INVALID,
) -> int:
    """Целое количество в диапазоне `0 ≤ n ≤ limit`, иначе отказ `422` с текстом `detail`.

    По умолчанию это количество токенов (`TOKENS_MAX`, `TOKENS_INVALID`); тот же разбор
    с другим потолком и текстом используют шаги разбивки действий.

    Схема запроса пропускает свободные типы, поэтому разбор здесь: целое число,
    дробное только с нулевой дробной частью (иначе это не количество) и строка из цифр
    не длиннее потолка. Всё остальное — `12.5`, `"1 500"`, `"abc"`, `null` — отказ
    контракта; булево отказывает тоже здесь: в объединении типов схемы `bool` стоит
    первым, поэтому `true` доходит сюда как `bool`, а не превращается в `1`.

    Знаков в потолке: строка цифр длиннее — уже за диапазоном. Разбирать её незачем, и
    нельзя: Python 3.12 отказывается разбирать строку длиннее 4300 цифр (`ValueError`
    из-за `sys.set_int_max_str_digits`), поэтому длина проверяется до `int()` — иначе
    тело с длинной строкой цифр давало бы необработанный `500` вместо отказа контракта.
    """
    if isinstance(value, bool) or value is None:
        raise _reject(detail)
    if isinstance(value, float):
        if not value.is_integer():
            raise _reject(detail)
        number = int(value)
    elif isinstance(value, int):
        number = value
    elif isinstance(value, str):
        text = value.strip()
        if not TOKENS_PATTERN.match(text) or len(text) > len(str(limit)):
            raise _reject(detail)
        number = int(text)
    else:
        raise _reject(detail)
    if number < 0 or number > limit:
        raise _reject(detail)
    return number


def validate_token_counts(tokens: JournalTokensInput | None) -> dict[str, int]:
    """Четыре количества записи по именам колонок или отказ `422`.

    Все четыре количества обязательны: пропущенное поле — отказ текстом про количество,
    а не ноль по умолчанию. Пустое поле формы уходит нулём с фронта, и это разные вещи:
    ноль — «за этот вид токенов не платили», пропуск — «тело собрано не по контракту».

    Пустой блок количеств — тот же случай, что и отсутствие блока: в нём нет ни одного
    поля, то есть человек не указал ни одного количества, и текст отказа — «Укажите хотя
    бы одно количество токенов», а не текст про формат числа. Половина заполненного блока
    — наоборот, отказ контракта: остальные три поля пропущены, и это уже не «пустая форма».
    """
    if tokens is None:
        raise _reject(NO_TOKENS)
    given = tokens.as_mapping()
    if all(value is None for value in given.values()):
        raise _reject(NO_TOKENS)
    return {
        token_field: validate_tokens(given[contract_key])
        for contract_key, token_field in CONTRACT_TOKENS
    }


def _agent_code(db: Session, raw: object) -> str | None:
    """Код живого агента из справочника или `None`, если исполнитель не указан.

    Значение приходит свободным типом (схема записи не навязывает `str`): не строка,
    пустая строка и незнакомый код — один отказ контракта «Агент не найден». Мягко
    удалённый агент для новой записи тоже не существует: выбирать его на экране нельзя.
    """
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise _reject(AGENT_NOT_FOUND)
    code = raw.strip()
    if not code:
        return None
    found = db.scalars(
        select(Agent.code).where(Agent.code == code, Agent.deleted_at.is_(None))
    ).first()
    if found is None:
        raise _reject(AGENT_NOT_FOUND)
    return code


def _prices_are_empty(project: Project) -> bool:
    """Все четыре цены нулевые: писать расход не по чему — это отказ, а не нулевая запись."""
    return all(
        Decimal(str(getattr(project, price_field))) == 0 for _, price_field in TOKEN_PRICE_FIELDS
    )


def _expense_counts(expense: ProjectExpense) -> dict[str, int]:
    """Количества ручной записи по именам колонок — вход `app.money.amount_for`.

    Ключи — колонки формулы денег (`tokens_input`…), а не поля контракта (`in`…): так
    переименование ключа ответа не меняет расчёт.
    """
    return {
        "tokens_input": expense.tokens_input,
        "tokens_output": expense.tokens_output,
        "tokens_cache_read": expense.tokens_cache_read,
        "tokens_cache_write": expense.tokens_cache_write,
    }


def _session_counts(session: UsageSession) -> dict[str, int]:
    """Количества сессии смены по именам колонок формулы денег.

    У сессии колонки названы короче (`tokens_in`), чем у ручной записи (`tokens_input`):
    пара «колонка → ключ формулы» выписана здесь, чтобы `amount_for` получал один и тот
    же словарь от обеих половин журнала.
    """
    return {
        "tokens_input": session.tokens_in,
        "tokens_output": session.tokens_out,
        "tokens_cache_read": session.tokens_cache_read,
        "tokens_cache_write": session.tokens_cache_write,
    }


def _find_expense(db: Session, project: Project, row_id: int) -> ProjectExpense:
    """Ручная запись этого проекта или `404 «Запись не найдена»`.

    Чужая запись — тот же текст, что и несуществующая: по id чужой строки нельзя узнать,
    что она вообще есть, — иначе журнал одного проекта рассказывал бы о другом.
    """
    expense = db.get(ProjectExpense, row_id)
    if expense is None or expense.project_id != project.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, ROW_NOT_FOUND)
    return expense


def _find_shift(db: Session, project: Project, row_id: int) -> UsageShift:
    """Смена этого проекта или `404 «Смена не найдена»`.

    Ищется условием журнала (`shifts_of_project`), а не по одному ключу: смена,
    записанная под прежним ключом проекта, остаётся сменой этого проекта. Чужая смена —
    тоже «Смена не найдена», а не «Запись не найдена»: у половины свой текст.
    """
    shift = db.scalars(
        select(UsageShift).where(
            UsageShift.id == row_id,
            shifts_of_project(project),
        )
    ).first()
    if shift is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, SHIFT_NOT_FOUND)
    return shift


def _utc(moment: datetime) -> datetime:
    """Момент в UTC.

    В PostgreSQL время приходит с часовым поясом, в SQLite (тесты) — наивным. Сравнивать
    такие значения между собой нельзя: `TypeError` на первом же сравнении. Наивное время
    считается UTC — так его и пишет база.
    """
    return moment.replace(tzinfo=UTC) if moment.tzinfo is None else moment.astimezone(UTC)


def _manual_entry(expense: ProjectExpense) -> JournalEntry:
    """Строка журнала ручной записи: без интервала и числа сессий."""
    return JournalEntry(
        kind=MANUAL_KIND,
        id=expense.id,
        spent_on=expense.spent_on,
        tokens=usage_tokens(
            expense.tokens_input,
            expense.tokens_output,
            expense.tokens_cache_read,
            expense.tokens_cache_write,
        ),
        amount=expense.amount,
        agent=expense.agent,
        agent_code=expense.agent_code,
    )


def _shift_agents(shift: UsageShift) -> list[str]:
    """Коды агентов сессий смены без повторов; старые смены ведёт диспетчер.

    До появления кода агента в сессии смену закрывал только dsh, поэтому пустой
    список — не «исполнитель неизвестен», а историческая запись диспетчера. Без этого
    старые строки журнала оставались бы без цвета навсегда.
    """
    codes = sorted({session.agent for session in shift.sessions if session.agent})
    return codes or [DISPATCHER_AGENT_CODE]


def _shift_entry(shift: UsageShift) -> JournalEntry:
    """Строка журнала смены: день — дата `ended_at` в UTC, плюс интервал и сессии."""
    ended_at = _utc(shift.ended_at)
    return JournalEntry(
        kind=SHIFT_KIND,
        id=shift.id,
        spent_on=ended_at.date(),
        tokens=usage_tokens(
            shift.tokens_in,
            shift.tokens_out,
            shift.tokens_cache_read,
            shift.tokens_cache_write,
        ),
        amount=shift.cost_usd,
        agents=_shift_agents(shift),
        started_at=_utc(shift.started_at),
        ended_at=ended_at,
        reason=shift.reason,
        sessions_count=shift.sessions_count,
    )


def _merged(
    expenses: list[ProjectExpense],
    shifts: list[UsageShift],
) -> list[JournalEntry]:
    """Обе половины одним списком в порядке `spent_on DESC, sort_at DESC, id DESC`.

    `sort_at` — момент, по которому строка встаёт внутри дня: у ручной записи `created_at`
    (время ввода), у смены `ended_at` (время закрытия). Сортировка здесь, а не в SQL:
    строки лежат в двух таблицах, а их общий порядок задан полями, которых в базе нет
    рядом, — объединение запросов дало бы второй экземпляр правил порядка.
    """
    rows: list[tuple[date, datetime, int, JournalEntry]] = []
    for expense in expenses:
        entry = _manual_entry(expense)
        rows.append((entry.spent_on, _utc(expense.created_at), expense.id, entry))
    for shift in shifts:
        entry = _shift_entry(shift)
        rows.append((entry.spent_on, _utc(shift.ended_at), shift.id, entry))
    rows.sort(key=lambda row: (row[0], row[1], row[2]), reverse=True)
    return [row[3] for row in rows]


def _overview_entry(entry: JournalEntry, project: Project) -> OverviewJournalEntry:
    """Строка журнала проекта → строка обзора: те же поля плюс проект.

    Строка собирается из готовой `JournalEntry`, а не второй копией `_manual_entry`/
    `_shift_entry`: формула суммы и вид полей у обеих ручек обязаны совпадать.
    """
    return OverviewJournalEntry(
        **entry.model_dump(by_alias=True),
        project_id=project.id,
        project_name=project.name,
    )


def _shift_project(shift: UsageShift, projects_by_ref: dict[str, Project]) -> Project | None:
    """Живой проект смены по её `project_ref` среди переданных проектов.

    Ключи всех проектов (`project_ref_keys`) собраны один раз до циклов: словарь
    `{ключ: проект}` строится в ручке вместе с `refs` для SQL, поэтому поиск смены —
    один `dict.get`, а не перебор проектов с пересборкой ключей на каждую пару.
    По всем ключам проекта смена, записанная под прежним `str(id)`, остаётся в своём
    проекте и после присвоения кода.
    """
    return projects_by_ref.get(shift.project_ref.lower())


def _overview_rows(
    expenses: list[ProjectExpense],
    shifts: list[UsageShift],
    projects_by_id: dict[int, Project],
    projects_by_ref: dict[str, Project],
) -> list[tuple[date, datetime, int, str, int, OverviewJournalEntry]]:
    """Обе половины всех проектов строками с полями сортировки.

    `sort_at` — тот же момент, что у журнала проекта: у ручной записи `created_at`, у
    смены `ended_at`. Проект строки известен заранее (у ручной записи — `project_id`, у
    смены — по её ключу), поэтому у каждой строки есть `project_id` и `project_name`.
    """
    rows: list[tuple[date, datetime, int, str, int, OverviewJournalEntry]] = []
    for expense in expenses:
        project = projects_by_id[expense.project_id]
        rows.append(
            (
                expense.spent_on,
                _utc(expense.created_at),
                project.id,
                MANUAL_KIND,
                expense.id,
                _overview_entry(_manual_entry(expense), project),
            )
        )
    for shift in shifts:
        shift_project = _shift_project(shift, projects_by_ref)
        if shift_project is None:
            # Смены без живого проекта в обзор не входят: показать её нечем, а имя
            # проекта в строке обязательно.
            continue
        entry = _shift_entry(shift)
        rows.append(
            (
                entry.spent_on,
                _utc(shift.ended_at),
                shift_project.id,
                SHIFT_KIND,
                shift.id,
                _overview_entry(entry, shift_project),
            )
        )
    return rows


def _overview_sorted(
    rows: list[tuple[date, datetime, int, str, int, OverviewJournalEntry]],
) -> list[OverviewJournalEntry]:
    """Порядок обзора: `spent_on DESC, sort_at DESC, project_id ASC, kind ASC, id DESC`.

    Сортировка в два прохода, потому что направления разные: сначала стабильно по
    последним трём полям (там `id` по убыванию), затем стабильно по дню и моменту
    убыванию — первый порядок сохраняется внутри равных дней.
    """
    rows.sort(key=lambda row: (row[2], row[3], -row[4]))
    rows.sort(key=lambda row: (row[0], row[1]), reverse=True)
    return [row[5] for row in rows]


def _daily_totals(entries: list[OverviewJournalEntry]) -> list[DailyTotal]:
    """Суммы по дням показанных строк: по возрастанию даты, только дни со строками."""
    sums: dict[date, Decimal] = {}
    for entry in entries:
        sums[entry.spent_on] = sums.get(entry.spent_on, Decimal(0)) + Decimal(entry.amount)
    return [
        DailyTotal(date=day, amount=amount)
        for day, amount in sorted(sums.items(), key=lambda pair: pair[0])
    ]


@overview_router.get(
    "",
    response_model=OverviewJournalResponse,
    response_model_exclude_none=True,
    summary="Обзор журнала расходов всех живых проектов",
    responses={
        status.HTTP_404_NOT_FOUND: {"description": f"Проекта нет: «{PROJECT_NOT_FOUND}»."},
        status.HTTP_422_UNPROCESSABLE_CONTENT: {
            "description": (
                f"Дата периода не по формату: «{PERIOD_DATE_INVALID}»; "
                f"начало позже конца: «{PERIOD_ORDER_INVALID}»."
            ),
        },
    },
)
def list_overview_expenses(
    db: DbSession,
    project_id: Annotated[int | None, Query()] = None,
    from_date: Annotated[str | None, Query(alias="from")] = None,
    to_date: Annotated[str | None, Query(alias="to")] = None,
) -> OverviewJournalResponse:
    """Журнал всех живых проектов одним списком: итоги, строки и суммы по дням.

    `project_id` необязателен: без него — все живые проекты, с ним — только выбранный.
    Несуществующий или мягко удалённый проект — `404 «Проект не найден»`, как у
    вложенного журнала. `from`/`to` — `ГГГГ-ММ-ДД`, обе границы включительно.

    `total` — сумма `projects.total_cost` по фильтру проекта и **без учёта дат**;
    `period_total` — сумма показанных строк. Строки — обе половины журнала, собранные
    теми же `_manual_entry`/`_shift_entry`, с `project_id` и `project_name` живого
    проекта. Смены ищутся по всем ключам проекта, поэтому смена под старым `str(id)` не
    теряется. Порядок строк серверный: `spent_on DESC, sort_at DESC, project_id ASC,
    kind ASC, id DESC`. Строки удалённых проектов и смены без живого проекта не входят.
    """
    if project_id is not None:
        projects = [_get_alive_project(db, project_id)]
    else:
        projects = list(
            db.scalars(select(Project).where(Project.deleted_at.is_(None)).order_by(Project.id))
        )
    start = validate_period_date(from_date) if from_date is not None else None
    end = validate_period_date(to_date) if to_date is not None else None
    if start is not None and end is not None and start > end:
        raise _reject(PERIOD_ORDER_INVALID)

    projects_by_id = {project.id: project for project in projects}
    refs: set[str] = set()
    projects_by_ref: dict[str, Project] = {}
    for project in projects:
        for key in project_ref_keys(project):
            refs.add(key)
            projects_by_ref.setdefault(key, project)
    expenses: list[ProjectExpense] = []
    shifts: list[UsageShift] = []
    if projects_by_id:
        expenses = list(
            db.scalars(
                select(ProjectExpense).where(ProjectExpense.project_id.in_(list(projects_by_id)))
            )
        )
        shifts = list(
            db.scalars(
                select(UsageShift)
                .options(selectinload(UsageShift.sessions))
                .where(func.lower(UsageShift.project_ref).in_(refs))
            )
        )

    items = _overview_sorted(_overview_rows(expenses, shifts, projects_by_id, projects_by_ref))
    if start is not None:
        items = [entry for entry in items if entry.spent_on >= start]
    if end is not None:
        items = [entry for entry in items if entry.spent_on <= end]
    period_total = sum((Decimal(entry.amount) for entry in items), Decimal(0))
    total = sum((Decimal(str(project.total_cost)) for project in projects), Decimal(0))
    return OverviewJournalResponse(
        total=total,
        period_total=period_total,
        items=items,
        daily=_daily_totals(items),
    )


@router.get(
    "",
    response_model=ExpenseListResponse,
    response_model_exclude_none=True,
    summary="Журнал расходов проекта",
    responses={
        status.HTTP_404_NOT_FOUND: {"description": f"Проекта нет: «{PROJECT_NOT_FOUND}»."},
        status.HTTP_422_UNPROCESSABLE_CONTENT: {
            "description": (
                f"Дата периода не по формату: «{PERIOD_DATE_INVALID}»; "
                f"начало позже конца: «{PERIOD_ORDER_INVALID}»."
            ),
        },
    },
)
def list_expenses(
    project_id: int,
    db: DbSession,
    from_date: Annotated[str | None, Query(alias="from")] = None,
    to_date: Annotated[str | None, Query(alias="to")] = None,
) -> ExpenseListResponse:
    """Обе половины журнала одного проекта, итог проекта и итог выбранного периода.

    `from` и `to` — необязательные границы периода `ГГГГ-ММ-ДД`, обе включительно. Строки
    фильтруются по дню `spent_on` своей половины: у смены это дата `ended_at` в UTC — та же,
    что уже показывается в строке. Без обеих границ журнал полный.

    Смены ищутся по всем ключам проекта, какие у него были (`project_ref_keys`): пока
    кода нет, реестр зовёт его `str(id)`, а с появлением кода — кодом, и смены, записанные
    под прежним ключом, остаются в этом журнале. По одному текущему ключу итог проекта
    (в который деньги тех смен уже прибавлены) перестал бы сходиться с суммой строк.
    Внешнего ключа у смен нет: реестр отдела существует и без строки проекта в вебе.

    `total` — `projects.total_cost`, в который прибавляют обе половины, а не сумма
    прочитанных строк: пустой журнал отдаёт `{"total": "0.000000", "items": []}`.
    `period_total` — сумма `amount` только отфильтрованных строк (#111), через `Decimal`.
    """
    project = _get_alive_project(db, project_id)
    start = validate_period_date(from_date) if from_date is not None else None
    end = validate_period_date(to_date) if to_date is not None else None
    if start is not None and end is not None and start > end:
        raise _reject(PERIOD_ORDER_INVALID)

    expenses: list[ProjectExpense] = list(
        db.scalars(select(ProjectExpense).where(ProjectExpense.project_id == project_id)).all()
    )
    shifts: list[UsageShift] = list(
        db.scalars(select(UsageShift).where(shifts_of_project(project))).all()
    )
    items = _merged(expenses, shifts)
    if start is not None:
        items = [entry for entry in items if entry.spent_on >= start]
    if end is not None:
        items = [entry for entry in items if entry.spent_on <= end]
    period_total = sum((Decimal(entry.amount) for entry in items), Decimal(0))
    return ExpenseListResponse(
        total=project.total_cost,
        period_total=period_total,
        items=items,
    )


@router.post(
    "",
    response_model=JournalEntry,
    response_model_exclude_none=True,
    status_code=status.HTTP_201_CREATED,
    summary="Запись расхода за день",
    responses={
        status.HTTP_404_NOT_FOUND: {"description": f"Проекта нет: «{PROJECT_NOT_FOUND}»."},
        status.HTTP_422_UNPROCESSABLE_CONTENT: {
            "description": (
                f"Дата не по формату: «{SPENT_ON_INVALID}»; количество не целое или вне "
                f"диапазона: «{TOKENS_INVALID}»; все количества нулевые: «{NO_TOKENS}»; "
                f"у проекта нет цен: «{NO_PRICES}»; код агента не слаг: «{CODE_FORMAT}»; "
                f"код агента длиннее 50 символов: «{CODE_TOO_LONG}»."
            ),
        },
    },
)
def create_expense(project_id: int, payload: ExpenseCreate, db: DbSession) -> JournalEntry:
    """`201` со строкой журнала; сумма и инкремент итога — на сервере.

    Порядок проверок — контракт: сначала `404` (проекта нет или он мягко удалён), потом
    формат даты, количества, код агента, «хотя бы одно количество больше нуля» и только
    затем «у проекта нет цен»: сообщение «Цены проекта не заполнены» пользователь видит уже
    после того, как заполнил количества, а не вместо этой проверки.

    `agent_code` необязателен: пустое или отсутствующее значение — ручная запись (`NULL`),
    непустое — слаг агента-автоматики, снимок без проверки живости (#111). `agent` —
    необязательный исполнитель ручной записи: код живого агента из справочника, иначе
    отказ «Агент не найден».
    """
    project = _get_alive_project(db, project_id)
    spent_on = validate_spent_on(payload.spent_on)
    tokens = validate_token_counts(payload.tokens)
    agent_code = validate_agent_code(payload.agent_code)
    if all(value == 0 for value in tokens.values()):
        raise _reject(NO_TOKENS)
    if _prices_are_empty(project):
        raise _reject(NO_PRICES)
    agent = _agent_code(db, payload.agent)

    expense = ProjectExpense(
        project_id=project.id,
        spent_on=spent_on,
        amount=amount_for(tokens, prices_of(project)),
        agent=agent,
        agent_code=agent_code,
        **tokens,
    )
    db.add(expense)
    # Итог прибавляется в SQL, а не чтением-изменением-записью в Python: два
    # одновременных `POST` иначе перезаписали бы увеличение друг друга.
    db.execute(
        update(Project)
        .where(Project.id == project.id)
        .values(total_cost=Project.total_cost + expense.amount)
    )
    db.commit()
    db.refresh(expense)
    return _manual_entry(expense)


@router.post(
    "/{kind}/{row_id}/recalculate",
    response_model=ExpenseRecalculated,
    response_model_exclude_none=True,
    summary="Пересчёт строки журнала по текущим ценам проекта",
    responses={
        status.HTTP_404_NOT_FOUND: {
            "description": (
                f"Проекта нет: «{PROJECT_NOT_FOUND}»; ручной записи, неизвестного вида "
                f"строки или чужой записи нет: «{ROW_NOT_FOUND}»; смены нет или она "
                f"чужого проекта: «{SHIFT_NOT_FOUND}»."
            ),
        },
        status.HTTP_422_UNPROCESSABLE_CONTENT: {
            "description": (
                f"У проекта нет цен: «{NO_PRICES}»; сумма после пересчёта не влезает в "
                f"журнал: «{COST_OVERFLOW}»."
            ),
        },
    },
)
def recalculate_expense(
    project_id: int,
    kind: str,
    row_id: int,
    db: DbSession,
) -> ExpenseRecalculated:
    """Пересчитать сумму одной строки по текущим ценам проекта.

    Порядок проверок — контракт: `404` проекта, `404` строки, «цены не заполнены» и
    только затем переполнение колонки. Пересчитывается **только сумма**: количества,
    дата, интервал, причина и тикет — факты, а не деньги, и не меняются. У смены
    пересчитывается и `cost_usd` каждой сессии, и снимок цен `rates` — иначе в строке
    осталась бы старая цена рядом с новой суммой.

    Сумма каждой строки считается `app.money.amount_for` по ценам проекта, то есть той
    же формулой, что и при записи; итог проекта пересобирается суммой строк журнала, а
    не приращением. Повторный пересчёт при неизменных ценах ничего не меняет.
    """
    project = _get_alive_project(db, project_id)
    prices = prices_of(project)

    if kind == MANUAL_KIND:
        expense = _find_expense(db, project, row_id)
        if _prices_are_empty(project):
            raise _reject(NO_PRICES)
        amount = amount_for(_expense_counts(expense), prices)
        if amount > MAX_MANUAL_COST:
            raise _reject(COST_OVERFLOW)
        expense.amount = amount
        total = store_project_total(db, project)
        db.commit()
        db.refresh(expense)
        return ExpenseRecalculated(item=_manual_entry(expense), total=total)

    if kind == SHIFT_KIND:
        shift = _find_shift(db, project, row_id)
        if _prices_are_empty(project):
            raise _reject(NO_PRICES)
        # Сначала считаются все суммы, и только потом что-то меняется: отказ на любой
        # сессии не должен оставить в смене половину нового прайса.
        amounts: list[tuple[UsageSession, Decimal]] = []
        for session in shift.sessions:
            amount = amount_for(_session_counts(session), prices)
            if amount > MAX_COST:
                raise _reject(COST_OVERFLOW)
            amounts.append((session, amount))
        total_cost = sum((amount for _, amount in amounts), Decimal(0))
        if total_cost > MAX_COST:
            raise _reject(COST_OVERFLOW)
        for session, amount in amounts:
            session.cost_usd = amount
        shift.cost_usd = total_cost
        shift.rates = rates_snapshot(project)
        total = store_project_total(db, project)
        db.commit()
        db.refresh(shift)
        return ExpenseRecalculated(item=_shift_entry(shift), total=total)

    raise HTTPException(status.HTTP_404_NOT_FOUND, ROW_NOT_FOUND)


@router.delete(
    "/{kind}/{row_id}",
    response_model=ExpenseDeleted,
    summary="Удаление строки журнала",
    responses={
        status.HTTP_404_NOT_FOUND: {
            "description": (
                f"Проекта нет: «{PROJECT_NOT_FOUND}»; ручной записи, неизвестного вида "
                f"строки или чужой записи нет: «{ROW_NOT_FOUND}»; смены нет или она "
                f"чужого проекта: «{SHIFT_NOT_FOUND}»."
            ),
        },
    },
)
def delete_expense(project_id: int, kind: str, row_id: int, db: DbSession) -> ExpenseDeleted:
    """Удалить строку журнала и пересобрать итог проекта суммой оставшихся строк.

    У смены сначала явно удаляются её сессии, потом сама смена: каскада у внешнего ключа
    `shift_id` нет, и без этого порядка база отклонила бы удаление. Восстановления нет —
    ни мягкого удаления, ни tombstone; откат возможен только дампом базы.

    Цены и токены удалению не нужны: оно не пересчитывает строку, а убирает её.
    """
    project = _get_alive_project(db, project_id)

    if kind == MANUAL_KIND:
        db.delete(_find_expense(db, project, row_id))
    elif kind == SHIFT_KIND:
        shift = _find_shift(db, project, row_id)
        db.execute(delete(UsageSession).where(UsageSession.shift_id == shift.id))
        db.delete(shift)
    else:
        raise HTTPException(status.HTTP_404_NOT_FOUND, ROW_NOT_FOUND)

    total = store_project_total(db, project)
    db.commit()
    return ExpenseDeleted(total=total)
