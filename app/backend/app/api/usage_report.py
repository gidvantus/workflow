"""Ручки отчёта «Куда идёт расход»: машинный приём снимка суток и чтение отчёта.

Отчёт — отдельный аналитический слой, не замена и не дубль журнала расходов. Сборщик
`opencode/usage-actions.mjs` присылает суточную разбивку шагов OpenCode по категориям
действий (`POST /api/projects/{project_id}/usage-actions`, заголовок
`X-Registry-Token`), веб хранит строки в `usage_actions` и отдаёт отчёт
(`GET /api/projects/{project_id}/usage-report`) без токена, как остальные браузерные
ручки. Денег и `total_cost` здесь нет: считаются только шаги и четыре счётчика
токенов, а «объём» строки — их сумма.

**Снимок суток с заменой.** Приём в одной транзакции удаляет строки проекта за
`spent_on` из обеих таблиц (`usage_actions` и `usage_shell_actions`) по всем ключам
(`project_ref_keys`: числовой `str(id)` и код проекта в нижнем регистре) и вставляет
присланные строки под текущим `project_ref(project)`. Повторный `POST` с тем же телом —
идемпотентная замена, а не прибавление; пустой `items` очищает сутки, отсутствие или
`null` в `shell_actions` очищает детализацию shell.

**Порядок проверок — контракт.** Сначала `404 Проект не найден` (проекта нет или он
мягко удалён), потом тело: дата, `items`, строки по порядку (объект, агент, категория,
шаги, токены), повторы пары `(agent, category)`, и только затем `shell_actions` тем же
порядком полей (вид действия вместо категории). Тексты отказов даты, агента и токенов
взяты из `app.api.expenses`, чтобы не заводить вторую копию контракта.

**Доли и сортировки — серверные.** Доля (`share`) — объём строки, делённый на объём
всех отфильтрованных строк, с округлением до четырёх знаков; при нулевом итоге — `0`.
`by_category` и `by_agent` идут по убыванию `share`, затем по имени; `by_day` — по
дате убыв. Внутри агента доли `by_category` считаются от объёма агента, а доли
`shell_actions` — от объёма всех его shell-действий; строки shell-таблицы в остальные
суммы не входят. Нет строк — нули и пустые массивы, а не `404`.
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
    validate_agent_code,
    validate_period_date,
    validate_spent_on,
    validate_token_counts,
    validate_tokens,
)
from app.api.projects import PROJECT_NOT_FOUND, _get_alive_project
from app.api.registry import TOKEN_REJECTED, require_registry_token
from app.db import get_db
from app.models.usage_action import ACTION_CATEGORIES, UsageAction
from app.models.usage_shell_action import SHELL_ACTIONS, UsageShellAction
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
    UsageShellActionRow,
    UsageShellActionsStored,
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
SHELL_ACTIONS_INVALID = "Разбивка shell должна быть списком строк"
TOO_MANY_SHELL_ACTIONS = "Слишком много строк разбивки shell"
SHELL_ITEM_INVALID = "Строка разбивки shell должна быть объектом"
SHELL_AGENT_REQUIRED = "Укажите агента строки разбивки"
SHELL_ACTION_UNKNOWN = "Неизвестный вид shell-действия"
DUPLICATE_SHELL_ACTIONS = "Строки разбивки shell повторяются"

# Сколько строк снимка допустимо в одном POST: сутки OpenCode с запасом укладываются
# в десятки пар «агент × категория», двести — уже ошибка сборщика, а не данные.
# Тот же предел — у детализации shell: пар «агент × вид действия» за сутки ещё меньше.
MAX_ITEMS = 200
# Потолок шагов одной строки: больше миллиона шагов в сутки по паре — ошибка ввода.
STEPS_MAX = 1_000_000


def _reject(detail: str) -> HTTPException:
    """Отказ проверки: `422` с текстом, который показывают дословно."""
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail)


def _validate_steps(value: object) -> int:
    """Шаги строки: `0 ≤ n ≤ 1 000 000`, иначе `422` текстом про целое число.

    Разбор тот же, что у количества токенов (`validate_tokens`), — с потолком шагов и
    своим текстом отказа.
    """
    return validate_tokens(value, limit=STEPS_MAX, detail=STEPS_INVALID)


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


def _validate_shell_actions(raw: object) -> list[dict[str, object]]:
    """Проверить детализацию shell по порядку и вернуть разобранные для вставки.

    Отсутствие и `null` значат пустой список — так старый сборщик и пустой снимок очищают
    детализацию дня. Порядок отказов фиксирован контрактом: форма списка и предел строк,
    затем у каждой строки — объект, агент, вид действия, шаги, токены и только потом
    повтор пары `(agent, action)`.
    """
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise _reject(SHELL_ACTIONS_INVALID)
    if len(raw) > MAX_ITEMS:
        raise _reject(TOO_MANY_SHELL_ACTIONS)
    parsed: list[dict[str, object]] = []
    seen: set[tuple[str, str]] = set()
    for entry in raw:
        if not isinstance(entry, dict):
            raise _reject(SHELL_ITEM_INVALID)
        agent_raw = entry.get("agent")
        if agent_raw is None or (isinstance(agent_raw, str) and not agent_raw.strip()):
            raise _reject(SHELL_AGENT_REQUIRED)
        agent = validate_agent_code(agent_raw)
        if agent is None:
            raise _reject(SHELL_AGENT_REQUIRED)
        action_raw = entry.get("action")
        if not isinstance(action_raw, str) or action_raw not in SHELL_ACTIONS:
            raise _reject(SHELL_ACTION_UNKNOWN)
        steps = _validate_steps(entry.get("steps"))
        tokens = _validate_tokens_block(entry.get("tokens"))
        pair = (agent, action_raw)
        if pair in seen:
            raise _reject(DUPLICATE_SHELL_ACTIONS)
        seen.add(pair)
        parsed.append({"agent": agent, "action": action_raw, "steps": steps, "tokens": tokens})
    return parsed


@dataclass
class _Bucket:
    """Сумма шагов и четырёх счётчиков токенов по одной группе отчёта."""

    steps: int = 0
    tokens_input: int = 0
    tokens_output: int = 0
    tokens_cache_read: int = 0
    tokens_cache_write: int = 0

    def add(self, row: UsageAction | UsageShellAction) -> None:
        """Прибавить строку `usage_actions` или `usage_shell_actions` к группе."""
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
                f"«{TOKENS_INVALID}», «{NO_TOKENS}»; повторы: «{DUPLICATE_ITEMS}»; "
                f"детализация shell: «{SHELL_ACTIONS_INVALID}», «{TOO_MANY_SHELL_ACTIONS}», "
                f"«{SHELL_ITEM_INVALID}», «{SHELL_AGENT_REQUIRED}», «{SHELL_ACTION_UNKNOWN}», "
                f"«{DUPLICATE_SHELL_ACTIONS}»."
            ),
        },
    },
)
def store_usage_actions(
    project_id: int,
    db: DbSession,
    payload: Annotated[Any, Body()] = None,
) -> UsageActionsStored:
    """Заменить снимок суток `spent_on` строками `items` и детализацией shell.

    Сначала `404` живого проекта, потом проверки тела: дата, `items`, затем
    `shell_actions` (отсутствие или `null` — пустой список). Замена идёт одной
    транзакцией: строки этого проекта за день удаляются из обеих таблиц по всем ключам
    (`project_ref_keys`), новые вставляются под текущим `project_ref(project)`; сбой на
    вставке откатит и удаление. Возвращаются отдельные суммы `items` и `shell_actions`.
    """
    project = _get_alive_project(db, project_id)
    body = payload if isinstance(payload, dict) else {}
    spent_on = validate_spent_on(body.get("spent_on"))
    items = _validate_items(body.get("items"))
    shell_actions = _validate_shell_actions(body.get("shell_actions"))

    keys = project_ref_keys(project)
    db.execute(
        delete(UsageAction).where(
            func.lower(UsageAction.project_ref).in_(keys),
            UsageAction.spent_on == spent_on,
        )
    )
    db.execute(
        delete(UsageShellAction).where(
            func.lower(UsageShellAction.project_ref).in_(keys),
            UsageShellAction.spent_on == spent_on,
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
    shell_steps_total = 0
    shell_token_totals = {contract_key: 0 for contract_key, _ in CONTRACT_TOKENS}
    for shell in shell_actions:
        shell_steps = shell["steps"]
        shell_tokens = shell["tokens"]
        assert isinstance(shell_steps, int)
        assert isinstance(shell_tokens, dict)
        shell_steps_total += shell_steps
        for contract_key, column in CONTRACT_TOKENS:
            shell_token_totals[contract_key] += int(shell_tokens[column])
        db.add(
            UsageShellAction(
                project_ref=ref,
                spent_on=spent_on,
                agent=str(shell["agent"]),
                action=str(shell["action"]),
                steps=shell_steps,
                tokens_input=int(shell_tokens["tokens_input"]),
                tokens_output=int(shell_tokens["tokens_output"]),
                tokens_cache_read=int(shell_tokens["tokens_cache_read"]),
                tokens_cache_write=int(shell_tokens["tokens_cache_write"]),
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
        shell_actions=UsageShellActionsStored(
            items=len(shell_actions),
            steps=shell_steps_total,
            tokens=usage_tokens(
                shell_token_totals["in"],
                shell_token_totals["out"],
                shell_token_totals["cacheRead"],
                shell_token_totals["cacheWrite"],
            ),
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
    """Отчёт проекта за период: итоги, категории, агенты с детализацией и дни.

    `from`/`to` — необязательные границы `ГГГГ-ММ-ДД`, обе включительно, проверки и
    тексты — как у журнала расходов. Строки обеих таблиц читаются по всем ключам проекта
    (`project_ref_keys`), иначе разбивка, записанная до присвоения кода, выпала бы.
    Группировка и доли считаются здесь: фронт только показывает числа. Детализация shell
    входит только в `by_agent[].shell_actions` и на остальные суммы не влияет; строки
    детализации для агента, которого нет в `usage_actions`, игнорируются.
    """
    project = _get_alive_project(db, project_id)
    start = validate_period_date(from_date) if from_date is not None else None
    end = validate_period_date(to_date) if to_date is not None else None
    if start is not None and end is not None and start > end:
        raise _reject(PERIOD_ORDER_INVALID)

    keys = project_ref_keys(project)
    query = select(UsageAction).where(func.lower(UsageAction.project_ref).in_(keys))
    if start is not None:
        query = query.where(UsageAction.spent_on >= start)
    if end is not None:
        query = query.where(UsageAction.spent_on <= end)
    rows = list(db.scalars(query))

    shell_query = select(UsageShellAction).where(func.lower(UsageShellAction.project_ref).in_(keys))
    if start is not None:
        shell_query = shell_query.where(UsageShellAction.spent_on >= start)
    if end is not None:
        shell_query = shell_query.where(UsageShellAction.spent_on <= end)
    shell_rows = list(db.scalars(shell_query))

    totals = _Bucket()
    by_category: dict[str, _Bucket] = {}
    by_agent: dict[str, _Bucket] = {}
    by_day: dict[date, _Bucket] = {}
    agent_categories: dict[str, dict[str, _Bucket]] = {}
    for row in rows:
        totals.add(row)
        by_category.setdefault(row.category, _Bucket()).add(row)
        by_agent.setdefault(row.agent, _Bucket()).add(row)
        agent_categories.setdefault(row.agent, {}).setdefault(row.category, _Bucket()).add(row)
        by_day.setdefault(row.spent_on, _Bucket()).add(row)

    agent_shell: dict[str, dict[str, _Bucket]] = {}
    for shell_row in shell_rows:
        agent_shell.setdefault(shell_row.agent, {}).setdefault(shell_row.action, _Bucket()).add(
            shell_row
        )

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
    agent_rows: list[UsageAgentRow] = []
    for agent, bucket in by_agent.items():
        agent_volume = bucket.volume
        inner_categories = [
            UsageCategoryRow(
                category=category,
                steps=inner.steps,
                tokens=inner.tokens(),
                share=_share(inner.volume, agent_volume),
            )
            for category, inner in agent_categories.get(agent, {}).items()
        ]
        inner_categories.sort(key=lambda row: (-row.share, row.category))
        shell_buckets = agent_shell.get(agent, {})
        shell_volume = sum(inner.volume for inner in shell_buckets.values())
        shell_actions = [
            UsageShellActionRow(
                action=action,
                steps=inner.steps,
                tokens=inner.tokens(),
                share=_share(inner.volume, shell_volume),
            )
            for action, inner in shell_buckets.items()
        ]
        shell_actions.sort(key=lambda row: (-row.share, row.action))
        agent_rows.append(
            UsageAgentRow(
                agent=agent,
                steps=bucket.steps,
                tokens=bucket.tokens(),
                share=_share(bucket.volume, total_volume),
                by_category=inner_categories,
                shell_actions=shell_actions,
            )
        )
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
