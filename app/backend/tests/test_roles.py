"""Раздел «Роли»: справочник, правка из веба, мягкое удаление и связь с отделами.

Проверяется то, что видит человек и фронт: состав полей `GET /api/roles`, коды ответов
`POST`/`PATCH`/`DELETE` и дословные тексты отказов — они часть контракта, поэтому
сравниваются как строки, а не «какой-то 422».

Отдельная группа — граница с отделами: роль, стоящая в живом отделе, не удаляется, а
роль, удалённая до привязки, не принимается в `role_ids` тем же текстом, что и
несуществующая. Скиллы ролей живут в `test_skills.py`, машинные ручки — в `test_presets.py`.
"""

from collections.abc import Iterator
from datetime import datetime
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from app.api.departments import ROLE_UNKNOWN
from app.api.roles import (
    NO_FIELDS_TO_UPDATE,
    PERMISSION_ACTION_REQUIRED,
    PERMISSION_EFFECT_INVALID,
    PERMISSIONS_NOT_ARRAY,
    PERMISSIONS_TOO_MANY,
    ROLE_CODE_FORMAT,
    ROLE_CODE_IMMUTABLE,
    ROLE_CODE_REQUIRED,
    ROLE_CODE_TAKEN,
    ROLE_CODE_TOO_LONG,
    ROLE_DESCRIPTION_TOO_LONG,
    ROLE_IN_DEPARTMENTS,
    ROLE_MODE_INVALID,
    ROLE_NOT_FOUND,
    ROLE_PROMPT_NOT_TEXT,
    ROLE_PROMPT_TOO_LONG,
    ROLE_STEPS_INVALID,
    ROLE_TITLE_REQUIRED,
    ROLE_TITLE_TOO_LONG,
)
from app.models.department import Department, department_roles
from app.models.role import DEFAULT_ROLES, Role

ROLES_URL = "/api/roles"

PROJECT: dict[str, str] = {
    "name": "Workflow",
    "description": "Отдел разработки",
    "repo_url": "gidvantus/workflow",
}

# Поля ответа роли: `skill_count` считается на чтении, `updated_at` двигается при правке.
ROLE_FIELDS = {
    "id",
    "code",
    "title",
    "description",
    "prompt",
    "permissions",
    "steps",
    "mode",
    "skill_count",
    "updated_at",
}


@pytest.fixture(name="open_session")
def open_session_fixture(
    session_factory: sessionmaker[Session],
) -> Iterator[Session]:
    """Сессия к той же базе, что у клиента: ею в тестах заводятся строки в обход API."""
    session = session_factory()
    try:
        yield session
    finally:
        session.close()


def _create_role(client: TestClient, **payload: Any) -> dict[str, Any]:
    """Живая роль через API: код и название задаются вызывающим, остальное — по умолчанию."""
    body: dict[str, Any] = {"code": "data-analyst", "title": "Дата-аналитик"}
    body.update(payload)
    response = client.post(ROLES_URL, json=body)
    assert response.status_code == 201, response.text
    return response.json()


def _roles(client: TestClient) -> list[dict[str, Any]]:
    """Список ролей как его видит фронт."""
    return client.get(ROLES_URL).json()


def _project_id(client: TestClient) -> int:
    """Живой проект: без него вложенный путь создания отдела отвечает `404`."""
    response = client.post("/api/projects", json=PROJECT)
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def test_list_returns_seeded_roles_with_new_fields(client: TestClient) -> None:
    """Десять ролей сида, у каждой — описание, число скиллов и время правки."""
    body = _roles(client)

    assert len(body) == 10
    assert [item["code"] for item in body] == [code for code, _title in DEFAULT_ROLES]
    assert [item["id"] for item in body] == list(range(1, 11))
    for item in body:
        assert set(item) == ROLE_FIELDS
        assert item["description"] == ""
        assert item["prompt"] == ""
        assert item["permissions"] == []
        assert item["steps"] == 120
        assert item["mode"] == "subagent"
        assert item["skill_count"] == 0
        assert isinstance(datetime.fromisoformat(item["updated_at"]), datetime)


def test_create_returns_created_role(client: TestClient) -> None:
    """`201` и полная строка роли: новая роль становится последней в списке."""
    response = client.post(
        ROLES_URL,
        json={"code": "data-analyst", "title": "Дата-аналитик", "description": "Считает метрики"},
    )

    assert response.status_code == 201
    body = response.json()
    assert set(body) == ROLE_FIELDS
    assert body["id"] == 11
    assert body["code"] == "data-analyst"
    assert body["title"] == "Дата-аналитик"
    assert body["description"] == "Считает метрики"
    assert body["skill_count"] == 0

    assert _roles(client)[-1] == body


def test_create_without_description_stores_empty_string(client: TestClient) -> None:
    """Описание необязательно: в базе пустая строка, а не `null`."""
    body = _create_role(client)

    assert body["description"] == ""
    assert _roles(client)[-1]["description"] == ""


def test_create_trims_code_and_title(client: TestClient) -> None:
    """Пробелы по краям кода и названия срезаются: код — имя каталога пресета."""
    body = _create_role(client, code="  data-analyst  ", title="  Дата-аналитик  ")

    assert body["code"] == "data-analyst"
    assert body["title"] == "Дата-аналитик"


def test_create_with_existing_code_conflicts(client: TestClient) -> None:
    """Код живой роли занят: `409` и текст контракта."""
    response = client.post(ROLES_URL, json={"code": "analyst", "title": "Ещё аналитик"})

    assert response.status_code == 409
    assert response.json()["detail"] == ROLE_CODE_TAKEN


def test_create_with_code_of_deleted_role_conflicts(client: TestClient) -> None:
    """Код мягко удалённой роли не переиспользуется: `409`, второй строки не появляется."""
    body = _create_role(client)
    assert client.delete(f"{ROLES_URL}/{body['id']}").status_code == 204

    response = client.post(ROLES_URL, json={"code": "data-analyst", "title": "Дата-аналитик"})

    assert response.status_code == 409
    assert response.json()["detail"] == ROLE_CODE_TAKEN


@pytest.mark.parametrize(
    ("payload", "detail"),
    [
        ({"title": "Без кода"}, ROLE_CODE_REQUIRED),
        ({"code": "", "title": "Пустой код"}, ROLE_CODE_REQUIRED),
        ({"code": "   ", "title": "Одни пробелы"}, ROLE_CODE_REQUIRED),
        ({"code": "Data-Analyst", "title": "Заглавные"}, ROLE_CODE_FORMAT),
        ({"code": "data_analyst", "title": "Подчёркивание"}, ROLE_CODE_FORMAT),
        ({"code": "-lead", "title": "Дефис первым"}, ROLE_CODE_FORMAT),
        ({"code": "аналитик", "title": "Кириллица"}, ROLE_CODE_FORMAT),
        ({"code": "a" * 51, "title": "Длинный код"}, ROLE_CODE_TOO_LONG),
        ({"code": "data-analyst"}, ROLE_TITLE_REQUIRED),
        ({"code": "data-analyst", "title": "  "}, ROLE_TITLE_REQUIRED),
        ({"code": "data-analyst", "title": "я" * 101}, ROLE_TITLE_TOO_LONG),
    ],
)
def test_create_validates_code_and_title(
    client: TestClient,
    payload: dict[str, str],
    detail: str,
) -> None:
    """Пределы и формат кода и названия: `422` с дословным текстом контракта."""
    response = client.post(ROLES_URL, json=payload)

    assert response.status_code == 422
    assert response.json()["detail"] == detail
    # Отказ ничего не создаёт: список остаётся сидовым.
    assert len(_roles(client)) == 10


def test_create_rejects_too_long_description(client: TestClient) -> None:
    """Описание роли длиннее 2000 символов — `422`."""
    response = client.post(
        ROLES_URL,
        json={"code": "data-analyst", "title": "Дата-аналитик", "description": "я" * 2001},
    )

    assert response.status_code == 422
    assert response.json()["detail"] == ROLE_DESCRIPTION_TOO_LONG


def test_create_accepts_maximum_lengths(client: TestClient) -> None:
    """Ровно предельные значения принимаются: граница включительная."""
    body = _create_role(
        client,
        code="a" * 50,
        title="я" * 100,
        description="я" * 2000,
    )

    assert len(body["code"]) == 50
    assert len(body["title"]) == 100
    assert len(body["description"]) == 2000


def test_patch_updates_title_and_description(client: TestClient) -> None:
    """`PATCH` меняет название и описание и двигает `updated_at`."""
    before = _roles(client)[0]

    response = client.patch(
        f"{ROLES_URL}/1",
        json={"title": "Системный аналитик", "description": "Собирает требования"},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["title"] == "Системный аналитик"
    assert body["description"] == "Собирает требования"
    assert body["code"] == "analyst"
    assert body["updated_at"] != before["updated_at"]
    assert _roles(client)[0] == body


def test_patch_field_absent_is_untouched(client: TestClient) -> None:
    """Поля, которого нет в теле, правка не касается: описание остаётся прежним."""
    client.patch(f"{ROLES_URL}/1", json={"description": "Собирает требования"})

    response = client.patch(f"{ROLES_URL}/1", json={"title": "Системный аналитик"})

    assert response.status_code == 200
    assert response.json()["description"] == "Собирает требования"


def test_patch_clears_description(client: TestClient) -> None:
    """Пустая строка и `null` стирают описание: «не заполнено» — это пусто."""
    client.patch(f"{ROLES_URL}/1", json={"description": "Собирает требования"})

    assert client.patch(f"{ROLES_URL}/1", json={"description": ""}).json()["description"] == ""
    assert client.patch(f"{ROLES_URL}/1", json={"description": None}).json()["description"] == ""


def test_patch_code_is_rejected(client: TestClient) -> None:
    """Код неизменяем: `422`, а не молчаливое игнорирование присланного значения."""
    response = client.patch(f"{ROLES_URL}/1", json={"code": "system-analyst"})

    assert response.status_code == 422
    assert response.json()["detail"] == ROLE_CODE_IMMUTABLE
    assert _roles(client)[0]["code"] == "analyst"


def test_patch_empty_body_is_rejected(client: TestClient) -> None:
    """Пустое тело — `422`: правка без полей ничего не значит."""
    response = client.patch(f"{ROLES_URL}/1", json={})

    assert response.status_code == 422
    assert response.json()["detail"] == NO_FIELDS_TO_UPDATE


def test_patch_unknown_role(client: TestClient) -> None:
    """Неизвестный `id` — `404` с текстом контракта."""
    response = client.patch(f"{ROLES_URL}/999", json={"title": "Кто-то"})

    assert response.status_code == 404
    assert response.json()["detail"] == ROLE_NOT_FOUND


def test_patch_deleted_role_is_not_found(client: TestClient) -> None:
    """Мягко удалённая роль не правится: `404`, воскрешения через `PATCH` нет."""
    body = _create_role(client)
    assert client.delete(f"{ROLES_URL}/{body['id']}").status_code == 204

    response = client.patch(f"{ROLES_URL}/{body['id']}", json={"title": "Дата-аналитик"})

    assert response.status_code == 404
    assert response.json()["detail"] == ROLE_NOT_FOUND


def test_delete_is_soft_and_hides_role(client: TestClient) -> None:
    """`204`: роль уходит из списка, строка в базе остаётся, второй `DELETE` — `404`."""
    body = _create_role(client)

    response = client.delete(f"{ROLES_URL}/{body['id']}")

    assert response.status_code == 204
    assert response.content == b""
    assert body["code"] not in [item["code"] for item in _roles(client)]
    assert client.delete(f"{ROLES_URL}/{body['id']}").status_code == 404


def test_delete_keeps_row_in_database(client: TestClient, open_session: Session) -> None:
    """Строка остаётся в базе с `deleted_at`: удаление мягкое, история не рвётся."""
    body = _create_role(client)
    client.delete(f"{ROLES_URL}/{body['id']}")

    role = open_session.get(Role, body["id"])
    assert role is not None
    assert role.deleted_at is not None


def test_delete_unknown_role(client: TestClient) -> None:
    """Неизвестный `id` — `404`."""
    response = client.delete(f"{ROLES_URL}/999")

    assert response.status_code == 404
    assert response.json()["detail"] == ROLE_NOT_FOUND


def test_delete_role_in_department_conflicts(client: TestClient) -> None:
    """Роль в живом отделе не удаляется: `409`, отдел не теряет роль молча."""
    project_id = _project_id(client)
    department = client.post(f"/api/projects/{project_id}/departments", json={"kind_id": 1}).json()
    patched = client.patch(
        f"/api/departments/{department['id']}",
        json={"role_ids": [1], "windows": [{"start_time": "09:00", "end_time": "18:00"}]},
    )
    assert patched.status_code == 200, patched.text
    assert [role["id"] for role in patched.json()["roles"]] == [1]

    response = client.delete(f"{ROLES_URL}/1")

    assert response.status_code == 409
    assert response.json()["detail"] == ROLE_IN_DEPARTMENTS
    assert "analyst" in [item["code"] for item in _roles(client)]


def test_delete_role_succeeds_after_department_frees_it(client: TestClient) -> None:
    """Убрали роль из отдела — её можно удалить: отказ держится на живой связи."""
    project_id = _project_id(client)
    department = client.post(f"/api/projects/{project_id}/departments", json={"kind_id": 1}).json()
    window = [{"start_time": "09:00", "end_time": "18:00"}]
    client.patch(f"/api/departments/{department['id']}", json={"role_ids": [1], "windows": window})
    client.patch(f"/api/departments/{department['id']}", json={"role_ids": [], "windows": window})

    response = client.delete(f"{ROLES_URL}/1")

    assert response.status_code == 204


def test_deleted_role_disappears_from_department(
    client: TestClient,
    open_session: Session,
) -> None:
    """Мягко удалённая роль не показывается в отделе, даже если связь осталась.

    Через API это состояние не собрать (роль в живом отделе не удаляется), поэтому
    строка связи заводится напрямую — фильтр `secondaryjoin` обязан её отбросить.
    """
    project_id = _project_id(client)
    department = client.post(f"/api/projects/{project_id}/departments", json={"kind_id": 1}).json()
    window = [{"start_time": "09:00", "end_time": "18:00"}]
    client.patch(f"/api/departments/{department['id']}", json={"role_ids": [2], "windows": window})

    row = open_session.get(Department, department["id"])
    assert row is not None
    role = open_session.get(Role, 2)
    assert role is not None
    role.deleted_at = datetime(2026, 11, 21, 12, 0)
    open_session.commit()

    body = client.get(f"/api/projects/{project_id}/departments").json()

    assert body[0]["roles"] == []


def test_deleted_role_is_not_accepted_in_department(client: TestClient) -> None:
    """Удалённая роль в `role_ids` — тот же `422`, что и несуществующая."""
    project_id = _project_id(client)
    department = client.post(f"/api/projects/{project_id}/departments", json={"kind_id": 1}).json()
    body = _create_role(client)
    assert client.delete(f"{ROLES_URL}/{body['id']}").status_code == 204

    response = client.patch(
        f"/api/departments/{department['id']}",
        json={
            "role_ids": [body["id"]],
            "windows": [{"start_time": "09:00", "end_time": "18:00"}],
        },
    )

    assert response.status_code == 422
    assert response.json()["detail"] == ROLE_UNKNOWN


# ── настройки агента: промт, права, шаги и режим ────────────────────────────


def test_create_stores_agent_settings(client: TestClient) -> None:
    """Промт, права, шаги и режим сохраняются и возвращаются как присланы."""
    body = _create_role(
        client,
        prompt="# Письма\n\nГотовь письмо по резюме.",
        permissions=[
            {"action": "skill", "resource": "*", "effect": "deny"},
            {"action": "skill", "resource": "creator-cover-letter", "effect": "allow"},
        ],
        steps=60,
        mode="all",
    )

    assert body["prompt"] == "# Письма\n\nГотовь письмо по резюме."
    assert body["permissions"] == [
        {"action": "skill", "resource": "*", "effect": "deny"},
        {"action": "skill", "resource": "creator-cover-letter", "effect": "allow"},
    ]
    assert body["steps"] == 60
    assert body["mode"] == "all"
    assert _roles(client)[-1] == body


def test_patch_updates_agent_settings(client: TestClient) -> None:
    """`PATCH` меняет каждое поле агента и не трогает остальные."""
    role = _create_role(client)

    response = client.patch(
        f"{ROLES_URL}/{role['id']}",
        json={
            "prompt": "# Роль\n\nНовый промт.",
            "permissions": [{"action": "edit", "resource": "*", "effect": "deny"}],
            "steps": 30,
            "mode": "primary",
        },
    )

    assert response.status_code == 200
    body = response.json()
    assert body["prompt"] == "# Роль\n\nНовый промт."
    assert body["permissions"] == [{"action": "edit", "resource": "*", "effect": "deny"}]
    assert body["steps"] == 30
    assert body["mode"] == "primary"
    assert body["title"] == role["title"]


def test_patch_keeps_agent_settings_when_absent(client: TestClient) -> None:
    """Поле, которого нет в теле, остаётся прежним: правка названия не стирает права."""
    role = _create_role(
        client,
        prompt="Промт",
        permissions=[{"action": "edit", "resource": "*", "effect": "allow"}],
        steps=40,
        mode="all",
    )

    response = client.patch(f"{ROLES_URL}/{role['id']}", json={"title": "Другое имя"})

    assert response.status_code == 200
    body = response.json()
    assert body["title"] == "Другое имя"
    assert body["prompt"] == "Промт"
    assert body["permissions"] == [{"action": "edit", "resource": "*", "effect": "allow"}]
    assert body["steps"] == 40
    assert body["mode"] == "all"


@pytest.mark.parametrize(
    ("payload", "detail"),
    [
        ({"prompt": "x" * 20001}, ROLE_PROMPT_TOO_LONG),
        ({"prompt": 123}, ROLE_PROMPT_NOT_TEXT),
        ({"steps": 0}, ROLE_STEPS_INVALID),
        ({"steps": 1001}, ROLE_STEPS_INVALID),
        ({"steps": True}, ROLE_STEPS_INVALID),
        ({"steps": "10"}, ROLE_STEPS_INVALID),
        ({"mode": "boss"}, ROLE_MODE_INVALID),
        ({"mode": 5}, ROLE_MODE_INVALID),
        ({"permissions": {}}, PERMISSIONS_NOT_ARRAY),
        ({"permissions": [{}]}, PERMISSION_ACTION_REQUIRED),
        (
            {"permissions": [{"action": "edit", "resource": "*", "effect": "maybe"}]},
            PERMISSION_EFFECT_INVALID,
        ),
        (
            {"permissions": [{"action": "edit", "resource": "x", "effect": "allow"}] * 101},
            PERMISSIONS_TOO_MANY,
        ),
    ],
)
def test_create_rejects_invalid_agent_settings(
    client: TestClient,
    payload: dict[str, Any],
    detail: str,
) -> None:
    """Отказы по настройкам агента — те же дословные `422`, что в контракте."""
    response = client.post(ROLES_URL, json={"code": "letter-creator", "title": "Письма", **payload})

    assert response.status_code == 422
    assert response.json()["detail"] == detail


def test_agent_defaults_match_seeded_roles() -> None:
    """Каталог промтов покрывает только роли сида и содержит рабочие значения."""
    from app.models.role import AGENT_MODES
    from app.models.role_agent_defaults import ROLE_AGENT_DEFAULTS

    seeded = {code for code, _title in DEFAULT_ROLES}
    assert set(ROLE_AGENT_DEFAULTS) <= seeded
    for defaults in ROLE_AGENT_DEFAULTS.values():
        assert defaults["mode"] in AGENT_MODES
        assert 1 <= int(defaults["steps"]) <= 1000
        assert isinstance(defaults["prompt"], str) and defaults["prompt"].strip() != ""
        assert isinstance(defaults["permissions"], list) and defaults["permissions"]
        for permission in defaults["permissions"]:
            assert set(permission) == {"action", "resource", "effect"}
            assert permission["effect"] in {"allow", "deny"}


# ── копирование роли ────────────────────────────────────────────────────────

COPY_OF_ANALYST: dict[str, str] = {
    "code": "analyst-copy",
    "title": "Аналитик (копия)",
    "description": "Копия системного аналитика",
}


def _agent_role(client: TestClient) -> dict[str, Any]:
    """Роль с заполненными настройками и двумя скиллами: исходник для копии."""
    role = _create_role(
        client,
        code="letter-creator",
        title="Письма",
        description="Собирает письмо по резюме",
        prompt="# Письма\n\nГотовь письмо по резюме.",
        permissions=[
            {"action": "skill", "resource": "*", "effect": "deny"},
            {"action": "skill", "resource": "creator-cover-letter", "effect": "allow"},
        ],
        steps=60,
        mode="all",
    )
    for code, title in (("cover-letter", "Письмо"), ("resume-check", "Проверка резюме")):
        response = client.post(
            f"{ROLES_URL}/{role['id']}/skills",
            json={
                "code": code,
                "title": title,
                "description": f"Описание {code}",
                "sections": [{"title": "Шаги", "body": f"## {code}\n\n```\nselect 1;\n```\n"}],
            },
        )
        assert response.status_code == 201, response.text
    return role


def test_copy_of_role_without_skills(client: TestClient) -> None:
    """Копия роли без скиллов: `201`, `skill_count` равен нулю."""
    response = client.post(f"{ROLES_URL}/1/copy", json=COPY_OF_ANALYST)

    assert response.status_code == 201
    body = response.json()
    assert body["skill_count"] == 0
    assert client.get(f"{ROLES_URL}/{body['id']}/skills").json() == []


def test_copy_copies_agent_settings_and_skills(client: TestClient) -> None:
    """`201`: новые код, название и описание, настройки и живые скиллы — из исходной."""
    source = _agent_role(client)

    response = client.post(f"{ROLES_URL}/{source['id']}/copy", json=COPY_OF_ANALYST)

    assert response.status_code == 201
    body = response.json()
    assert set(body) == ROLE_FIELDS
    assert body["id"] != source["id"]
    assert body["code"] == COPY_OF_ANALYST["code"]
    assert body["title"] == COPY_OF_ANALYST["title"]
    assert body["description"] == COPY_OF_ANALYST["description"]
    assert body["prompt"] == source["prompt"]
    assert body["permissions"] == source["permissions"]
    assert body["steps"] == source["steps"]
    assert body["mode"] == source["mode"]
    assert body["skill_count"] == 2
    assert _roles(client)[-1] == body

    source_skills = client.get(f"{ROLES_URL}/{source['id']}/skills").json()
    copy_skills = client.get(f"{ROLES_URL}/{body['id']}/skills").json()
    assert [item["code"] for item in copy_skills] == ["cover-letter", "resume-check"]
    assert copy_skills[0]["sections"] == source_skills[0]["sections"]
    assert copy_skills[1]["sections"] == source_skills[1]["sections"]
    assert [item["id"] for item in copy_skills] != [item["id"] for item in source_skills]
    assert [item["title"] for item in copy_skills] == ["Письмо", "Проверка резюме"]


def test_copy_does_not_change_source_role(client: TestClient) -> None:
    """Исходная роль и её скиллы после копии те же: копия — новые строки."""
    source = _agent_role(client)
    source_skills = client.get(f"{ROLES_URL}/{source['id']}/skills").json()
    source_row = next(item for item in _roles(client) if item["id"] == source["id"])

    client.post(f"{ROLES_URL}/{source['id']}/copy", json=COPY_OF_ANALYST)

    assert client.get(f"{ROLES_URL}/{source['id']}/skills").json() == source_skills
    roles = _roles(client)
    unchanged = next(item for item in roles if item["id"] == source["id"])
    assert unchanged == source_row
    assert len(roles) == 10 + 2


def test_copy_skips_deleted_skills(client: TestClient) -> None:
    """Мягко удалённый скилл не копируется: `skill_count` считает живые."""
    source = _agent_role(client)
    skills = client.get(f"{ROLES_URL}/{source['id']}/skills").json()
    assert client.delete(f"/api/skills/{skills[0]['id']}").status_code == 204

    body = client.post(f"{ROLES_URL}/{source['id']}/copy", json=COPY_OF_ANALYST).json()

    assert body["skill_count"] == 1
    copy_skills = client.get(f"{ROLES_URL}/{body['id']}/skills").json()
    assert [item["code"] for item in copy_skills] == ["resume-check"]


def test_copy_does_not_copy_departments(client: TestClient, open_session: Session) -> None:
    """Копия не попадает в отделы: связи `department_roles` не переезжают."""
    project_id = _project_id(client)
    department = client.post(f"/api/projects/{project_id}/departments", json={"kind_id": 1}).json()
    window = [{"start_time": "09:00", "end_time": "18:00"}]
    assert (
        client.patch(
            f"/api/departments/{department['id']}",
            json={"role_ids": [1], "windows": window},
        ).status_code
        == 200
    )

    body = client.post(f"{ROLES_URL}/1/copy", json=COPY_OF_ANALYST).json()

    in_departments = open_session.execute(
        select(department_roles.c.department_id).where(department_roles.c.role_id == body["id"])
    ).all()
    assert in_departments == []


def test_copy_with_live_code_conflicts(client: TestClient) -> None:
    """Код живой роли занят: `409`, новой строки не появляется."""
    before = len(_roles(client))

    response = client.post(
        f"{ROLES_URL}/1/copy",
        json={**COPY_OF_ANALYST, "code": "dev-backend"},
    )

    assert response.status_code == 409
    assert response.json()["detail"] == ROLE_CODE_TAKEN
    assert len(_roles(client)) == before


def test_copy_with_code_of_deleted_role_conflicts(client: TestClient) -> None:
    """Код мягко удалённой роли занят навсегда: `409`, полуроли не остаётся."""
    deleted = _create_role(client)
    assert client.delete(f"{ROLES_URL}/{deleted['id']}").status_code == 204
    before = len(_roles(client))

    response = client.post(
        f"{ROLES_URL}/1/copy",
        json={**COPY_OF_ANALYST, "code": deleted["code"]},
    )

    assert response.status_code == 409
    assert response.json()["detail"] == ROLE_CODE_TAKEN
    assert len(_roles(client)) == before


def test_copy_of_deleted_role_is_not_found(client: TestClient) -> None:
    """Мягко удалённая исходная роль не копируется: `404`."""
    body = _create_role(client)
    assert client.delete(f"{ROLES_URL}/{body['id']}").status_code == 204

    response = client.post(f"{ROLES_URL}/{body['id']}/copy", json=COPY_OF_ANALYST)

    assert response.status_code == 404
    assert response.json()["detail"] == ROLE_NOT_FOUND


def test_copy_of_unknown_role_is_not_found(client: TestClient) -> None:
    """Неизвестный `id` исходной роли — `404`."""
    response = client.post(f"{ROLES_URL}/999/copy", json=COPY_OF_ANALYST)

    assert response.status_code == 404
    assert response.json()["detail"] == ROLE_NOT_FOUND


@pytest.mark.parametrize("role_id", [2**63, -1])
def test_copy_of_out_of_range_role_id_is_not_found(client: TestClient, role_id: int) -> None:
    """id вне `BIGINT` — `404`, а не `500`: до базы такое значение не доходит."""
    response = client.post(f"{ROLES_URL}/{role_id}/copy", json=COPY_OF_ANALYST)

    assert response.status_code == 404
    assert response.json()["detail"] == ROLE_NOT_FOUND
    assert len(_roles(client)) == 10


@pytest.mark.parametrize(
    ("payload", "detail"),
    [
        ({"title": "Без кода"}, ROLE_CODE_REQUIRED),
        ({"code": "", "title": "Пустой код"}, ROLE_CODE_REQUIRED),
        ({"code": "Copy", "title": "Заглавные"}, ROLE_CODE_FORMAT),
        ({"code": "a" * 51, "title": "Длинный код"}, ROLE_CODE_TOO_LONG),
        ({"code": "analyst-copy"}, ROLE_TITLE_REQUIRED),
        ({"code": "analyst-copy", "title": "  "}, ROLE_TITLE_REQUIRED),
        ({"code": "analyst-copy", "title": "я" * 101}, ROLE_TITLE_TOO_LONG),
        (
            {"code": "analyst-copy", "title": "Копия", "description": "я" * 2001},
            ROLE_DESCRIPTION_TOO_LONG,
        ),
    ],
)
def test_copy_validates_code_and_title(
    client: TestClient,
    payload: dict[str, str],
    detail: str,
) -> None:
    """Поля копии проверяются теми же `_code`/`_required_text`/`_optional_text`."""
    before = len(_roles(client))

    response = client.post(f"{ROLES_URL}/1/copy", json=payload)

    assert response.status_code == 422
    assert response.json()["detail"] == detail
    assert len(_roles(client)) == before


def test_copy_trims_code_and_title(client: TestClient) -> None:
    """Пробелы по краям кода и названия срезаются, описание пустое — допустимо."""
    body = client.post(
        f"{ROLES_URL}/1/copy",
        json={"code": "  analyst-copy  ", "title": "  Аналитик (копия)  "},
    ).json()

    assert body["code"] == "analyst-copy"
    assert body["title"] == "Аналитик (копия)"
    assert body["description"] == ""
    assert body["prompt"] == ""
    assert body["skill_count"] == 0
