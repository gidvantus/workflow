"""Отчёт «Куда идёт расход»: приём снимка суток и чтение разбивки по категориям.

Живой PostgreSQL тестам не нужна: `get_db` подменяется на SQLite в памяти, таблицы
создаются из метаданных моделей (общий движок — в `conftest.py`). `POST` закрыт
`X-Registry-Token` и заменяет снимок суток целиком (по всем ключам проекта), `GET`
без токена считает итоги, доли и порядок строк. Тексты отказов — часть контракта, их
проверяем дословно.
"""

from collections.abc import Iterator
from datetime import date
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session, sessionmaker

from app import main
from app.api import usage_report as api
from app.api.expenses import (
    NO_TOKENS,
    PERIOD_DATE_INVALID,
    PERIOD_ORDER_INVALID,
    SPENT_ON_INVALID,
    TOKENS_INVALID,
    validate_agent_code,
)
from app.config import Settings, get_settings
from app.models.usage_action import UsageAction
from app.models.usage_shell_action import SHELL_ACTIONS, UsageShellAction

TOKEN = "stand-token"
AUTH = {"X-Registry-Token": TOKEN}

ZERO_TOKENS = {"in": 0, "out": 0, "cacheRead": 0, "cacheWrite": 0}


@pytest.fixture(name="machine")
def machine_fixture(client: TestClient) -> Iterator[TestClient]:
    """Клиент с токеном реестра: им сборщик присылает снимок суток."""
    main.app.dependency_overrides[get_settings] = lambda: Settings(
        database_url="sqlite://", registry_token=TOKEN
    )
    try:
        yield client
    finally:
        main.app.dependency_overrides.pop(get_settings, None)


def _create_project(
    client: TestClient,
    *,
    name: str = "Workflow",
    repo_url: str = "gidvantus/workflow",
    code: str | None = None,
) -> dict[str, Any]:
    """Создать проект и вернуть тело ответа."""
    payload: dict[str, Any] = {
        "name": name,
        "description": "Отдел разработки",
        "repo_url": repo_url,
    }
    if code is not None:
        payload["code"] = code
    response = client.post("/api/projects", json=payload)
    assert response.status_code == 201, response.text
    body: dict[str, Any] = response.json()
    return body


def _assign_code(client: TestClient, project_id: int, code: str) -> None:
    """Присвоить проекту код: ключ проекта в реестре меняется с `str(id)` на код."""
    response = client.patch(f"/api/projects/{project_id}", json={"code": code})
    assert response.status_code == 200, response.text


def _tokens(
    in_: int = 100,
    out: int = 0,
    cacheRead: int = 0,
    cacheWrite: int = 0,
) -> dict[str, int]:
    """Четыре количества строки: по умолчанию ненулевой вход, остальные нули."""
    return {"in": in_, "out": out, "cacheRead": cacheRead, "cacheWrite": cacheWrite}


def _row(
    *,
    agent: Any = "build",
    category: Any = "research",
    steps: Any = 1,
    tokens: Any = None,
    **overrides: Any,
) -> dict[str, Any]:
    """Строка снимка: поля можно подменять, включая удаление ключа через sentinel."""
    row: dict[str, Any] = {
        "agent": agent,
        "category": category,
        "steps": steps,
        "tokens": _tokens() if tokens is None else tokens,
    }
    for key, value in overrides.items():
        if value is _MISSING:
            row.pop(key, None)
        else:
            row[key] = value
    return row


_MISSING: Any = object()


def _shell_row(
    *,
    agent: Any = "build",
    action: Any = "utility",
    steps: Any = 1,
    tokens: Any = None,
    **overrides: Any,
) -> dict[str, Any]:
    """Строка детализации shell: поля можно подменять, удаление — через sentinel."""
    row: dict[str, Any] = {
        "agent": agent,
        "action": action,
        "steps": steps,
        "tokens": _tokens() if tokens is None else tokens,
    }
    for key, value in overrides.items():
        if value is _MISSING:
            row.pop(key, None)
        else:
            row[key] = value
    return row


def _body(
    spent_on: Any = "2026-12-28",
    items: Any = None,
    shell_actions: Any = _MISSING,
) -> dict[str, Any]:
    """Тело снимка суток."""
    body: dict[str, Any] = {
        "spent_on": spent_on,
        "items": [_row()] if items is None else items,
    }
    if shell_actions is not _MISSING:
        body["shell_actions"] = shell_actions
    return body


def _post(
    machine: TestClient,
    project_id: int,
    *,
    spent_on: str = "2026-12-28",
    items: list[dict[str, Any]] | None = None,
    shell_actions: Any = _MISSING,
) -> Any:
    """Отправить снимок суток под токеном."""
    body = _body(spent_on=spent_on, items=items, shell_actions=shell_actions)
    return machine.post(
        f"/api/projects/{project_id}/usage-actions",
        json=body,
        headers=AUTH,
    )


def _post_ok(
    machine: TestClient,
    project_id: int,
    *,
    spent_on: str = "2026-12-28",
    items: list[dict[str, Any]] | None = None,
    shell_actions: Any = _MISSING,
) -> dict[str, Any]:
    response = _post(
        machine,
        project_id,
        spent_on=spent_on,
        items=items,
        shell_actions=shell_actions,
    )
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()
    return body


def _report(
    client: TestClient,
    project_id: int,
    *,
    from_date: str | None = None,
    to_date: str | None = None,
) -> dict[str, Any]:
    params: dict[str, str] = {}
    if from_date is not None:
        params["from"] = from_date
    if to_date is not None:
        params["to"] = to_date
    response = client.get(f"/api/projects/{project_id}/usage-report", params=params)
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()
    return body


def _empty_report() -> dict[str, Any]:
    return {
        "totals": {"steps": 0, "tokens": dict(ZERO_TOKENS)},
        "by_category": [],
        "by_agent": [],
        "by_day": [],
    }


# ── POST: токен, проект, отказы ─────────────────────────────────────────────


def test_post_without_or_with_wrong_token_is_401(client: TestClient, machine: TestClient) -> None:
    """Без заголовка и с чужим токеном — `401` и ни одной сохранённой строки."""
    project = _create_project(client)
    url = f"/api/projects/{project['id']}/usage-actions"

    missing = client.post(url, json=_body())
    assert missing.status_code == 401
    assert missing.json()["detail"] == "Токен реестра не принят"

    wrong = client.post(url, json=_body(), headers={"X-Registry-Token": "bad"})
    assert wrong.status_code == 401
    assert wrong.json()["detail"] == "Токен реестра не принят"

    assert _report(client, project["id"]) == _empty_report()


def test_post_returns_404_for_unknown_and_deleted_project_before_body(
    client: TestClient, machine: TestClient
) -> None:
    """`404` проекта важнее проверок тела: у несуществующего проекта не бывает «кривой даты»."""
    broken = {"spent_on": "05.11.2026", "items": "мусор"}
    unknown = machine.post("/api/projects/999/usage-actions", json=broken, headers=AUTH)
    assert unknown.status_code == 404
    assert unknown.json()["detail"] == "Проект не найден"

    project = _create_project(client)
    client.delete(f"/api/projects/{project['id']}")
    deleted = machine.post(
        f"/api/projects/{project['id']}/usage-actions", json=broken, headers=AUTH
    )
    assert deleted.status_code == 404
    assert deleted.json()["detail"] == "Проект не найден"


@pytest.mark.parametrize(
    "spent_on",
    ["05.11.2026", "2026-11-5", "2026-02-30", "2026-13-01", "", "вчера", None, 20261228],
)
def test_post_bad_date_refuses(client: TestClient, machine: TestClient, spent_on: Any) -> None:
    project = _create_project(client)
    response = _post(machine, project["id"], spent_on=spent_on)
    assert response.status_code == 422
    assert response.json()["detail"] == SPENT_ON_INVALID
    assert _report(client, project["id"]) == _empty_report()


@pytest.mark.parametrize(
    "body",
    [
        {"spent_on": "2026-12-28"},
        {"spent_on": "2026-12-28", "items": None},
        {"spent_on": "2026-12-28", "items": {}},
        {"spent_on": "2026-12-28", "items": "строка"},
        {"spent_on": "2026-12-28", "items": 5},
    ],
)
def test_post_items_not_list_refuses(
    client: TestClient, machine: TestClient, body: dict[str, Any]
) -> None:
    project = _create_project(client)
    response = machine.post(f"/api/projects/{project['id']}/usage-actions", json=body, headers=AUTH)
    assert response.status_code == 422
    assert response.json()["detail"] == api.ITEMS_INVALID


def test_post_too_many_items_refuses(client: TestClient, machine: TestClient) -> None:
    project = _create_project(client)
    items = [_row(agent=f"agent-{index}", category="research") for index in range(201)]
    response = _post(machine, project["id"], items=items)
    assert response.status_code == 422
    assert response.json()["detail"] == api.TOO_MANY_ITEMS
    assert _report(client, project["id"]) == _empty_report()


@pytest.mark.parametrize("item", [1, "строка", None, ["x"]])
def test_post_item_not_object_refuses(client: TestClient, machine: TestClient, item: Any) -> None:
    project = _create_project(client)
    response = _post(machine, project["id"], items=[item])
    assert response.status_code == 422
    assert response.json()["detail"] == api.ITEM_INVALID


@pytest.mark.parametrize("agent", [_MISSING, None, "", "   "])
def test_post_agent_required_refuses(client: TestClient, machine: TestClient, agent: Any) -> None:
    project = _create_project(client)
    row = _row()
    if agent is _MISSING:
        row.pop("agent")
    else:
        row["agent"] = agent
    response = _post(machine, project["id"], items=[row])
    assert response.status_code == 422
    assert response.json()["detail"] == api.AGENT_REQUIRED


@pytest.mark.parametrize(
    ("agent", "detail"),
    [
        ("Build", "Код агента: латиница, цифры и дефис"),
        ("build_agent", "Код агента: латиница, цифры и дефис"),
        ("строитель", "Код агента: латиница, цифры и дефис"),
        ("-build", "Код агента: латиница, цифры и дефис"),
        (123, "Код агента: латиница, цифры и дефис"),
        ("a" * 51, "Код агента длиннее 50 символов"),
    ],
)
def test_post_agent_format_refuses(
    client: TestClient, machine: TestClient, agent: Any, detail: str
) -> None:
    project = _create_project(client)
    response = _post(machine, project["id"], items=[_row(agent=agent)])
    assert response.status_code == 422
    assert response.json()["detail"] == detail


@pytest.mark.parametrize("category", [_MISSING, None, "unknown", "Research", 5])
def test_post_unknown_category_refuses(
    client: TestClient, machine: TestClient, category: Any
) -> None:
    project = _create_project(client)
    row = _row()
    if category is _MISSING:
        row.pop("category")
    else:
        row["category"] = category
    response = _post(machine, project["id"], items=[row])
    assert response.status_code == 422
    assert response.json()["detail"] == api.CATEGORY_UNKNOWN


@pytest.mark.parametrize(
    "steps", [_MISSING, None, -1, 1_000_001, 12.5, 1.5, "abc", "1 500", True, [1]]
)
def test_post_bad_steps_refuses(client: TestClient, machine: TestClient, steps: Any) -> None:
    project = _create_project(client)
    row = _row()
    if steps is _MISSING:
        row.pop("steps")
    else:
        row["steps"] = steps
    response = _post(machine, project["id"], items=[row])
    assert response.status_code == 422
    assert response.json()["detail"] == api.STEPS_INVALID


@pytest.mark.parametrize("steps", [0, 1_000_000, 1_000_000.0, "42"])
def test_post_accepts_steps_within_range(
    client: TestClient, machine: TestClient, steps: Any
) -> None:
    """Границы `0…1 000 000` включены; целое во `float` и строке цифр разбирается."""
    project = _create_project(client)
    response = _post(machine, project["id"], items=[_row(steps=steps)])
    assert response.status_code == 200, response.text


@pytest.mark.parametrize(
    "tokens",
    [
        _MISSING,
        None,
        {},
        {"in": None, "out": None, "cacheRead": None, "cacheWrite": None},
        {"in": 0, "out": 0, "cacheRead": 0, "cacheWrite": 0},
    ],
)
def test_post_missing_or_zero_tokens_refuses(
    client: TestClient, machine: TestClient, tokens: Any
) -> None:
    project = _create_project(client)
    row = _row()
    if tokens is _MISSING:
        row.pop("tokens")
    else:
        row["tokens"] = tokens
    response = _post(machine, project["id"], items=[row])
    assert response.status_code == 422
    assert response.json()["detail"] == NO_TOKENS


@pytest.mark.parametrize(
    "tokens",
    [
        "не блок",
        [1, 2],
        {"in": 5},
        {"in": 5, "out": 0, "cacheRead": 0},
        {"in": "abc", "out": 0, "cacheRead": 0, "cacheWrite": 0},
        {"in": 12.5, "out": 0, "cacheRead": 0, "cacheWrite": 0},
        {"in": "1 500", "out": 0, "cacheRead": 0, "cacheWrite": 0},
        {"in": True, "out": 0, "cacheRead": 0, "cacheWrite": 0},
        {"in": None, "out": 1, "cacheRead": 0, "cacheWrite": 0},
        {"in": {"x": 1}, "out": 0, "cacheRead": 0, "cacheWrite": 0},
    ],
)
def test_post_bad_tokens_refuses(client: TestClient, machine: TestClient, tokens: Any) -> None:
    project = _create_project(client)
    response = _post(machine, project["id"], items=[_row(tokens=tokens)])
    assert response.status_code == 422
    assert response.json()["detail"] == TOKENS_INVALID


def test_post_duplicate_agent_category_refuses(client: TestClient, machine: TestClient) -> None:
    """Две строки с одной парой `(agent, category)` — отказ, даже если агент с пробелами."""
    project = _create_project(client)
    response = _post(
        machine,
        project["id"],
        items=[
            _row(agent="build", category="research"),
            _row(agent=" build ", category="research"),
        ],
    )
    assert response.status_code == 422
    assert response.json()["detail"] == api.DUPLICATE_ITEMS
    assert _report(client, project["id"]) == _empty_report()


def test_validate_agent_code_unchanged() -> None:
    """Текст и правило агента — из `expenses.validate_agent_code`, а не своя копия."""
    assert validate_agent_code("build") == "build"


# ── POST: замена суток и суммы ──────────────────────────────────────────────


def test_post_returns_sums_and_replaces_snapshot(client: TestClient, machine: TestClient) -> None:
    """Повторный POST заменяет сутки целиком, а не прибавляет вторые строки."""
    project = _create_project(client)
    first = _post_ok(
        machine,
        project["id"],
        spent_on="2026-12-28",
        items=[
            _row(agent="build", category="research", steps=2, tokens=_tokens(in_=100, out=10)),
            _row(agent="plan", category="edit", steps=1, tokens=_tokens(in_=50, cacheRead=5)),
        ],
    )
    assert first == {
        "spent_on": "2026-12-28",
        "items": 2,
        "steps": 3,
        "tokens": {"in": 150, "out": 10, "cacheRead": 5, "cacheWrite": 0},
        "shell_actions": {"items": 0, "steps": 0, "tokens": dict(ZERO_TOKENS)},
    }

    second = _post_ok(
        machine,
        project["id"],
        spent_on="2026-12-28",
        items=[_row(agent="build", category="shell", steps=4, tokens=_tokens(in_=7, out=3))],
    )
    assert second == {
        "spent_on": "2026-12-28",
        "items": 1,
        "steps": 4,
        "tokens": {"in": 7, "out": 3, "cacheRead": 0, "cacheWrite": 0},
        "shell_actions": {"items": 0, "steps": 0, "tokens": dict(ZERO_TOKENS)},
    }

    report = _report(client, project["id"])
    assert report["totals"] == {
        "steps": 4,
        "tokens": {"in": 7, "out": 3, "cacheRead": 0, "cacheWrite": 0},
    }
    assert [row["category"] for row in report["by_category"]] == ["shell"]
    assert [row["agent"] for row in report["by_agent"]] == ["build"]
    assert [row["spent_on"] for row in report["by_day"]] == ["2026-12-28"]


def test_post_empty_items_clears_day(client: TestClient, machine: TestClient) -> None:
    """Пустой `items` — допустимый снимок суток: день очищается, ответ нулевой."""
    project = _create_project(client)
    _post_ok(machine, project["id"], spent_on="2026-12-28")

    cleared = _post_ok(machine, project["id"], spent_on="2026-12-28", items=[])
    assert cleared == {
        "spent_on": "2026-12-28",
        "items": 0,
        "steps": 0,
        "tokens": dict(ZERO_TOKENS),
        "shell_actions": {"items": 0, "steps": 0, "tokens": dict(ZERO_TOKENS)},
    }
    assert _report(client, project["id"]) == _empty_report()


def test_post_replaces_only_its_day_and_project(client: TestClient, machine: TestClient) -> None:
    """Замена суток не трогает соседний день того же проекта и тот же день чужого."""
    first = _create_project(client)
    second = _create_project(client, name="Другой", repo_url="gidvantus/other")
    _post_ok(machine, first["id"], spent_on="2026-12-27", items=[_row(steps=5)])
    _post_ok(machine, first["id"], spent_on="2026-12-28", items=[_row(steps=2)])
    _post_ok(machine, second["id"], spent_on="2026-12-28", items=[_row(steps=7)])

    _post_ok(machine, first["id"], spent_on="2026-12-28", items=[_row(category="edit", steps=1)])

    first_report = _report(client, first["id"])
    assert [(row["spent_on"], row["steps"]) for row in first_report["by_day"]] == [
        ("2026-12-28", 1),
        ("2026-12-27", 5),
    ]
    second_report = _report(client, second["id"])
    assert [(row["spent_on"], row["steps"]) for row in second_report["by_day"]] == [
        ("2026-12-28", 7)
    ]


# ── GET: суммы, доли, порядок и фильтр ─────────────────────────────────────


def test_get_empty_report_returns_zeros_and_empty_lists(client: TestClient) -> None:
    project = _create_project(client)
    assert _report(client, project["id"]) == _empty_report()


def test_get_returns_404_for_unknown_and_deleted_project(client: TestClient) -> None:
    unknown = client.get("/api/projects/999/usage-report?from=мусор")
    assert unknown.status_code == 404
    assert unknown.json()["detail"] == "Проект не найден"

    project = _create_project(client)
    client.delete(f"/api/projects/{project['id']}")
    deleted = client.get(f"/api/projects/{project['id']}/usage-report")
    assert deleted.status_code == 404
    assert deleted.json()["detail"] == "Проект не найден"


@pytest.mark.parametrize(
    "params",
    [
        {"from": "05.12.2026"},
        {"to": "2026-12-5"},
        {"from": "2026-02-30"},
        {"to": ""},
    ],
)
def test_get_bad_period_date_refuses(client: TestClient, params: dict[str, str]) -> None:
    project = _create_project(client)
    response = client.get(f"/api/projects/{project['id']}/usage-report", params=params)
    assert response.status_code == 422
    assert response.json()["detail"] == PERIOD_DATE_INVALID


def test_get_period_start_after_end_refuses(client: TestClient) -> None:
    project = _create_project(client)
    response = client.get(
        f"/api/projects/{project['id']}/usage-report",
        params={"from": "2026-12-28", "to": "2026-12-27"},
    )
    assert response.status_code == 422
    assert response.json()["detail"] == PERIOD_ORDER_INVALID


def test_get_totals_shares_and_order(client: TestClient, machine: TestClient) -> None:
    """Суммы, доли и порядок трёх разрезов: доли от объёма, сортировка серверная."""
    project = _create_project(client)
    _post_ok(
        machine,
        project["id"],
        spent_on="2026-12-03",
        items=[
            _row(
                agent="build",
                category="research",
                steps=2,
                tokens=_tokens(in_=400, out=100, cacheRead=80, cacheWrite=20),
            ),
            _row(
                agent="build",
                category="edit",
                steps=1,
                tokens=_tokens(in_=150, out=30, cacheRead=10, cacheWrite=10),
            ),
            _row(
                agent="plan",
                category="research",
                steps=1,
                tokens=_tokens(in_=100, out=40, cacheRead=50, cacheWrite=10),
            ),
        ],
    )
    _post_ok(
        machine,
        project["id"],
        spent_on="2026-12-02",
        items=[
            _row(
                agent="plan",
                category="research",
                steps=5,
                tokens=_tokens(in_=300, out=100, cacheRead=80, cacheWrite=20),
            ),
        ],
    )

    report = _report(client, project["id"])
    assert report["totals"] == {
        "steps": 9,
        "tokens": {"in": 950, "out": 270, "cacheRead": 220, "cacheWrite": 60},
    }
    assert report["by_category"] == [
        {
            "category": "research",
            "steps": 8,
            "tokens": {"in": 800, "out": 240, "cacheRead": 210, "cacheWrite": 50},
            "share": 0.8667,
        },
        {
            "category": "edit",
            "steps": 1,
            "tokens": {"in": 150, "out": 30, "cacheRead": 10, "cacheWrite": 10},
            "share": 0.1333,
        },
    ]
    assert report["by_agent"] == [
        {
            "agent": "build",
            "steps": 3,
            "tokens": {"in": 550, "out": 130, "cacheRead": 90, "cacheWrite": 30},
            "share": 0.5333,
            "by_category": [
                {
                    "category": "research",
                    "steps": 2,
                    "tokens": {"in": 400, "out": 100, "cacheRead": 80, "cacheWrite": 20},
                    "share": 0.75,
                },
                {
                    "category": "edit",
                    "steps": 1,
                    "tokens": {"in": 150, "out": 30, "cacheRead": 10, "cacheWrite": 10},
                    "share": 0.25,
                },
            ],
            "shell_actions": [],
        },
        {
            "agent": "plan",
            "steps": 6,
            "tokens": {"in": 400, "out": 140, "cacheRead": 130, "cacheWrite": 30},
            "share": 0.4667,
            "by_category": [
                {
                    "category": "research",
                    "steps": 6,
                    "tokens": {"in": 400, "out": 140, "cacheRead": 130, "cacheWrite": 30},
                    "share": 1.0,
                },
            ],
            "shell_actions": [],
        },
    ]
    assert report["by_day"] == [
        {
            "spent_on": "2026-12-03",
            "steps": 4,
            "tokens": {"in": 650, "out": 170, "cacheRead": 140, "cacheWrite": 40},
        },
        {
            "spent_on": "2026-12-02",
            "steps": 5,
            "tokens": {"in": 300, "out": 100, "cacheRead": 80, "cacheWrite": 20},
        },
    ]


def test_get_sorts_ties_by_name(client: TestClient, machine: TestClient) -> None:
    """Равные доли упорядочены по имени: категории и агенты — по возрастанию."""
    project = _create_project(client)
    _post_ok(
        machine,
        project["id"],
        items=[
            _row(agent="zeta", category="shell", steps=1, tokens=_tokens(in_=100)),
            _row(agent="alpha", category="github", steps=1, tokens=_tokens(in_=100)),
        ],
    )

    report = _report(client, project["id"])
    assert [row["category"] for row in report["by_category"]] == ["github", "shell"]
    assert [row["agent"] for row in report["by_agent"]] == ["alpha", "zeta"]
    assert [row["share"] for row in report["by_category"]] == [0.5, 0.5]
    assert [row["share"] for row in report["by_agent"]] == [0.5, 0.5]


def test_get_rounds_share_to_four_places(client: TestClient, machine: TestClient) -> None:
    project = _create_project(client)
    _post_ok(
        machine,
        project["id"],
        items=[
            _row(agent="build", category="research", tokens=_tokens(in_=1)),
            _row(agent="build", category="edit", tokens=_tokens(in_=2)),
        ],
    )

    report = _report(client, project["id"])
    assert [row["share"] for row in report["by_category"]] == [0.6667, 0.3333]


def test_get_zero_total_share_is_zero(
    client: TestClient, machine: TestClient, session_factory: sessionmaker[Session]
) -> None:
    """Нулевой объём — доля `0`, а не деление на ноль (строки без токенов не из POST)."""
    project = _create_project(client)
    with session_factory() as session:
        session.add(
            UsageAction(
                project_ref=str(project["id"]),
                spent_on=date(2026, 12, 28),
                agent="build",
                category="research",
                steps=2,
                tokens_input=0,
                tokens_output=0,
                tokens_cache_read=0,
                tokens_cache_write=0,
            )
        )
        session.commit()

    report = _report(client, project["id"])
    assert report["totals"]["steps"] == 2
    assert report["by_category"][0]["share"] == 0.0
    assert report["by_agent"][0]["share"] == 0.0


def test_get_filter_period_inclusive(client: TestClient, machine: TestClient) -> None:
    """`from`/`to` включают свои даты; одна граница оставляет хвост с её стороны."""
    project = _create_project(client)
    for day in ("2026-12-01", "2026-12-02", "2026-12-03"):
        _post_ok(machine, project["id"], spent_on=day, items=[_row(steps=1)])

    everything = _report(client, project["id"])
    assert [row["spent_on"] for row in everything["by_day"]] == [
        "2026-12-03",
        "2026-12-02",
        "2026-12-01",
    ]

    from_second = _report(client, project["id"], from_date="2026-12-02")
    assert [row["spent_on"] for row in from_second["by_day"]] == ["2026-12-03", "2026-12-02"]
    assert from_second["totals"]["steps"] == 2

    to_second = _report(client, project["id"], to_date="2026-12-02")
    assert [row["spent_on"] for row in to_second["by_day"]] == ["2026-12-02", "2026-12-01"]

    one_day = _report(client, project["id"], from_date="2026-12-02", to_date="2026-12-02")
    assert [row["spent_on"] for row in one_day["by_day"]] == ["2026-12-02"]
    assert one_day["totals"]["steps"] == 1


# ── Детализация shell: приём, замена и отказы ───────────────────────────────


def test_post_with_shell_actions_saves_and_returns_sums(
    client: TestClient, machine: TestClient
) -> None:
    """`POST` с `shell_actions` сохраняет обе таблицы и возвращает отдельные суммы."""
    project = _create_project(client)
    items = [
        _row(
            agent="build",
            category="shell",
            steps=3,
            tokens=_tokens(in_=300, out=30, cacheRead=20, cacheWrite=10),
        ),
        _row(agent="build", category="research", steps=1, tokens=_tokens(in_=100)),
    ]
    shell_actions = [
        _shell_row(
            agent="build",
            action="read",
            steps=2,
            tokens=_tokens(in_=200, out=20, cacheRead=10, cacheWrite=10),
        ),
        _shell_row(
            agent="build",
            action="utility",
            steps=1,
            tokens=_tokens(in_=100, out=10, cacheRead=10, cacheWrite=0),
        ),
    ]
    response = _post_ok(
        machine,
        project["id"],
        spent_on="2026-12-28",
        items=items,
        shell_actions=shell_actions,
    )
    assert response == {
        "spent_on": "2026-12-28",
        "items": 2,
        "steps": 4,
        "tokens": {"in": 400, "out": 30, "cacheRead": 20, "cacheWrite": 10},
        "shell_actions": {
            "items": 2,
            "steps": 3,
            "tokens": {"in": 300, "out": 30, "cacheRead": 20, "cacheWrite": 10},
        },
    }

    report = _report(client, project["id"])
    assert report["totals"] == {
        "steps": 4,
        "tokens": {"in": 400, "out": 30, "cacheRead": 20, "cacheWrite": 10},
    }
    assert report["by_agent"] == [
        {
            "agent": "build",
            "steps": 4,
            "tokens": {"in": 400, "out": 30, "cacheRead": 20, "cacheWrite": 10},
            "share": 1.0,
            "by_category": [
                {
                    "category": "shell",
                    "steps": 3,
                    "tokens": {"in": 300, "out": 30, "cacheRead": 20, "cacheWrite": 10},
                    "share": 0.7826,
                },
                {
                    "category": "research",
                    "steps": 1,
                    "tokens": {"in": 100, "out": 0, "cacheRead": 0, "cacheWrite": 0},
                    "share": 0.2174,
                },
            ],
            "shell_actions": [
                {
                    "action": "read",
                    "steps": 2,
                    "tokens": {"in": 200, "out": 20, "cacheRead": 10, "cacheWrite": 10},
                    "share": 0.6667,
                },
                {
                    "action": "utility",
                    "steps": 1,
                    "tokens": {"in": 100, "out": 10, "cacheRead": 10, "cacheWrite": 0},
                    "share": 0.3333,
                },
            ],
        }
    ]
    assert report["by_day"] == [
        {
            "spent_on": "2026-12-28",
            "steps": 4,
            "tokens": {"in": 400, "out": 30, "cacheRead": 20, "cacheWrite": 10},
        }
    ]


def test_post_accepts_all_shell_actions(client: TestClient, machine: TestClient) -> None:
    """Все четыре вида `SHELL_ACTIONS` — допустимые строки детализации."""
    project = _create_project(client)
    rows = [
        _shell_row(agent="build", action=action, steps=1, tokens=_tokens(in_=index + 1))
        for index, action in enumerate(SHELL_ACTIONS)
    ]
    body = _post_ok(
        machine,
        project["id"],
        items=[_row(agent="build", category="shell", steps=4, tokens=_tokens(in_=10))],
        shell_actions=rows,
    )
    assert body["shell_actions"] == {
        "items": 4,
        "steps": 4,
        "tokens": {"in": 10, "out": 0, "cacheRead": 0, "cacheWrite": 0},
    }


def test_post_replaces_both_tables(client: TestClient, machine: TestClient) -> None:
    """Повторный `POST` заменяет `usage_actions` и `usage_shell_actions` вместе."""
    project = _create_project(client)
    _post_ok(
        machine,
        project["id"],
        spent_on="2026-12-28",
        items=[_row(agent="build", category="shell", steps=2, tokens=_tokens(in_=20))],
        shell_actions=[_shell_row(agent="build", action="read", steps=2, tokens=_tokens(in_=20))],
    )
    _post_ok(
        machine,
        project["id"],
        spent_on="2026-12-28",
        items=[_row(agent="build", category="shell", steps=1, tokens=_tokens(in_=5))],
        shell_actions=[_shell_row(agent="build", action="write", steps=1, tokens=_tokens(in_=5))],
    )
    report = _report(client, project["id"])
    assert report["totals"] == {
        "steps": 1,
        "tokens": {"in": 5, "out": 0, "cacheRead": 0, "cacheWrite": 0},
    }
    agent = report["by_agent"][0]
    assert [row["action"] for row in agent["shell_actions"]] == ["write"]
    assert agent["shell_actions"][0]["share"] == 1.0
    assert [row["category"] for row in agent["by_category"]] == ["shell"]


def test_post_without_or_empty_shell_actions_clears_details(
    client: TestClient, machine: TestClient
) -> None:
    """Отсутствие, `null` и `[]` в `shell_actions` очищают детализацию дня, не трогая items."""
    project = _create_project(client)
    shell_items = [_row(agent="build", category="shell", steps=1, tokens=_tokens(in_=10))]
    rows = [_shell_row(agent="build", action="read", steps=1, tokens=_tokens(in_=10))]

    for clearing in (_MISSING, None, []):
        _post_ok(machine, project["id"], items=shell_items, shell_actions=rows)
        assert len(_report(client, project["id"])["by_agent"][0]["shell_actions"]) == 1
        cleared = _post_ok(
            machine,
            project["id"],
            items=shell_items,
            shell_actions=clearing,
        )
        assert cleared["shell_actions"] == {
            "items": 0,
            "steps": 0,
            "tokens": dict(ZERO_TOKENS),
        }
        report = _report(client, project["id"])
        agent = report["by_agent"][0]
        assert agent["shell_actions"] == []
        assert [row["category"] for row in agent["by_category"]] == ["shell"]


@pytest.mark.parametrize("shell_actions", ["строка", {}, 5, True])
def test_post_shell_actions_not_list_refuses(
    client: TestClient, machine: TestClient, shell_actions: Any
) -> None:
    project = _create_project(client)
    response = _post(machine, project["id"], shell_actions=shell_actions)
    assert response.status_code == 422
    assert response.json()["detail"] == api.SHELL_ACTIONS_INVALID
    assert _report(client, project["id"]) == _empty_report()


def test_post_too_many_shell_actions_refuses(client: TestClient, machine: TestClient) -> None:
    project = _create_project(client)
    rows = [_shell_row(agent=f"agent-{index}", action="read") for index in range(201)]
    response = _post(machine, project["id"], shell_actions=rows)
    assert response.status_code == 422
    assert response.json()["detail"] == api.TOO_MANY_SHELL_ACTIONS


@pytest.mark.parametrize("row", [1, "строка", None, ["x"]])
def test_post_shell_row_not_object_refuses(
    client: TestClient, machine: TestClient, row: Any
) -> None:
    project = _create_project(client)
    response = _post(machine, project["id"], shell_actions=[row])
    assert response.status_code == 422
    assert response.json()["detail"] == api.SHELL_ITEM_INVALID


@pytest.mark.parametrize("agent", [_MISSING, None, "", "   "])
def test_post_shell_agent_required_refuses(
    client: TestClient, machine: TestClient, agent: Any
) -> None:
    project = _create_project(client)
    row = _shell_row()
    if agent is _MISSING:
        row.pop("agent")
    else:
        row["agent"] = agent
    response = _post(machine, project["id"], shell_actions=[row])
    assert response.status_code == 422
    assert response.json()["detail"] == api.SHELL_AGENT_REQUIRED


@pytest.mark.parametrize(
    ("agent", "detail"),
    [
        ("Build", "Код агента: латиница, цифры и дефис"),
        ("build_agent", "Код агента: латиница, цифры и дефис"),
        ("строитель", "Код агента: латиница, цифры и дефис"),
        (123, "Код агента: латиница, цифры и дефис"),
        ("a" * 51, "Код агента длиннее 50 символов"),
    ],
)
def test_post_shell_agent_format_refuses(
    client: TestClient, machine: TestClient, agent: Any, detail: str
) -> None:
    project = _create_project(client)
    response = _post(machine, project["id"], shell_actions=[_shell_row(agent=agent)])
    assert response.status_code == 422
    assert response.json()["detail"] == detail


@pytest.mark.parametrize("action", [_MISSING, None, "unknown", "READ", 5, True])
def test_post_unknown_shell_action_refuses(
    client: TestClient, machine: TestClient, action: Any
) -> None:
    project = _create_project(client)
    row = _shell_row()
    if action is _MISSING:
        row.pop("action")
    else:
        row["action"] = action
    response = _post(machine, project["id"], shell_actions=[row])
    assert response.status_code == 422
    assert response.json()["detail"] == api.SHELL_ACTION_UNKNOWN


@pytest.mark.parametrize("steps", [_MISSING, None, -1, 1_000_001, 12.5, "abc", True])
def test_post_shell_bad_steps_refuses(client: TestClient, machine: TestClient, steps: Any) -> None:
    project = _create_project(client)
    row = _shell_row()
    if steps is _MISSING:
        row.pop("steps")
    else:
        row["steps"] = steps
    response = _post(machine, project["id"], shell_actions=[row])
    assert response.status_code == 422
    assert response.json()["detail"] == api.STEPS_INVALID


@pytest.mark.parametrize(
    "tokens",
    [
        _MISSING,
        None,
        {},
        {"in": None, "out": None, "cacheRead": None, "cacheWrite": None},
        {"in": 0, "out": 0, "cacheRead": 0, "cacheWrite": 0},
    ],
)
def test_post_shell_missing_or_zero_tokens_refuses(
    client: TestClient, machine: TestClient, tokens: Any
) -> None:
    project = _create_project(client)
    row = _shell_row()
    if tokens is _MISSING:
        row.pop("tokens")
    else:
        row["tokens"] = tokens
    response = _post(machine, project["id"], shell_actions=[row])
    assert response.status_code == 422
    assert response.json()["detail"] == NO_TOKENS


@pytest.mark.parametrize(
    "tokens",
    [
        "не блок",
        [1, 2],
        {"in": 5},
        {"in": "abc", "out": 0, "cacheRead": 0, "cacheWrite": 0},
        {"in": 12.5, "out": 0, "cacheRead": 0, "cacheWrite": 0},
        {"in": True, "out": 0, "cacheRead": 0, "cacheWrite": 0},
        {"in": None, "out": 1, "cacheRead": 0, "cacheWrite": 0},
    ],
)
def test_post_shell_bad_tokens_refuses(
    client: TestClient, machine: TestClient, tokens: Any
) -> None:
    project = _create_project(client)
    response = _post(machine, project["id"], shell_actions=[_shell_row(tokens=tokens)])
    assert response.status_code == 422
    assert response.json()["detail"] == TOKENS_INVALID


def test_post_duplicate_shell_agent_action_refuses(client: TestClient, machine: TestClient) -> None:
    project = _create_project(client)
    response = _post(
        machine,
        project["id"],
        shell_actions=[
            _shell_row(agent="build", action="read"),
            _shell_row(agent=" build ", action="read"),
        ],
    )
    assert response.status_code == 422
    assert response.json()["detail"] == api.DUPLICATE_SHELL_ACTIONS


def test_post_shell_errors_after_date_items_and_project_checks(
    client: TestClient, machine: TestClient
) -> None:
    """Порядок: `404`, `spent_on`, `items`, и только затем `shell_actions`."""
    project = _create_project(client)
    bad_shell = "мусор"
    date_first = machine.post(
        f"/api/projects/{project['id']}/usage-actions",
        json={"spent_on": "05.11.2026", "items": "мусор", "shell_actions": bad_shell},
        headers=AUTH,
    )
    assert date_first.status_code == 422
    assert date_first.json()["detail"] == SPENT_ON_INVALID

    items_first = machine.post(
        f"/api/projects/{project['id']}/usage-actions",
        json={
            "spent_on": "2026-12-28",
            "items": [_row(category="unknown")],
            "shell_actions": bad_shell,
        },
        headers=AUTH,
    )
    assert items_first.status_code == 422
    assert items_first.json()["detail"] == api.CATEGORY_UNKNOWN

    broken = {"spent_on": "2026-12-28", "items": [_row()], "shell_actions": bad_shell}
    missing = client.post(f"/api/projects/{project['id']}/usage-actions", json=broken)
    assert missing.status_code == 401
    assert missing.json()["detail"] == "Токен реестра не принят"

    wrong = machine.post(
        f"/api/projects/{project['id']}/usage-actions",
        json=broken,
        headers={"X-Registry-Token": "bad"},
    )
    assert wrong.status_code == 401
    assert wrong.json()["detail"] == "Токен реестра не принят"

    unknown = machine.post("/api/projects/999/usage-actions", json=broken, headers=AUTH)
    assert unknown.status_code == 404
    assert unknown.json()["detail"] == "Проект не найден"

    client.delete(f"/api/projects/{project['id']}")
    deleted = machine.post(
        f"/api/projects/{project['id']}/usage-actions", json=broken, headers=AUTH
    )
    assert deleted.status_code == 404
    assert deleted.json()["detail"] == "Проект не найден"


# ── GET: вложенные доли, shell-детализация и независимость итогов ───────────


def test_get_agent_nested_blocks_shares_and_sorting(
    client: TestClient, machine: TestClient
) -> None:
    """Доли внутри агента и внутри его shell-действий считаются своим знаменателем."""
    project = _create_project(client)
    _post_ok(
        machine,
        project["id"],
        items=[
            _row(agent="build", category="shell", steps=2, tokens=_tokens(in_=200)),
            _row(agent="build", category="research", steps=1, tokens=_tokens(in_=100)),
            _row(agent="build", category="edit", steps=1, tokens=_tokens(in_=100)),
            _row(agent="plan", category="shell", steps=1, tokens=_tokens(in_=10)),
        ],
        shell_actions=[
            _shell_row(agent="build", action="utility", steps=1, tokens=_tokens(in_=100)),
            _shell_row(agent="build", action="read", steps=1, tokens=_tokens(in_=100)),
            _shell_row(agent="plan", action="write", steps=1, tokens=_tokens(in_=10)),
            _shell_row(agent="plan", action="other", steps=0, tokens=_tokens(in_=30)),
        ],
    )
    report = _report(client, project["id"])
    by_agent = {row["agent"]: row for row in report["by_agent"]}

    build = by_agent["build"]
    assert [(row["category"], row["share"]) for row in build["by_category"]] == [
        ("shell", 0.5),
        ("edit", 0.25),
        ("research", 0.25),
    ]
    assert [(row["action"], row["share"]) for row in build["shell_actions"]] == [
        ("read", 0.5),
        ("utility", 0.5),
    ]

    plan = by_agent["plan"]
    assert [(row["action"], row["share"]) for row in plan["shell_actions"]] == [
        ("other", 0.75),
        ("write", 0.25),
    ]


def test_get_shell_rows_for_unknown_agent_are_ignored(
    client: TestClient,
    machine: TestClient,
    session_factory: sessionmaker[Session],
) -> None:
    """Детализация агента, которого нет в `usage_actions`, в отчёт не попадает."""
    project = _create_project(client)
    _post_ok(
        machine,
        project["id"],
        items=[_row(agent="build", category="shell", steps=1, tokens=_tokens(in_=20))],
        shell_actions=[
            _shell_row(agent="build", action="utility", steps=1, tokens=_tokens(in_=20))
        ],
    )
    with session_factory() as session:
        session.add(
            UsageShellAction(
                project_ref=str(project["id"]),
                spent_on=date(2026, 12, 28),
                agent="ghost",
                action="read",
                steps=1,
                tokens_input=999,
                tokens_output=0,
                tokens_cache_read=0,
                tokens_cache_write=0,
            )
        )
        session.commit()

    report = _report(client, project["id"])
    assert [row["agent"] for row in report["by_agent"]] == ["build"]
    assert report["by_agent"][0]["shell_actions"] == [
        {
            "action": "utility",
            "steps": 1,
            "tokens": {"in": 20, "out": 0, "cacheRead": 0, "cacheWrite": 0},
            "share": 1.0,
        }
    ]


def test_get_shell_actions_do_not_change_totals_or_shares(
    client: TestClient, machine: TestClient
) -> None:
    """Строки `usage_shell_actions` — только детализация: остальные суммы не двигаются."""
    project = _create_project(client)
    items = [
        _row(agent="build", category="shell", steps=3, tokens=_tokens(in_=300)),
        _row(agent="build", category="research", steps=1, tokens=_tokens(in_=100)),
    ]
    shells = [
        _shell_row(agent="build", action="read", steps=2, tokens=_tokens(in_=200)),
        _shell_row(agent="build", action="utility", steps=1, tokens=_tokens(in_=100)),
    ]
    _post_ok(machine, project["id"], items=items, shell_actions=shells)
    with_shell = _report(client, project["id"])
    _post_ok(machine, project["id"], items=items, shell_actions=[])
    without_shell = _report(client, project["id"])

    assert with_shell["totals"] == without_shell["totals"]
    assert with_shell["by_category"] == without_shell["by_category"]
    assert with_shell["by_day"] == without_shell["by_day"]
    first_agent = with_shell["by_agent"][0]
    second_agent = without_shell["by_agent"][0]
    for field in ("agent", "steps", "tokens", "share", "by_category"):
        assert first_agent[field] == second_agent[field]
    assert len(first_agent["shell_actions"]) == 2
    assert second_agent["shell_actions"] == []


def test_get_old_rows_without_shell_details_return_empty_list(
    client: TestClient, machine: TestClient
) -> None:
    project = _create_project(client)
    _post_ok(
        machine,
        project["id"],
        items=[_row(agent="build", category="shell", steps=2, tokens=_tokens(in_=12))],
    )
    report = _report(client, project["id"])
    agent = report["by_agent"][0]
    assert [row["category"] for row in agent["by_category"]] == ["shell"]
    assert agent["shell_actions"] == []


def test_get_filter_and_both_project_keys_work_for_shell_actions(
    client: TestClient, machine: TestClient
) -> None:
    """Обе таблицы читаются по обоим ключам и фильтруются одним `from`/`to`."""
    project = _create_project(client)
    _post_ok(
        machine,
        project["id"],
        spent_on="2026-12-01",
        items=[_row(agent="build", category="shell", steps=1, tokens=_tokens(in_=10))],
        shell_actions=[_shell_row(agent="build", action="read", steps=1, tokens=_tokens(in_=10))],
    )
    _assign_code(client, project["id"], "workflow")
    _post_ok(
        machine,
        project["id"],
        spent_on="2026-12-02",
        items=[_row(agent="build", category="shell", steps=1, tokens=_tokens(in_=30))],
        shell_actions=[_shell_row(agent="build", action="write", steps=1, tokens=_tokens(in_=30))],
    )

    everything = _report(client, project["id"])
    assert [
        (row["action"], row["share"]) for row in everything["by_agent"][0]["shell_actions"]
    ] == [
        ("write", 0.75),
        ("read", 0.25),
    ]
    assert [row["spent_on"] for row in everything["by_day"]] == ["2026-12-02", "2026-12-01"]

    second_day = _report(client, project["id"], from_date="2026-12-02")
    assert [
        (row["action"], row["share"]) for row in second_day["by_agent"][0]["shell_actions"]
    ] == [("write", 1.0)]
    first_day = _report(client, project["id"], to_date="2026-12-01")
    assert [(row["action"], row["share"]) for row in first_day["by_agent"][0]["shell_actions"]] == [
        ("read", 1.0)
    ]

    _post_ok(
        machine,
        project["id"],
        spent_on="2026-12-01",
        items=[_row(agent="build", category="research", steps=1, tokens=_tokens(in_=5))],
        shell_actions=[],
    )
    replaced = _report(client, project["id"], to_date="2026-12-01")
    assert replaced["by_agent"][0]["shell_actions"] == []


# ── Ключи проекта: старый `str(id)` и новый код ─────────────────────────────


def test_get_report_reads_both_project_keys(client: TestClient, machine: TestClient) -> None:
    """Строки под прежним `str(id)` и под кодом попадают в один отчёт."""
    project = _create_project(client)
    _post_ok(machine, project["id"], spent_on="2026-12-01", items=[_row(steps=2)])
    _assign_code(client, project["id"], "workflow")
    _post_ok(machine, project["id"], spent_on="2026-12-02", items=[_row(steps=3)])

    report = _report(client, project["id"])
    assert [(row["spent_on"], row["steps"]) for row in report["by_day"]] == [
        ("2026-12-02", 3),
        ("2026-12-01", 2),
    ]


def test_post_under_code_replaces_old_key_rows_of_day(
    client: TestClient, machine: TestClient
) -> None:
    """Замена суток под кодом снимает и строки того же дня под прежним `str(id)`."""
    project = _create_project(client)
    _post_ok(machine, project["id"], spent_on="2026-12-01", items=[_row(steps=5)])
    _assign_code(client, project["id"], "workflow")
    _post_ok(
        machine,
        project["id"],
        spent_on="2026-12-01",
        items=[_row(category="edit", steps=1)],
    )

    report = _report(client, project["id"])
    assert report["totals"]["steps"] == 1
    assert [row["category"] for row in report["by_category"]] == ["edit"]
    assert [row["spent_on"] for row in report["by_day"]] == ["2026-12-01"]


def test_get_from_different_projects_does_not_leak(client: TestClient, machine: TestClient) -> None:
    """Строки чужого проекта не попадают в отчёт: ключи проектов не пересекаются."""
    mine = _create_project(client, code="workflow")
    other = _create_project(client, name="Другой", repo_url="gidvantus/other", code="other")
    _post_ok(machine, other["id"], spent_on="2026-12-28", items=[_row(steps=9)])

    assert _report(client, mine["id"]) == _empty_report()
