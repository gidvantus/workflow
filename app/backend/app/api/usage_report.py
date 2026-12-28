"""Ручки отчёта «Куда идёт расход»: машинный приём снимка суток и чтение отчёта.

Отчёт — отдельный аналитический слой, не замена и не дубль журнала расходов. Сборщик
`opencode/usage-actions.mjs` присылает суточную разбивку шагов OpenCode по категориям
действий (`POST /api/projects/{project_id}/usage-actions`, заголовок
`X-Registry-Token`), веб хранит строки в `usage_actions` и отдаёт отчёт
(`GET /api/projects/{project_id}/usage-report`) без токена, как остальные браузерные
ручки. Денег и `total_cost` здесь нет: считаются только шаги и четыре счётчика
токенов, а «объём» строки — их сумма.

**Снимок суток с заменой.** Приём в одной транзакции удаляет все строки проекта за
`spent_on` по всем ключам (`project_ref_keys`: числовой `str(id)` и код проекта в
нижнем регистре) и вставляет присланные строки под текущим `project_ref(project)`.
Повторный `POST` с тем же телом — идемпотентная замена, а не прибавление; пустой
`items` очищает сутки.

**Порядок проверок — контракт.** Сначала `404 Проект не найден` (проекта нет или он
мягко удалён), потом тело: дата, `items`, строки по порядку (объект, агент, категория,
шаги, токены), затем повторы пары `(agent, category)`. Тексты отказов даты, агента и
токенов взяты из `app.api.expenses`, чтобы не заводить вторую копию контракта.

**Доли и сортировки — серверные.** Доля (`share`) — объём строки, делённый на объём
всех отфильтрованных строк, с округлением до четырёх знаков; при нулевом итоге — `0`.
`by_category` и `by_agent` идут по убыванию `share`, затем по имени; `by_day` — по
дате убыв. Нет строк — нули и пустые массивы, а не `404`.
"""

from dataclasses import dataclass
from datetime import date
from typing import Annotated, Any

from fastapi import APIRouter, Body, Depends, HTTPException, Query, status
from pydantic import ValidationError
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.api.expenses import (
    CONTRACT_TOKENS,
    NO_TOKENS,
    PERIOD_DATE_INVALID,
    PERIOD_ORDER_INVALID,
    SPENT_ON_INVALID,
    TOKENS_INVALID,
    TOKENS_PATTERN,
    validate_agent_code,
    validate_period_date,
    validate_spent_on,
    validate_token_counts,
)
from app.api.projects import PROJECT_NOT_FOUND, _get_alive_project
from app.api.registry import TOKEN_REJECTED, require_registry_token
from app.db import get_db
from app.models.usage_action import ACTION_CATEGORIES, UsageAction
from app.project_refs import project_ref, project_ref_keys
from app.schemas.expense import JournalTokensInput
from app.schemas.usage import UsageTokens, usage_tokens
from app.schemas.usage_report import (
    UsageActionsStored,
    UsageAgentRow,
    UsageCategoryRow,
    UsageDayRow,
    UsageReport,
    UsageReportTotals,
)

router = APIRouter(prefix="/api/projects/{project_id}", tags=["usage-report"])

DbSession = Annotated[Session, Depends(get_db)]

# Тексты отказов — часть контракта: фронт и сборщик читают их дословно.
ITEMS_INVALID = "Разбивка должна быть списком строк"
TOO_MANY_ITEMS = "Слишком много строк разбивки"
ITEM_INVALID = "Строка разбивки должна быть объектом"
AGENT_REQUIRED = "Укажите агента строки разбивки"
CATEGORY_UNKNOWN = "Неизвестная категория действия"
STEPS_INVALID = "Количество шагов указывается целым неотрицательным числом"
DUPLICATE_ITEMS = "Строки разбивки повторяются"

# Сколько строк снимка допустимо в одном POST: сутки OpenCode с запасом укладываются
# в десятки пар «агент × категория», двести — уже ошибка сборщика, а не данные.
MAX_ITEMS = 200
# Потолок шагов одной строки: больше миллиона шагов в сутки по паре — ошибка ввода.
STEPS_MAX = 1_000_000
STEPS_MAX_DIGITS = len(str(STEPS_MAX))


def _reject(detail: str) -> HTTPException:
    """Отказ проверки: `422` с текстом, который показывают дословно."""
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail)


def _validate_steps(value: object) -> int:
    """Шаги строки: `0 ≤ n ≤ 1 000 000`, иначе `422` текстом про целое число.

    Разбор тот же, что у количества токенов (`validate_tokens`): булево и `None`
    отказывают, дробное только с нулевой дробной частью, строка из цифр — до потолка
    длины, чтобы Python не упал на разборе сверхдлинной строки.
    """
    if isinstance(value, bool) or value is None:
        raise _reject(STEPS_INVALID)
    if isinstance(value, float):
        if not value.is_integer():
            raise _reject(STEPS_INVALID)
        number = int(value)
    elif isinstance(value, int):
        number = value
    elif isinstance(value, str):
        text = value.strip()
        if not TOKENS_PATTERN.match(text) or len(text) > STEPS_MAX_DIGITS:
            raise _reject(STEPS_INVALID)
        number = int(text)
    else:
        raise _reject(STEPS_INVALID)
    if number < 0 or number > STEPS_MAX:
        raise _reject(STEPS_INVALID)
    return number


def _validate_tokens_block(raw: object) -> dict[str, int]:
    """Четыре количества строки по именам колонок или отказ `422`.

    Нет блока или все поля пусты — «Укажите хотя бы одно количество токенов»; пропуск
    отдельного поля и нечисловой формат — текст про количество из `validate_tokens`;
    все четыре нуля — снова «Укажите хотя бы одно количество токенов».
    """
    if raw is None:
        raise _reject(NO_TOKENS)
    if not isinstance(raw, dict):
        raise _reject(TOKENS_INVALID)
    try:
        block = JournalTokensInput.model_validate(raw)
    except ValidationError:
        raise _reject(TOKENS_INVALID) from None
    counts = validate_token_counts(block)
    if all(value == 0 for value in counts.values()):
        raise _reject(NO_TOKENS)
    return counts


def _validate_items(raw: object) -> list[dict[str, object]]:
    """Проверить строки снимка по порядку и вернуть разобранные для вставки.

    Порядок отказов фиксирован контрактом: сначала форма списка и предел строк, затем
    у каждой строки — объект, агент, категория, шаги, токены и только потом повтор
    пары `(agent, category)`.
    """
    if not isinstance(raw, list):
        raise _reject(ITEMS_INVALID)
    if len(raw) > MAX_ITEMS:
        raise _reject(TOO_MANY_ITEMS)
    parsed: list[dict[str, object]] = []
    seen: set[tuple[str, str]] = set()
    for entry in raw:
        if not isinstance(entry, dict):
            raise _reject(ITEM_INVALID)
        agent_raw = entry.get("agent")
        if agent_raw is None or (isinstance(agent_raw, str) and not agent_raw.strip()):
            raise _reject(AGENT_REQUIRED)
        agent = validate_agent_code(agent_raw)
        if agent is None:
            raise _reject(AGENT_REQUIRED)
        category_raw = entry.get("category")
        if not isinstance(category_raw, str) or category_raw not in ACTION_CATEGORIES:
            raise _reject(CATEGORY_UNKNOWN)
        steps = _validate_steps(entry.get("steps"))
        tokens = _validate_tokens_block(entry.get("tokens"))
        pair = (agent, category_raw)
        if pair in seen:
            raise _reject(DUPLICATE_ITEMS)
        seen.add(pair)
        parsed.append({"agent": agent, "category": category_raw, "steps": steps, "tokens": tokens})
    return parsed


@dataclass
class _Bucket:
    """Сумма шагов и четырёх счётчиков токенов по одной группе отчёта."""

    steps: int = 0
    tokens_input: int = 0
    tokens_output: int = 0
    tokens_cache_read: int = 0
    tokens_cache_write: int = 0

    def add(self, row: UsageAction) -> None:
        """Прибавить строку `usage_actions` к группе."""
        self.steps += row.steps
        self.tokens_input += row.tokens_input
        self.tokens_output += row.tokens_output
        self.tokens_cache_read += row.tokens_cache_read
        self.tokens_cache_write += row.tokens_cache_write

    @property
    def volume(self) -> int:
        """Объём группы — сумма четырёх счётчиков токенов."""
        return (
            self.tokens_input
            + self.tokens_output
            + self.tokens_cache_read
            + self.tokens_cache_write
        )

    def tokens(self) -> UsageTokens:
        """Блок токенов в форме контракта: ключи `in/out/cacheRead/cacheWrite`."""
        return usage_tokens(
            self.tokens_input,
            self.tokens_output,
            self.tokens_cache_read,
            self.tokens_cache_write,
        )


def _share(volume: int, total_volume: int) -> float:
    """Доля объёма группы в общем объёме, дробь 0..1 с четырьмя знаками.

    При нулевом общем объёме доля — `0`: делить не на что, а отчёт всё равно не
    отказывает.
    """
    if total_volume <= 0:
        return 0.0
    return round(volume / total_volume, 4)


@router.post(
    "/usage-actions",
    response_model=UsageActionsStored,
    summary="Снимок суток разбивки действий OpenCode (с заменой)",
    dependencies=[Depends(require_registry_token)],
    responses={
        status.HTTP_401_UNAUTHORIZED: {"description": f"Нет токена: «{TOKEN_REJECTED}»."},
        status.HTTP_404_NOT_FOUND: {"description": f"Проекта нет: «{PROJECT_NOT_FOUND}»."},
        status.HTTP_422_UNPROCESSABLE_CONTENT: {
            "description": (
                f"Дата не по формату: «{SPENT_ON_INVALID}»; список строк: «{ITEMS_INVALID}», "
                f"«{TOO_MANY_ITEMS}», «{ITEM_INVALID}»; агент: «{AGENT_REQUIRED}», "
                f"«Код агента: латиница, цифры и дефис», «Код агента длиннее 50 символов»; "
                f"категория: «{CATEGORY_UNKNOWN}»; шаги: «{STEPS_INVALID}»; токены: "
                f"«{TOKENS_INVALID}», «{NO_TOKENS}»; повторы: «{DUPLICATE_ITEMS}»."
            ),
        },
    },
)
def store_usage_actions(
    project_id: int,
    db: DbSession,
    payload: Annotated[Any, Body()] = None,
) -> UsageActionsStored:
    """Заменить снимок суток `spent_on` строками `items` и вернуть сумму сохранённого.

    Сначала `404` живого проекта, потом проверки тела. Замена идёт одной транзакцией:
    строки этого проекта за день удаляются по всем ключам (`project_ref_keys`), новые
    вставляются под текущим `project_ref(project)`; сбой на вставке откатит и удаление.
    """
    project = _get_alive_project(db, project_id)
    body = payload if isinstance(payload, dict) else {}
    spent_on = validate_spent_on(body.get("spent_on"))
    items = _validate_items(body.get("items"))

    keys = project_ref_keys(project)
    db.execute(
        delete(UsageAction).where(
            func.lower(UsageAction.project_ref).in_(keys),
            UsageAction.spent_on == spent_on,
        )
    )
    ref = project_ref(project)
    steps_total = 0
    token_totals = {contract_key: 0 for contract_key, _ in CONTRACT_TOKENS}
    for item in items:
        steps = item["steps"]
        tokens = item["tokens"]
        assert isinstance(steps, int)
        assert isinstance(tokens, dict)
        steps_total += steps
        for contract_key, column in CONTRACT_TOKENS:
            token_totals[contract_key] += int(tokens[column])
        db.add(
            UsageAction(
                project_ref=ref,
                spent_on=spent_on,
                agent=str(item["agent"]),
                category=str(item["category"]),
                steps=steps,
                tokens_input=int(tokens["tokens_input"]),
                tokens_output=int(tokens["tokens_output"]),
                tokens_cache_read=int(tokens["tokens_cache_read"]),
                tokens_cache_write=int(tokens["tokens_cache_write"]),
            )
        )
    db.commit()
    return UsageActionsStored(
        spent_on=spent_on,
        items=len(items),
        steps=steps_total,
        tokens=usage_tokens(
            token_totals["in"],
            token_totals["out"],
            token_totals["cacheRead"],
            token_totals["cacheWrite"],
        ),
    )


@router.get(
    "/usage-report",
    response_model=UsageReport,
    summary="Отчёт «Куда идёт расход»: категории, агенты и дни",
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
def read_usage_report(
    project_id: int,
    db: DbSession,
    from_date: Annotated[str | None, Query(alias="from")] = None,
    to_date: Annotated[str | None, Query(alias="to")] = None,
) -> UsageReport:
    """Отчёт проекта за период: итоги, категории, агенты и дни.

    `from`/`to` — необязательные границы `ГГГГ-ММ-ДД`, обе включительно, проверки и
    тексты — как у журнала расходов. Строки читаются по всем ключам проекта
    (`project_ref_keys`), иначе разбивка, записанная до присвоения кода, выпала бы.
    Группировка и доли считаются здесь: фронт только показывает числа.
    """
    project = _get_alive_project(db, project_id)
    start = validate_period_date(from_date) if from_date is not None else None
    end = validate_period_date(to_date) if to_date is not None else None
    if start is not None and end is not None and start > end:
        raise _reject(PERIOD_ORDER_INVALID)

    query = select(UsageAction).where(
        func.lower(UsageAction.project_ref).in_(project_ref_keys(project))
    )
    if start is not None:
        query = query.where(UsageAction.spent_on >= start)
    if end is not None:
        query = query.where(UsageAction.spent_on <= end)
    rows = list(db.scalars(query))

    totals = _Bucket()
    by_category: dict[str, _Bucket] = {}
    by_agent: dict[str, _Bucket] = {}
    by_day: dict[date, _Bucket] = {}
    for row in rows:
        totals.add(row)
        by_category.setdefault(row.category, _Bucket()).add(row)
        by_agent.setdefault(row.agent, _Bucket()).add(row)
        by_day.setdefault(row.spent_on, _Bucket()).add(row)

    total_volume = totals.volume
    category_rows = [
        UsageCategoryRow(
            category=category,
            steps=bucket.steps,
            tokens=bucket.tokens(),
            share=_share(bucket.volume, total_volume),
        )
        for category, bucket in by_category.items()
    ]
    category_rows.sort(key=lambda row: (-row.share, row.category))
    agent_rows = [
        UsageAgentRow(
            agent=agent,
            steps=bucket.steps,
            tokens=bucket.tokens(),
            share=_share(bucket.volume, total_volume),
        )
        for agent, bucket in by_agent.items()
    ]
    agent_rows.sort(key=lambda row: (-row.share, row.agent))
    day_rows = [
        UsageDayRow(spent_on=day, steps=bucket.steps, tokens=bucket.tokens())
        for day, bucket in sorted(by_day.items(), key=lambda pair: pair[0], reverse=True)
    ]
    return UsageReport(
        totals=UsageReportTotals(steps=totals.steps, tokens=totals.tokens()),
        by_category=category_rows,
        by_agent=agent_rows,
        by_day=day_rows,
    )
