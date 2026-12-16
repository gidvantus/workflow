"""Процесс отдела: умолчания v4, чтение старых версий, ручки `GET`/`PUT` и тексты отказов.

Проверяется контракт постановки `#106`: тег — имя метки, ступень хранит имена, справочник
`tags` — массив строк. Половина контракта — тексты: экран «Процесс» показывает `detail`
ответа `422` дословно, тестировщик сверяет его по таблице «Контракт половин», а диспетчер
исполняет ровно то, что вернула ручка. Поэтому таблица ступеней по умолчанию закреплена
здесь **литералом**.

Проверки идут в двух слоях. Первый — чистые функции (`default_process`,
`validate_process_document`, `to_process_v4`): они не требуют клиента и дают точный текст
отказа. Второй — ручки на клиенте `conftest.py`: `GET` отдаёт умолчания и справочники,
`PUT` пишет колонку, пересобирает реестр и виден в его документе.
"""

from collections.abc import Iterator
from datetime import UTC, datetime
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session, sessionmaker

from app import main
from app.api import departments as api
from app.config import Settings, get_settings
from app.models.agent import Agent
from app.models.department import Department
from app.models.role import DEFAULT_ROLES, Role
from app.process_defaults import (
    DEFAULT_STEPS,
    DEFAULT_TAGS,
    GUARDS,
    PROCESS_VERSION,
    V3_PROCESS_VERSION,
    default_process,
)
from app.schemas.process import (
    OUTCOME_LIMIT,
    OUTCOME_MAX,
    OUTCOME_NOT_LIST,
    OUTCOME_SHAPE_INVALID,
    OUTCOME_TITLE_DUPLICATE,
    OUTCOME_TITLE_EMPTY,
    OUTCOME_TITLE_INVALID,
    OUTCOME_TITLE_MAX_LENGTH,
    OUTCOME_TITLE_TOO_LONG,
    SHAPE_INVALID,
    STEP_AGENT_UNKNOWN,
    STEP_GUARD_UNKNOWN,
    STEP_ID_DUPLICATE,
    STEP_KIND_UNKNOWN,
    STEP_MODEL_RUNTIME,
    STEP_MODEL_UNKNOWN,
    STEP_NO_WHEN,
    STEP_PRIORITY_INVALID,
    STEP_ROLE_UNKNOWN,
    STEP_ROUTE_GUARD,
    STEP_TAG_UNKNOWN,
    TAG_NAME_DUPLICATE,
    TAG_NAME_EMPTY,
    VERSION_UNSUPPORTED,
    ProcessError,
    to_process_v4,
    validate_process_document,
)

TOKEN = "registry-test-token"
HEADERS = {"X-Registry-Token": TOKEN}

PROJECT = {"name": "Workflow", "description": "Отдел разработки", "repo_url": "gidvantus/workflow"}
DEVELOPMENT_KIND_ID = 1

# Роли справочника: ими ограничен `role` ступени. Резолверы конвейера (`by-area`,
# `by-findings`) в справочнике не живут — они правила выбора, а не роли.
ROLE_CODES = [code for code, _ in DEFAULT_ROLES]

# Живые агенты для проверки ступени: диспетчер, гость OpenCode, http-агент и выключенный.
# Среда агента задаёт среду ступени для проверки выбранной модели.
AGENT_RUNTIMES = {"dsh": "dsh", "opencode": "opencode", "verify-ci": "http", "off": "http"}

# Ключи тегов версий 1–3 в том порядке, в котором они лежали в старом документе.
LEGACY_KEYS = [
    "mockup",
    "mockupsReady",
    "progress",
    "dev",
    "frontend",
    "phaseFrontend",
    "review",
    "test",
    "ok",
    "failed",
    "merged",
    "areaBackend",
    "areaFrontend",
    "areaFullstack",
]
DEFAULT_LEGACY_NAMES = dict(zip(LEGACY_KEYS, DEFAULT_TAGS, strict=True))

# Старые стенды почти никогда не совпадают с умолчаниями по именам. Нестандартные имена
# ловят конвертер, который берёт их из зашитой таблицы вместо `tags[key].name`.
_LEGACY_RENAMES = {
    "mockup": "needs-design",
    "mockupsReady": "design-ready",
    "progress": "in-work",
    "dev": "ready-for-develop",
    "frontend": "ready-for-frontend-me",
    "phaseFrontend": "phase:frontend-me",
    "review": "review-me",
    "test": "test-me",
    "ok": "accepted",
    "failed": "rework-me",
    "merged": "shipped",
    "areaBackend": "area:backend-me",
    "areaFrontend": "area:frontend-me",
    "areaFullstack": "area:fullstack-me",
}
LEGACY_NAMES = {key: _LEGACY_RENAMES[key] for key in LEGACY_KEYS}
# Ступени в фикстурах строятся из умолчаний, поэтому имена → ключи идут по умолчаниям.
LEGACY_BY_NAME = {name: key for key, name in DEFAULT_LEGACY_NAMES.items()}

# Таблица ступеней по умолчанию — **литерал из постановки**: id, приоритет, вид, роль,
# входящие теги, «кроме», ставит, снимает, страж. Порядок строк — порядок конвейера;
# приоритет растёт на 60 (1, 61, … 721), оставляя место для вставки.
DEFAULT_TABLE: list[
    tuple[
        str,
        int,
        str,
        str | None,
        tuple[str, ...],
        tuple[str, ...],
        tuple[str, ...],
        tuple[str, ...],
        str | None,
    ]
] = [
    (
        "mockup",
        1,
        "session",
        "design",
        ("needs-mockup",),
        ("mockups-ready",),
        ("in-progress",),
        (),
        "mockup-stage",
    ),
    (
        "route",
        61,
        "route",
        None,
        ("ready-for-dev",),
        (
            "in-progress",
            "for-code-review",
            "ready-for-test",
            "tested",
            "test-failed",
            "area:backend",
            "area:frontend",
            "area:fullstack",
        ),
        (),
        (),
        "route",
    ),
    (
        "handoff-frontend",
        121,
        "auto",
        None,
        ("ready-for-test", "area:fullstack"),
        ("phase:frontend",),
        ("ready-for-frontend",),
        ("ready-for-test",),
        None,
    ),
    ("review", 181, "session", "code-review", ("for-code-review",), (), (), (), "no-code"),
    ("test", 241, "session", "tester", ("ready-for-test",), (), (), (), None),
    ("merge", 301, "session", "devops-delivery", ("tested",), (), (), (), "merged-already"),
    (
        "rework-test",
        361,
        "session",
        "by-findings",
        ("test-failed",),
        (),
        ("in-progress",),
        ("test-failed",),
        "dispatch",
    ),
    (
        "dev-backend",
        421,
        "session",
        "dev-backend",
        ("ready-for-dev", "area:backend"),
        ("in-progress", "for-code-review", "ready-for-test", "tested", "test-failed"),
        ("in-progress",),
        ("ready-for-dev",),
        "dispatch",
    ),
    (
        "dev-frontend",
        481,
        "session",
        "dev-frontend",
        ("ready-for-dev", "area:frontend"),
        ("in-progress", "for-code-review", "ready-for-test", "tested", "test-failed"),
        ("in-progress",),
        ("ready-for-dev",),
        "dispatch",
    ),
    (
        "dev-fullstack-backend",
        541,
        "session",
        "dev-backend",
        ("ready-for-dev", "area:fullstack"),
        ("in-progress", "for-code-review", "ready-for-test", "tested", "test-failed"),
        ("in-progress",),
        ("ready-for-dev",),
        "dispatch",
    ),
    (
        "dev-fullstack-frontend",
        601,
        "session",
        "dev-frontend",
        ("ready-for-frontend",),
        ("in-progress", "for-code-review", "ready-for-test", "tested", "test-failed"),
        ("in-progress", "phase:frontend"),
        ("ready-for-frontend",),
        "dispatch",
    ),
    (
        "dev-fullstack-default",
        661,
        "session",
        "dev-fullstack",
        ("ready-for-dev",),
        ("in-progress", "for-code-review", "ready-for-test", "tested", "test-failed"),
        ("in-progress",),
        ("ready-for-dev",),
        "dispatch",
    ),
    ("continue", 721, "session", "by-area", ("in-progress",), (), (), (), "dispatch"),
]


@pytest.fixture(name="project_id")
def project_id_fixture(client: TestClient) -> int:
    """Живой проект: отдел заводится только внутри проекта."""
    response = client.post("/api/projects", json=PROJECT)
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


@pytest.fixture(name="department_id")
def department_id_fixture(client: TestClient, project_id: int) -> int:
    """Отдел разработки: у него есть умолчания процесса и он виден в реестре."""
    response = client.post(
        f"/api/projects/{project_id}/departments",
        json={"kind_id": DEVELOPMENT_KIND_ID},
    )
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


@pytest.fixture(name="api_client")
def api_client_fixture(client: TestClient) -> Iterator[TestClient]:
    """Клиент с заданным токеном реестра: документ реестра читается только с ним."""
    main.app.dependency_overrides[get_settings] = lambda: Settings(
        database_url="sqlite+pysqlite:///:memory:",
        registry_token=TOKEN,
    )
    try:
        yield client
    finally:
        main.app.dependency_overrides.pop(get_settings, None)


@pytest.fixture(name="open_code_agent")
def open_code_agent_fixture(
    session_factory: sessionmaker[Session],
) -> Iterator[None]:
    """Живой агент `opencode` в справочнике: ступень может на него сослаться."""
    with session_factory() as session:
        session.add(Agent(code="opencode", title="OpenCode", runtime="opencode"))
        session.commit()
    yield


def _process_url(department_id: int) -> str:
    return f"/api/departments/{department_id}/process"


def _document(**overrides: Any) -> dict[str, Any]:
    """Документ из умолчаний с точечными правками: тело `PUT` в тестах."""
    document = default_process()
    document.update(overrides)
    return document


def _first_step(document: dict[str, Any]) -> dict[str, Any]:
    return document["steps"][0]


def _step(document: dict[str, Any], step_id: str) -> dict[str, Any]:
    return next(step for step in document["steps"] if step["id"] == step_id)


def _legacy_step(step: dict[str, Any], version: int) -> dict[str, Any]:
    """Ступень v4 в форме старого документа: имена → ключи, для v2 без агента."""
    out = dict(step)
    for field in ("when", "unless", "put", "drop"):
        out[field] = [LEGACY_BY_NAME[name] for name in step[field]]
    out["outcomes"] = [
        {
            **outcome,
            "put": [LEGACY_BY_NAME[name] for name in outcome["put"]],
            "drop": [LEGACY_BY_NAME[name] for name in outcome["drop"]],
        }
        for outcome in step["outcomes"]
    ]
    if version in (1, 2):
        out.pop("agent", None)
    return out


def _v3_document(
    *, review_agent: str | None = None, names: dict[str, str] | None = None
) -> dict[str, Any]:
    """Документ версии 3: теги `{key, name, title}`, ступени на ключах."""
    names = names or LEGACY_NAMES
    document = default_process()
    return {
        "version": V3_PROCESS_VERSION,
        "tags": [{"key": key, "name": names[key], "title": key} for key in LEGACY_KEYS],
        "steps": [
            {**_legacy_step(step, 3), "agent": review_agent if step["id"] == "review" else None}
            for step in document["steps"]
        ],
    }


def _v2_document(
    *,
    agent_key: str = "review",
    agent_code: str = "opencode",
    names: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Документ версии 2: агент на теге, у ступени поля агента нет."""
    names = names or LEGACY_NAMES
    document = default_process()
    return {
        "version": 2,
        "tags": [
            {
                "key": key,
                "name": names[key],
                "title": key,
                "agent": agent_code if key == agent_key else None,
            }
            for key in LEGACY_KEYS
        ],
        "steps": [_legacy_step(step, 2) for step in document["steps"]],
    }


def _v1_document(*, names: dict[str, str] | None = None) -> dict[str, Any]:
    """Документ версии 1: имена лежат в `labels`."""
    return {
        "version": 1,
        "labels": dict(names or LEGACY_NAMES),
        "steps": [_legacy_step(step, 1) for step in default_process()["steps"]],
    }


def _rebuild(api_client: TestClient) -> None:
    """Пересобрать реестр из базы: до первой ревизии `GET /api/registry` отвечает `404`."""
    response = api_client.post("/api/registry/rebuild", headers=HEADERS)
    assert response.status_code == 200, response.text


def _registry_department(api_client: TestClient, department_id: int) -> dict[str, Any]:
    """Отдел из документа последней ревизии реестра: так его видит диспетчер."""
    response = api_client.get("/api/registry", headers=HEADERS)
    assert response.status_code == 200, response.text
    departments = [
        row for project in response.json()["projects"] for row in project.get("departments", [])
    ]
    for row in departments:
        if row.get("title") == "Разработка":
            return dict(row)
    raise AssertionError(f"в реестре нет отдела разработки (искали id {department_id})")


# --- умолчания -------------------------------------------------------------


def test_default_table_is_the_reference_table() -> None:
    """13 ступеней ровно из постановки: id, приоритет, теги, роли, стражи."""
    actual = [
        (
            step["id"],
            step["priority"],
            step["kind"],
            step["role"],
            tuple(step["when"]),
            tuple(step["unless"]),
            tuple(step["put"]),
            tuple(step["drop"]),
            step["guard"],
        )
        for step in default_process()["steps"]
    ]
    assert actual == DEFAULT_TABLE


def test_default_priorities_leave_room_between_steps() -> None:
    """Шаг 60 между ступенями: вставить новую можно между любыми двумя."""
    priorities = [step["priority"] for step in DEFAULT_STEPS]
    assert priorities == list(range(1, 1 + 60 * len(priorities), 60))


def test_default_tags_are_names_in_contract_order() -> None:
    """Теги: 14 имён в порядке контракта, без ключей и подписей."""
    document = default_process()
    assert document["tags"] == list(DEFAULT_TAGS)
    assert all(isinstance(name, str) and name != "" for name in document["tags"])
    assert list(document) == ["version", "tags", "steps"]
    assert document["version"] == PROCESS_VERSION
    assert PROCESS_VERSION == 4
    assert all(step["agent"] is None for step in document["steps"])
    assert all(step["model"] is None for step in document["steps"])


def test_guards_catalogue_is_fixed() -> None:
    """Каталог стражей — код, а не данные: семь id с заголовками по-русски."""
    assert [guard_id for guard_id, _ in GUARDS] == [
        "route",
        "mockup-stage",
        "dispatch",
        "no-code",
        "same-head",
        "checklist-gate",
        "merged-already",
    ]
    assert [title for _, title in GUARDS] == [
        "Маршрут",
        "Макет",
        "Выдача",
        "Есть что ревьюить",
        "Та же ревизия",
        "Чеклист прошлого круга",
        "PR уже слит",
    ]


def test_defaults_pass_their_own_validation_unchanged() -> None:
    """Документ по умолчанию — уже канонический: проверка не двигает и не теряет ключей."""
    document = default_process()
    assert validate_process_document(document, ROLE_CODES, AGENT_RUNTIMES) == document


def test_defaults_do_not_leak_between_calls() -> None:
    """`default_process()` отдаёт копию: правка ответа не меняет образец."""
    first = default_process()
    _first_step(first)["put"].append("ready-for-test")
    first["tags"].append("чужое-имя")
    assert _first_step(default_process())["put"] == ["in-progress"]
    assert "чужое-имя" not in default_process()["tags"]


def test_default_outcomes_on_review_test_merge() -> None:
    """Исходы по умолчанию — у review, test и merge; у остальных ступеней их нет."""
    steps = {step["id"]: step for step in default_process()["steps"]}
    assert steps["review"]["outcomes"] == [
        {"title": "SHIP", "put": ["ready-for-test"], "drop": []},
        {"title": "FIX", "put": ["ready-for-dev"], "drop": []},
        {"title": "BLOCKED", "put": [], "drop": []},
    ]
    assert steps["test"]["outcomes"] == [
        {"title": "GREEN", "put": ["tested"], "drop": []},
        {"title": "RED", "put": ["test-failed"], "drop": []},
    ]
    assert steps["merge"]["outcomes"] == [
        {"title": "слито", "put": ["merged"], "drop": []},
        {"title": "не слито", "put": [], "drop": []},
    ]
    empty = [step["id"] for step in default_process()["steps"] if step["outcomes"] == []]
    assert set(empty) == set(steps) - {"review", "test", "merge"}


def test_default_outcomes_do_not_leak_between_calls() -> None:
    """Глубокая копия: правка исходов ответа не меняет образец и соседние исходы."""
    first = default_process()
    _step(first, "review")["outcomes"][0]["put"].append("merged")
    _step(first, "review")["outcomes"].pop()
    assert _step(default_process(), "review")["outcomes"][0]["put"] == ["ready-for-test"]
    assert len(_step(default_process(), "review")["outcomes"]) == 3


def test_step_without_outcomes_is_canonical_empty() -> None:
    """Ступень без поля `outcomes` сохраняется с пустым массивом, а не без ключа."""
    document = default_process()
    _step(document, "review").pop("outcomes")
    saved = validate_process_document(document, ROLE_CODES, AGENT_RUNTIMES)
    assert _step(saved, "review")["outcomes"] == []
    assert "outcomes" in _step(saved, "review")


# --- GET -------------------------------------------------------------------


def test_get_returns_defaults_roles_and_guards(client: TestClient, department_id: int) -> None:
    """Своего процесса нет — `document: null`, умолчания и оба справочника на месте."""
    response = client.get(_process_url(department_id))
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["document"] is None
    assert body["defaults"] == default_process()
    assert body["roles"] == ROLE_CODES
    assert body["guards"] == [{"id": guard_id, "title": title} for guard_id, title in GUARDS]


def test_get_returns_saved_document(client: TestClient, department_id: int) -> None:
    """Сохранённый документ возвращается как сохранён, а не пересобранным."""
    document = _document()
    document["tags"].append("qa-ready")
    assert client.put(_process_url(department_id), json=document).status_code == 200

    response = client.get(_process_url(department_id))
    assert response.status_code == 200, response.text
    assert response.json()["document"] == document


def test_get_converts_v1_document_to_v4(
    client: TestClient,
    department_id: int,
    session_factory: sessionmaker[Session],
) -> None:
    """Стенд с процессом версии 1 получает документ версии 4 с теми же именами."""
    with session_factory() as session:
        department = session.get(Department, department_id)
        assert department is not None
        department.process = _v1_document()
        session.commit()

    body = client.get(_process_url(department_id)).json()["document"]
    assert body["version"] == 4
    assert body["tags"] == list(LEGACY_NAMES.values())
    assert all(step["agent"] is None for step in body["steps"])
    assert all(step["model"] is None for step in body["steps"])
    assert _step(body, "review")["when"] == [LEGACY_NAMES["review"]]


def test_get_converts_v2_document_to_v4(
    client: TestClient,
    department_id: int,
    session_factory: sessionmaker[Session],
) -> None:
    """Агент тега v2 переезжает в поле ступени, а ключи становятся именами."""
    with session_factory() as session:
        department = session.get(Department, department_id)
        assert department is not None
        department.process = _v2_document()
        session.commit()

    body = client.get(_process_url(department_id)).json()["document"]
    assert body["version"] == 4
    assert body["tags"] == list(LEGACY_NAMES.values())
    by_id = {step["id"]: step for step in body["steps"]}
    assert by_id["review"]["agent"] == "opencode"
    assert by_id["review"]["when"] == [LEGACY_NAMES["review"]]
    assert by_id["test"]["agent"] is None


def test_get_converts_v3_document_to_v4(
    client: TestClient,
    department_id: int,
    session_factory: sessionmaker[Session],
) -> None:
    """v3 → v4: `title` и агент на теге отбрасываются, агент ступени сохраняется."""
    with session_factory() as session:
        department = session.get(Department, department_id)
        assert department is not None
        department.process = _v3_document(review_agent="opencode")
        session.commit()

    body = client.get(_process_url(department_id)).json()["document"]
    assert body["version"] == 4
    assert body["tags"] == list(LEGACY_NAMES.values())
    by_id = {step["id"]: step for step in body["steps"]}
    assert by_id["review"]["agent"] == "opencode"
    assert by_id["review"]["when"] == [LEGACY_NAMES["review"]]


def test_put_accepts_v2_v3_and_writes_v4(
    client: TestClient, department_id: int, open_code_agent: None
) -> None:
    """`PUT` v2/v3 сохраняет v4: в колонке и в ответе одна форма."""
    for document in (_v2_document(), _v3_document()):
        response = client.put(_process_url(department_id), json=document)
        assert response.status_code == 200, response.text
        assert response.json()["document"]["version"] == 4
        assert client.get(_process_url(department_id)).json()["document"]["version"] == 4


def test_put_rejects_v1_document(client: TestClient, department_id: int) -> None:
    """Сохранение v1 не принимает: старая форма отклоняется, клиент шлёт v4."""
    response = client.put(_process_url(department_id), json=_v1_document())
    assert response.status_code == 422
    assert response.json()["detail"] == VERSION_UNSUPPORTED


def test_get_hides_deleted_role_from_roles(
    client: TestClient,
    department_id: int,
    session_factory: sessionmaker[Session],
) -> None:
    """Мягко удалённая роль в справочник не попадает: сессию по ней не поднять."""
    with session_factory() as session:
        session.add(Role(code="ghost", title="Призрак", deleted_at=datetime.now(UTC)))
        session.commit()

    roles = client.get(_process_url(department_id)).json()["roles"]
    assert "ghost" not in roles


def test_get_reports_missing_department(client: TestClient) -> None:
    """Отдела нет — `404` с общим текстом, а не пустой процесс."""
    response = client.get(_process_url(999))
    assert response.status_code == 404
    assert response.json()["detail"] == api.DEPARTMENT_NOT_FOUND


def test_get_hides_deleted_department(client: TestClient, department_id: int) -> None:
    """Удалённый отдел процесса не отдаёт: воскрешения через процесс не бывает."""
    assert client.delete(f"/api/departments/{department_id}").status_code == 204
    assert client.get(_process_url(department_id)).status_code == 404


# --- PUT: сохранение -------------------------------------------------------


def test_put_saves_document_and_returns_revision(client: TestClient, department_id: int) -> None:
    """`PUT` возвращает номер ревизии реестра и сохранённый документ."""
    response = client.put(_process_url(department_id), json=default_process())
    assert response.status_code == 200, response.text
    body = response.json()
    assert isinstance(body["revision"], int)
    assert body["revision"] > 0
    assert body["document"] == default_process()


def test_put_process_publishes_registry_revision(client: TestClient, department_id: int) -> None:
    """Сохранение процесса публикует реестр; повтор того же документа ревизии не даёт."""
    first = client.put(_process_url(department_id), json=default_process()).json()["revision"]
    repeat = client.put(_process_url(department_id), json=default_process()).json()["revision"]
    assert repeat == first

    changed = default_process()
    changed["tags"].append("qa-ready")
    renamed = client.put(_process_url(department_id), json=changed).json()["revision"]
    assert renamed > first


def test_put_bumps_revision_when_only_outcomes_change(
    client: TestClient, department_id: int
) -> None:
    """Правка только исходов — это правка документа: ревизия реестра растёт."""
    first = client.put(_process_url(department_id), json=default_process()).json()["revision"]

    changed = default_process()
    _step(changed, "review")["outcomes"][0]["put"] = ["ready-for-dev"]
    response = client.put(_process_url(department_id), json=changed)
    assert response.status_code == 200, response.text
    assert response.json()["revision"] > first


def test_put_roundtrips_outcomes_in_sent_order(client: TestClient, department_id: int) -> None:
    """`PUT` → `GET`: исходы в присланном порядке и канонической форме."""
    document = default_process()
    _step(document, "review")["outcomes"] = [
        {"title": "FIX", "put": ["ready-for-dev"], "drop": ["for-code-review"]},
        {"title": "SHIP", "put": ["ready-for-test"], "drop": []},
        {"title": "BLOCKED", "put": [], "drop": []},
    ]
    response = client.put(_process_url(department_id), json=document)
    assert response.status_code == 200, response.text

    expected = [
        {"title": "FIX", "put": ["ready-for-dev"], "drop": ["for-code-review"]},
        {"title": "SHIP", "put": ["ready-for-test"], "drop": []},
        {"title": "BLOCKED", "put": [], "drop": []},
    ]
    assert _step(response.json()["document"], "review")["outcomes"] == expected
    saved = client.get(_process_url(department_id)).json()["document"]
    assert _step(saved, "review")["outcomes"] == expected


def test_put_outcomes_reach_registry(api_client: TestClient, department_id: int) -> None:
    """Исходы едут в документе реестра целиком: это путь до диспетчера и поллера."""
    document = default_process()
    _step(document, "review")["outcomes"] = [
        {"title": "SHIP", "put": ["ready-for-test"], "drop": []},
    ]
    assert api_client.put(_process_url(department_id), json=document).status_code == 200
    row = _registry_department(api_client, department_id)
    assert _step(row["process"], "review")["outcomes"] == [
        {"title": "SHIP", "put": ["ready-for-test"], "drop": []},
    ]


@pytest.mark.parametrize(
    "title",
    ["<!-- opencode:stop -->", "a\nb", "SHIP\u200b"],
    ids=["marker", "newline", "zero-width"],
)
def test_put_rejects_unsafe_outcome_title(
    client: TestClient, department_id: int, title: str
) -> None:
    """`PUT` с опасным названием — `422` новым текстом, сохранённый документ не меняется."""
    document = default_process()
    _step(document, "review")["outcomes"] = [{"title": title, "put": [], "drop": []}]
    response = client.put(_process_url(department_id), json=document)
    assert response.status_code == 422
    assert response.json()["detail"] == OUTCOME_TITLE_INVALID.format(id="review")


def test_put_canonicalizes_outcomes(client: TestClient, department_id: int) -> None:
    """Название обрезается, лишние ключи исхода отброшены, повторы `put` схлопнуты."""
    document = default_process()
    _step(document, "review")["outcomes"] = [
        {
            "title": "  SHIP  ",
            "put": ["ready-for-test", "ready-for-test"],
            "drop": [],
            "лишний": "мусор",
        },
    ]
    saved = client.put(_process_url(department_id), json=document).json()["document"]
    assert _step(saved, "review")["outcomes"] == [
        {"title": "SHIP", "put": ["ready-for-test"], "drop": []},
    ]


def test_put_new_tag_reaches_registry(
    api_client: TestClient,
    department_id: int,
) -> None:
    """Новое имя в справочнике доезжает до документа реестра: это и есть путь до диспетчера."""
    _rebuild(api_client)
    before = _registry_department(api_client, department_id)
    assert before["process"] is None

    document = default_process()
    document["tags"].append("qa-ready")
    response = api_client.put(_process_url(department_id), json=document)
    assert response.status_code == 200, response.text

    after = _registry_department(api_client, department_id)
    assert after["process"] == document
    assert "qa-ready" in after["process"]["tags"]


def test_put_without_saved_process_sends_null_to_registry(
    api_client: TestClient,
    department_id: int,
) -> None:
    """Ключ `process` есть всегда, а «своего процесса нет» — это `null`."""
    _rebuild(api_client)
    department = _registry_department(api_client, department_id)
    assert "process" in department
    assert department["process"] is None


def test_put_normalizes_document(client: TestClient, department_id: int) -> None:
    """Канон: лишние ключи ступени отброшены, `enabled` по умолчанию, строки обрезаны."""
    document = default_process()
    for step in document["steps"]:
        step.pop("enabled")
    _first_step(document)["лишний"] = "мусор"
    document["tags"][0] = "  needs-mockup  "
    _first_step(document)["when"] = ["  needs-mockup  "]

    body = client.put(_process_url(department_id), json=document).json()
    saved = body["document"]
    assert "лишний" not in _first_step(saved)
    assert _first_step(saved)["enabled"] is True
    assert saved["tags"][0] == "needs-mockup"
    assert set(_first_step(saved)) == {
        "id",
        "title",
        "kind",
        "role",
        "agent",
        "model",
        "when",
        "unless",
        "put",
        "drop",
        "outcomes",
        "guard",
        "priority",
        "enabled",
    }


def test_put_keeps_order_of_steps_as_sent(client: TestClient, department_id: int) -> None:
    """Порядок строк — присланный: исполнение задаёт `priority`, а не место в массиве."""
    document = default_process()
    document["steps"] = list(reversed(document["steps"]))
    saved = client.put(_process_url(department_id), json=document).json()["document"]
    assert [step["id"] for step in saved["steps"]] == [
        step["id"] for step in reversed(default_process()["steps"])
    ]


def test_put_rejects_invalid_document_and_keeps_previous_one(
    client: TestClient,
    department_id: int,
) -> None:
    """Отказ не трогает сохранённое: битый документ процессом не становится."""
    document = default_process()
    assert client.put(_process_url(department_id), json=document).status_code == 200

    broken = default_process()
    broken["steps"][0]["when"] = []
    response = client.put(_process_url(department_id), json=broken)
    assert response.status_code == 422
    assert client.get(_process_url(department_id)).json()["document"] == document


def test_put_accepts_roles_resolvers(client: TestClient, department_id: int) -> None:
    """`by-area` и `by-findings` — правила выбора, а не роли справочника."""
    document = default_process()
    assert {step["role"] for step in document["steps"]} >= {"by-area", "by-findings"}
    assert client.put(_process_url(department_id), json=document).status_code == 200


def test_put_accepts_live_agent_on_step(
    client: TestClient,
    department_id: int,
    open_code_agent: None,
) -> None:
    """Ступень с кодом живого агента сохраняется и возвращается документом."""
    document = default_process()
    _first_step(document)["agent"] = "opencode"
    response = client.put(_process_url(department_id), json=document)
    assert response.status_code == 200, response.text
    assert _first_step(response.json()["document"])["agent"] == "opencode"


def test_put_accepts_step_with_disabled_agent(
    client: TestClient,
    department_id: int,
) -> None:
    """Выключенный агент остаётся допустимым кодом ступени: ступень уходит диспетчеру."""
    for code, enabled in (("opencode", True), ("verify-ci", False)):
        created = client.post("/api/agents", json={"code": code, "title": code, "enabled": enabled})
        assert created.status_code == 201, created.text
    document = default_process()
    _first_step(document)["agent"] = "verify-ci"
    response = client.put(_process_url(department_id), json=document)
    assert response.status_code == 200, response.text
    assert _first_step(response.json()["document"])["agent"] == "verify-ci"


def test_put_hides_deleted_department(client: TestClient, department_id: int) -> None:
    """В удалённый отдел процесс не записать."""
    assert client.delete(f"/api/departments/{department_id}").status_code == 204
    assert client.put(_process_url(department_id), json=default_process()).status_code == 404


def test_get_normalizes_v4_document_without_model(
    client: TestClient,
    department_id: int,
    session_factory: sessionmaker[Session],
) -> None:
    """Старый v4 без `model` читается с `model: null` у каждой ступени."""
    with session_factory() as session:
        department = session.get(Department, department_id)
        assert department is not None
        legacy_v4 = default_process()
        for step in legacy_v4["steps"]:
            step.pop("model")
        department.process = legacy_v4
        session.commit()

    body = client.get(_process_url(department_id)).json()["document"]
    assert body["version"] == 4
    assert all(step["model"] is None for step in body["steps"])


def test_put_saves_step_model_and_rejects_unknown(client: TestClient, department_id: int) -> None:
    """`model` ступени — имя записи справочника; неизвестное имя — `422` текстом контракта."""
    created = client.post(
        "/api/models",
        json={
            "name": "claude-opus-fast",
            "runtime": "dsh",
            "provider": "anthropic",
            "model": "claude-opus-4-1",
            "variant": "fast",
        },
    )
    assert created.status_code == 201, created.text

    document = default_process()
    _step(document, "review")["model"] = "claude-opus-fast"
    _step(document, "merge").pop("model")
    response = client.put(_process_url(department_id), json=document)
    assert response.status_code == 200, response.text
    saved = response.json()["document"]
    assert _step(saved, "review")["model"] == "claude-opus-fast"
    assert _step(saved, "merge")["model"] is None
    assert all(
        step["model"] is None for step in saved["steps"] if step["id"] not in ("review", "merge")
    )
    assert _step(client.get(_process_url(department_id)).json()["document"], "review")["model"] == (
        "claude-opus-fast"
    )

    broken = default_process()
    _step(broken, "merge")["model"] = "нет-такой"
    failed = client.put(_process_url(department_id), json=broken)
    assert failed.status_code == 422
    assert failed.json()["detail"] == STEP_MODEL_UNKNOWN.format(id="merge", name="нет-такой")


def test_put_rejects_step_model_of_other_runtime(client: TestClient, department_id: int) -> None:
    """Модель ступени обязана совпадать со средой агента ступени (`null`/dsh → `dsh`)."""
    agent = client.post(
        "/api/agents", json={"code": "opencode", "title": "OpenCode", "runtime": "opencode"}
    )
    assert agent.status_code == 201, agent.text
    for name, runtime in (("dsh-model", "dsh"), ("oc-model", "opencode")):
        created = client.post(
            "/api/models",
            json={
                "name": name,
                "runtime": runtime,
                "provider": "p",
                "model": "m",
            },
        )
        assert created.status_code == 201, created.text

    # Ступень OpenCode с dsh-моделью — отказ.
    document = default_process()
    _step(document, "review").update({"agent": "opencode", "model": "dsh-model"})
    response = client.put(_process_url(department_id), json=document)
    assert response.status_code == 422
    assert response.json()["detail"] == STEP_MODEL_RUNTIME.format(
        id="review", runtime="opencode", name="dsh-model"
    )

    # Ступень диспетчера (agent null) с opencode-моделью — отказ.
    other = default_process()
    _step(other, "review")["model"] = "oc-model"
    mismatch = client.put(_process_url(department_id), json=other)
    assert mismatch.status_code == 422
    assert mismatch.json()["detail"] == STEP_MODEL_RUNTIME.format(
        id="review", runtime="dsh", name="oc-model"
    )

    # Подходящая модель среды сохраняется.
    _step(other, "review")["model"] = "dsh-model"
    matching = client.put(_process_url(department_id), json=other)
    assert matching.status_code == 200, matching.text
    assert _step(matching.json()["document"], "review")["model"] == "dsh-model"


# --- PUT: таблица отказов --------------------------------------------------


def _rejects(document: Any) -> str:
    """Текст отказа на документе: `ProcessError` из чистой проверки."""
    with pytest.raises(ProcessError) as caught:
        validate_process_document(document, ROLE_CODES, AGENT_RUNTIMES)
    return str(caught.value)


def test_rejects_unknown_version() -> None:
    assert _rejects(_document(version=1)) == VERSION_UNSUPPORTED
    assert _rejects(_document(version="4")) == VERSION_UNSUPPORTED
    # `True == 1` в Python: флаг версией не считается.
    assert _rejects(_document(version=True)) == VERSION_UNSUPPORTED


@pytest.mark.parametrize(
    "value",
    [None, "process", 42, [], {"version": 4, "steps": []}, {"version": 4, "tags": []}],
    ids=["null", "text", "number", "array", "no-tags", "no-steps"],
)
def test_rejects_wrong_shape(value: Any) -> None:
    assert _rejects(value) == SHAPE_INVALID


def test_rejects_tag_not_a_string() -> None:
    document = default_process()
    document["tags"].append({"key": "какая-то", "name": "метка"})
    assert _rejects(document) == SHAPE_INVALID
    document = default_process()
    document["tags"].append(None)
    assert _rejects(document) == SHAPE_INVALID


@pytest.mark.parametrize("name", ["", "   "], ids=["empty", "spaces"])
def test_rejects_empty_tag_name(name: Any) -> None:
    document = default_process()
    document["tags"].append(name)
    assert _rejects(document) == TAG_NAME_EMPTY


def test_rejects_duplicate_tag_name() -> None:
    document = default_process()
    document["tags"].append("ready-for-test")
    assert _rejects(document) == TAG_NAME_DUPLICATE.format(name="ready-for-test")


def test_rejects_unknown_step_agent() -> None:
    document = default_process()
    _step(document, "review")["agent"] = "нет-такого"
    assert _rejects(document) == STEP_AGENT_UNKNOWN.format(id="review", code="нет-такого")


def test_rejects_step_without_incoming_tags() -> None:
    document = default_process()
    _first_step(document)["when"] = []
    assert _rejects(document) == STEP_NO_WHEN.format(id="mockup")


def test_rejects_duplicate_step_id() -> None:
    document = default_process()
    document["steps"][1]["id"] = "mockup"
    assert _rejects(document) == STEP_ID_DUPLICATE.format(id="mockup")


def test_rejects_unknown_tag_in_step() -> None:
    document = default_process()
    _first_step(document)["put"] = ["какая-то"]
    assert _rejects(document) == STEP_TAG_UNKNOWN.format(id="mockup", tag="какая-то")


def test_rejects_unknown_kind() -> None:
    document = default_process()
    _first_step(document)["kind"] = "магия"
    assert _rejects(document) == STEP_KIND_UNKNOWN.format(id="mockup", kind="магия")


def test_rejects_unknown_role() -> None:
    document = default_process()
    _first_step(document)["role"] = "нет-такой"
    assert _rejects(document) == STEP_ROLE_UNKNOWN.format(id="mockup", role="нет-такой")


def test_rejects_deleted_role() -> None:
    """Роль, которой нет в живом справочнике, документом не принимается."""
    document = default_process()
    _first_step(document)["role"] = "ghost"
    assert _rejects(document) == STEP_ROLE_UNKNOWN.format(id="mockup", role="ghost")


def test_rejects_unknown_guard() -> None:
    document = default_process()
    _first_step(document)["guard"] = "свой-страж"
    assert _rejects(document) == STEP_GUARD_UNKNOWN.format(id="mockup", guard="свой-страж")


@pytest.mark.parametrize(
    "priority",
    [0, -1, 1000, 61.5, "61", None, True],
    ids=["zero", "negative", "too-big", "float", "text", "null", "bool"],
)
def test_rejects_bad_priority(priority: Any) -> None:
    document = default_process()
    _first_step(document)["priority"] = priority
    assert _rejects(document) == STEP_PRIORITY_INVALID.format(id="mockup")


def test_rejects_route_step_without_route_guard() -> None:
    document = default_process()
    route = document["steps"][1]
    route["guard"] = "dispatch"
    assert _rejects(document) == STEP_ROUTE_GUARD.format(id="route")


def test_rejects_outcomes_not_a_list() -> None:
    document = default_process()
    _step(document, "review")["outcomes"] = {"title": "SHIP"}
    assert _rejects(document) == OUTCOME_NOT_LIST.format(id="review")


def test_rejects_outcome_not_an_object() -> None:
    document = default_process()
    _step(document, "review")["outcomes"] = ["SHIP"]
    assert _rejects(document) == OUTCOME_SHAPE_INVALID.format(id="review")


@pytest.mark.parametrize("title", ["", "   ", None, 42], ids=["empty", "spaces", "null", "number"])
def test_rejects_empty_outcome_title(title: Any) -> None:
    document = default_process()
    _step(document, "review")["outcomes"] = [{"title": title, "put": [], "drop": []}]
    assert _rejects(document) == OUTCOME_TITLE_EMPTY.format(id="review")


def test_rejects_too_long_outcome_title() -> None:
    document = default_process()
    _step(document, "review")["outcomes"] = [
        {"title": "я" * (OUTCOME_TITLE_MAX_LENGTH + 1), "put": [], "drop": []},
    ]
    assert _rejects(document) == OUTCOME_TITLE_TOO_LONG.format(id="review")


@pytest.mark.parametrize(
    "title",
    ["<!-- opencode:stop -->", "a\nb", "SHIP\u200b"],
    ids=["marker", "newline", "zero-width"],
)
def test_rejects_unsafe_outcome_title(title: str) -> None:
    """Управляющие, `<>"` и невидимые `Cf` в названии — отказ, а не канал инъекции."""
    document = default_process()
    _step(document, "review")["outcomes"] = [{"title": title, "put": [], "drop": []}]
    assert _rejects(document) == OUTCOME_TITLE_INVALID.format(id="review")


@pytest.mark.parametrize("count", [20, 21], ids=["20-emoji", "21-emoji"])
def test_outcome_title_length_counts_code_points(count: int) -> None:
    """Длина считается по code points: 21 эмодзи — 21 символ, а не 42 UTF-16 units."""
    document = default_process()
    title = "😀" * count
    _step(document, "review")["outcomes"] = [{"title": title, "put": [], "drop": []}]
    saved = validate_process_document(document, ROLE_CODES, AGENT_RUNTIMES)
    assert _step(saved, "review")["outcomes"] == [{"title": title, "put": [], "drop": []}]


@pytest.mark.parametrize(
    ("first", "second"),
    [("Straße", "STRASSE"), ("İ", "i\u0307"), ("ﬀ", "ff")],
    ids=["casefold-ss", "dotted-i", "ligature"],
)
def test_rejects_outcome_titles_equal_after_nfkc_casefold(first: str, second: str) -> None:
    """Ключ уникальности — общий с поллером: NFKC + casefold."""
    document = default_process()
    _step(document, "review")["outcomes"] = [
        {"title": first, "put": [], "drop": []},
        {"title": second, "put": [], "drop": []},
    ]
    assert _rejects(document) == OUTCOME_TITLE_DUPLICATE.format(id="review", title=second)


def test_accepts_outcome_title_at_max_length() -> None:
    document = default_process()
    title = "я" * OUTCOME_TITLE_MAX_LENGTH
    _step(document, "review")["outcomes"] = [{"title": title, "put": [], "drop": []}]
    saved = validate_process_document(document, ROLE_CODES, AGENT_RUNTIMES)
    assert _step(saved, "review")["outcomes"] == [{"title": title, "put": [], "drop": []}]


def test_rejects_duplicate_outcome_titles_case_insensitive() -> None:
    document = default_process()
    _step(document, "review")["outcomes"] = [
        {"title": "SHIP", "put": [], "drop": []},
        {"title": "ship", "put": [], "drop": []},
    ]
    assert _rejects(document) == OUTCOME_TITLE_DUPLICATE.format(id="review", title="ship")


def test_rejects_more_than_eight_outcomes() -> None:
    document = default_process()
    _step(document, "review")["outcomes"] = [
        {"title": f"O{index}", "put": [], "drop": []} for index in range(OUTCOME_MAX + 1)
    ]
    assert _rejects(document) == OUTCOME_LIMIT.format(id="review")


def test_accepts_eight_outcomes() -> None:
    document = default_process()
    outcomes = [{"title": f"O{index}", "put": [], "drop": []} for index in range(OUTCOME_MAX)]
    _step(document, "review")["outcomes"] = outcomes
    saved = validate_process_document(document, ROLE_CODES, AGENT_RUNTIMES)
    assert _step(saved, "review")["outcomes"] == outcomes


def test_rejects_unknown_tag_in_outcome() -> None:
    document = default_process()
    _step(document, "review")["outcomes"] = [
        {"title": "SHIP", "put": ["какая-то"], "drop": []},
    ]
    assert _rejects(document) == STEP_TAG_UNKNOWN.format(id="review", tag="какая-то")


def test_rejects_non_list_outcome_labels() -> None:
    document = default_process()
    _step(document, "review")["outcomes"] = [
        {"title": "SHIP", "put": "ready-for-test", "drop": []},
    ]
    assert _rejects(document) == SHAPE_INVALID


@pytest.mark.parametrize("field", ["put", "drop"])
def test_rejects_null_outcome_labels(field: str) -> None:
    """`null` вместо массива — не «пусто», а неверная форма (контракт: массивы)."""
    document = default_process()
    outcome: dict[str, Any] = {"title": "SHIP", "put": [], "drop": []}
    outcome[field] = None
    _step(document, "review")["outcomes"] = [outcome]
    assert _rejects(document) == SHAPE_INVALID


@pytest.mark.parametrize("missing", ["put", "drop"])
def test_rejects_outcome_without_required_label_field(missing: str) -> None:
    """У исхода обязательны оба ключа: отсутствующий — не та форма объекта, что в контракте."""
    document = default_process()
    outcome = {"title": "SHIP", "put": [], "drop": []}
    outcome.pop(missing)
    _step(document, "review")["outcomes"] = [outcome]
    assert _rejects(document) == OUTCOME_SHAPE_INVALID.format(id="review")


def test_accepts_outcome_with_no_labels() -> None:
    """Пустые `put` и `drop` вместе — исход «ничего не менять»."""
    document = default_process()
    _step(document, "review")["outcomes"] = [{"title": "BLOCKED", "put": [], "drop": []}]
    saved = validate_process_document(document, ROLE_CODES, AGENT_RUNTIMES)
    assert _step(saved, "review")["outcomes"] == [{"title": "BLOCKED", "put": [], "drop": []}]


def test_outcomes_do_not_change_step_selection() -> None:
    """Исходы — не условие выбора: `when`/`unless`/`put`/`drop` от них не зависят."""
    document = default_process()
    _step(document, "review")["outcomes"] = [
        {"title": "SHIP", "put": ["ready-for-test"], "drop": ["for-code-review"]},
    ]
    saved = validate_process_document(document, ROLE_CODES, AGENT_RUNTIMES)
    before = _step(default_process(), "review")
    after = _step(saved, "review")
    for field in ("when", "unless", "put", "drop", "guard", "role", "agent"):
        assert after[field] == before[field]


def test_accepts_step_with_any_when_tags() -> None:
    """Входящие теги не задают владельца: конфликта «двух агентов» нет."""
    document = default_process()
    _step(document, "review")["when"] = ["for-code-review", "ready-for-test"]
    saved = validate_process_document(document, ROLE_CODES, AGENT_RUNTIMES)
    assert _step(saved, "review")["when"] == ["for-code-review", "ready-for-test"]
    assert _step(saved, "review")["agent"] is None


def test_converts_v2_agent_on_tag_to_step_agent() -> None:
    """v2 → v4: агент ступени — единственный код тега не `dsh` среди её `when`."""
    saved = validate_process_document(_v2_document(), ROLE_CODES, AGENT_RUNTIMES)
    assert saved["version"] == 4
    assert saved["tags"] == list(LEGACY_NAMES.values())
    by_id = {step["id"]: step for step in saved["steps"]}
    assert by_id["review"]["agent"] == "opencode"
    assert by_id["review"]["when"] == [LEGACY_NAMES["review"]]
    assert by_id["test"]["when"] == [LEGACY_NAMES["test"]]
    assert by_id["test"]["agent"] is None


def test_v2_dsh_tag_does_not_give_agent() -> None:
    """Тег, отданный диспетчеру, ступень не отбирает: `dsh` — не владелец."""
    saved = validate_process_document(_v2_document(agent_code="dsh"), ROLE_CODES, AGENT_RUNTIMES)
    assert {step["agent"] for step in saved["steps"]} == {None}


def test_v3_conversion_keeps_step_agent() -> None:
    """v3 → v4: агент уже на ступени и переживает замену ключей именами."""
    saved = validate_process_document(
        _v3_document(review_agent="opencode"), ROLE_CODES, AGENT_RUNTIMES
    )
    assert saved["version"] == 4
    assert _step(saved, "review")["agent"] == "opencode"
    assert _step(saved, "test")["agent"] is None


def test_v3_converted_names_match_defaults() -> None:
    """Один кейс с именами по умолчанию: v3 читается как v4 построчно."""
    saved = to_process_v4(_v3_document(names=DEFAULT_LEGACY_NAMES))
    assert saved == default_process()


def test_v3_nonstandard_names_reach_tags_and_steps() -> None:
    """Имена берутся из `tags[key].name`, а не из зашитой таблицы умолчаний."""
    saved = to_process_v4(_v3_document())
    assert saved is not None
    assert saved["tags"] == list(LEGACY_NAMES.values())
    assert _step(saved, "review")["when"] == ["review-me"]
    assert _step(saved, "dev-backend")["when"] == ["ready-for-develop", "area:backend-me"]


def test_tags_are_checked_before_steps() -> None:
    """Порядок отказов: ошибка справочника называется раньше ошибки ступени."""
    document = default_process()
    document["tags"].append("")
    _first_step(document)["when"] = []
    assert _rejects(document) == TAG_NAME_EMPTY


def test_step_duplicate_id_is_checked_before_when() -> None:
    """Внутри ступени дубль id называется раньше пустого `when`."""
    document = default_process()
    document["steps"][1]["id"] = "mockup"
    document["steps"][1]["when"] = []
    assert _rejects(document) == STEP_ID_DUPLICATE.format(id="mockup")


def test_put_rejects_unknown_step_agent_and_keeps_everything(
    api_client: TestClient, department_id: int
) -> None:
    """422 по неизвестному агенту ступени не пишет ни процесс, ни ревизию реестра."""
    _rebuild(api_client)
    before = api_client.get("/api/registry", headers=HEADERS)
    assert before.status_code == 200, before.text
    document = default_process()
    _step(document, "review")["agent"] = "blabla"

    response = api_client.put(_process_url(department_id), json=document)
    assert response.status_code == 422
    assert response.json()["detail"] == STEP_AGENT_UNKNOWN.format(id="review", code="blabla")
    assert api_client.get(_process_url(department_id)).json()["document"] is None
    after = api_client.get("/api/registry", headers=HEADERS)
    assert after.status_code == 200, after.text
    assert after.json() == before.json()


def test_to_process_v4_returns_none_for_unparsed_document() -> None:
    """Нечитаемый старый документ не превращается в выдуманную таблицу."""
    assert to_process_v4({"version": 3, "tags": [], "steps": []}) is None
    assert to_process_v4({"version": 1, "labels": {}, "steps": []}) is None


def test_unreadable_process_is_kept_in_registry_with_reason(
    api_client: TestClient,
    department_id: int,
    session_factory: sessionmaker[Session],
) -> None:
    """Нечитаемый v3 остаётся в реестре как есть, чтобы `processOf` назвал проблему.

    Если отдавать `process: null`, диспетчер решает, что процесса нет, и молча
    работает на умолчаниях: человек не видит, что сохранённый документ повреждён.
    """
    broken = {"version": 3, "tags": [], "steps": []}
    with session_factory() as session:
        department = session.get(Department, department_id)
        assert department is not None
        department.process = broken
        session.commit()

    _rebuild(api_client)
    row = _registry_department(api_client, department_id)
    assert row["process"] == broken
    assert to_process_v4(row["process"]) is None


@pytest.mark.parametrize(
    "document,text",
    [
        (_document(version=1), VERSION_UNSUPPORTED),
        ("мусор", SHAPE_INVALID),
        (_document(tags=[*DEFAULT_TAGS, ""]), TAG_NAME_EMPTY),
    ],
    ids=["version", "shape", "tag"],
)
def test_put_answers_422_with_contract_text(
    client: TestClient,
    department_id: int,
    document: Any,
    text: str,
) -> None:
    """Ручка отвечает `422` и тем же текстом, что чистая проверка."""
    response = client.put(_process_url(department_id), json=document)
    assert response.status_code == 422
    assert response.json()["detail"] == text
