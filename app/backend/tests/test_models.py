"""Справочник моделей `/api/models`: ручные записи, рантаймы, синк и тексты отказов.

Контракт `#139`: `GET` отдаёт ручные и синхронизированные записи по `name`,
`POST` заводит ручную (`runtime`: `opencode`/`dsh`, `provider`, `model`), `DELETE`
удаляет только ручную, `PUT /api/models/sync` под токеном заменяет только
`source=sync` указанного `runtime` и не теряет ручные записи и записи другого
рантайма. Тексты отказов показываются на экране дословно.
"""

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from app import main
from app.api import models as api
from app.config import Settings, get_settings

TOKEN = "registry-test-token"
HEADERS = {"X-Registry-Token": TOKEN}


def _settings(token: str) -> Settings:
    return Settings(database_url="sqlite+pysqlite:///:memory:", registry_token=token)


@pytest.fixture(name="api_client")
def api_client_fixture(client: TestClient) -> Iterator[TestClient]:
    main.app.dependency_overrides[get_settings] = lambda: _settings(TOKEN)
    try:
        yield client
    finally:
        main.app.dependency_overrides.pop(get_settings, None)


def _entry(**overrides: object) -> dict[str, object]:
    entry: dict[str, object] = {
        "name": "claude-opus-fast",
        "runtime": "opencode",
        "provider": "anthropic",
        "model": "claude-opus-4-1",
        "variant": "fast",
        "title": "Claude Opus 4.1",
    }
    entry.update(overrides)
    return entry


def _create(client: TestClient, **overrides: object) -> object:
    return client.post("/api/models", json=_entry(**overrides))


def _sync(client: TestClient, runtime: str, entries: list[object]) -> object:
    return client.put(
        "/api/models/sync", json={"runtime": runtime, "models": entries}, headers=HEADERS
    )


def test_get_returns_empty_list(client: TestClient) -> None:
    response = client.get("/api/models")
    assert response.status_code == 200
    assert response.json() == []


def test_post_creates_manual_model_and_get_orders_by_name(api_client: TestClient) -> None:
    first = _create(api_client, name="zeta", runtime="dsh", title="Zeta")
    assert first.status_code == 201, first.text
    assert first.json() == {
        "id": first.json()["id"],
        "name": "zeta",
        "runtime": "dsh",
        "provider": "anthropic",
        "model": "claude-opus-4-1",
        "variant": "fast",
        "title": "Zeta",
        "source": "manual",
    }
    second = _create(api_client, name="alpha", variant=None, title=None)
    assert second.status_code == 201, second.text
    assert second.json()["runtime"] == "opencode"
    assert second.json()["variant"] is None
    assert second.json()["title"] == "alpha"

    listed = api_client.get("/api/models")
    assert [row["name"] for row in listed.json()] == ["alpha", "zeta"]
    assert [row["runtime"] for row in listed.json()] == ["opencode", "dsh"]
    assert all(row["source"] == "manual" for row in listed.json())


def test_post_empty_variant_and_title_normalize(api_client: TestClient) -> None:
    response = _create(api_client, variant="  ", title="  ")
    assert response.status_code == 201
    assert response.json()["variant"] is None
    assert response.json()["title"] == "claude-opus-fast"


@pytest.mark.parametrize(
    ("overrides", "detail"),
    [
        ({"name": "  "}, api.NAME_REQUIRED),
        ({"name": "a" * 121}, api.NAME_TOO_LONG),
        ({"runtime": ""}, api.RUNTIME_REQUIRED),
        ({"runtime": "http"}, api.RUNTIME_REQUIRED),
        ({"runtime": None}, api.RUNTIME_REQUIRED),
        ({"provider": ""}, api.PROVIDER_REQUIRED),
        ({"model": " "}, api.MODEL_REQUIRED),
        ({"variant": "v" * 81}, api.VARIANT_TOO_LONG),
        ({"title": "t" * 121}, api.TITLE_TOO_LONG),
    ],
)
def test_post_rejects_fields_with_contract_texts(
    api_client: TestClient, overrides: dict[str, object], detail: str
) -> None:
    response = _create(api_client, **overrides)
    assert response.status_code == 422
    assert response.json()["detail"] == detail
    assert api_client.get("/api/models").json() == []


def test_post_rejects_duplicate_name(api_client: TestClient) -> None:
    assert _create(api_client).status_code == 201
    response = _create(api_client, title="Другая подпись")
    assert response.status_code == 409
    assert response.json()["detail"] == api.NAME_TAKEN
    # Имя уникально на весь справочник, даже если среда другая.
    other = _create(api_client, runtime="dsh")
    assert other.status_code == 409
    assert other.json()["detail"] == api.NAME_TAKEN


def test_delete_manual_model(api_client: TestClient) -> None:
    created = _create(api_client).json()
    response = api_client.delete(f"/api/models/{created['id']}")
    assert response.status_code == 204
    assert api_client.get("/api/models").json() == []

    missing = api_client.delete(f"/api/models/{created['id']}")
    assert missing.status_code == 404
    assert missing.json()["detail"] == api.MODEL_NOT_FOUND


def test_delete_sync_model_is_409_with_contract_text(api_client: TestClient) -> None:
    response = _sync(
        api_client, "opencode", [{"name": "glm", "provider": "opencode", "model": "glm-4.6"}]
    )
    assert response.status_code == 200
    model = api_client.get("/api/models").json()[0]
    assert model["source"] == "sync"

    refused = api_client.delete(f"/api/models/{model['id']}")
    assert refused.status_code == 409
    assert refused.json()["detail"] == api.SYNC_MODEL_UNDELETABLE


def test_sync_without_or_with_wrong_token_is_401(
    client: TestClient, api_client: TestClient
) -> None:
    payload = {
        "runtime": "opencode",
        "models": [{"name": "glm", "provider": "opencode", "model": "glm-4.6"}],
    }
    assert client.put("/api/models/sync", json=payload).status_code == 401
    wrong = client.put("/api/models/sync", json=payload, headers={"X-Registry-Token": "bad"})
    assert wrong.status_code == 401
    assert wrong.json()["detail"] == "Токен реестра не принят"
    assert api_client.get("/api/models").json() == []


def test_sync_replaces_only_its_runtime_and_keeps_manual_and_other_runtime(
    api_client: TestClient,
) -> None:
    manual = _create(api_client, name="manual-one", title="Ручная")
    assert manual.status_code == 201

    first = _sync(
        api_client,
        "opencode",
        [
            {
                "name": "opencode/glm-4.6",
                "provider": "opencode",
                "model": "glm-4.6",
                "title": "GLM-4.6",
            },
            {"name": "manual-one", "provider": "x", "model": "y"},
        ],
    )
    assert first.status_code == 200, first.text
    assert first.json() == {
        "runtime": "opencode",
        "synced": 1,
        "skipped": ["manual-one"],
    }

    dsh = _sync(
        api_client,
        "dsh",
        [
            {"name": "dsh/anthropic/claude", "provider": "anthropic", "model": "claude"},
            {"name": "opencode/glm-4.6", "provider": "x", "model": "y"},
        ],
    )
    assert dsh.status_code == 200, dsh.text
    assert dsh.json() == {
        "runtime": "dsh",
        "synced": 1,
        "skipped": ["opencode/glm-4.6"],
    }
    rows = api_client.get("/api/models").json()
    assert [(row["name"], row["runtime"], row["source"]) for row in rows] == [
        ("dsh/anthropic/claude", "dsh", "sync"),
        ("manual-one", "opencode", "manual"),
        ("opencode/glm-4.6", "opencode", "sync"),
    ]
    assert rows[1]["id"] == manual.json()["id"]

    # Повторный синк opencode заменяет только свой рантайм: dsh и ручная на месте.
    second = _sync(
        api_client,
        "opencode",
        [{"name": "opencode/kimi", "provider": "opencode", "model": "kimi"}],
    )
    assert second.json() == {"runtime": "opencode", "synced": 1, "skipped": []}
    after = api_client.get("/api/models").json()
    assert [(row["name"], row["runtime"], row["source"]) for row in after] == [
        ("dsh/anthropic/claude", "dsh", "sync"),
        ("manual-one", "opencode", "manual"),
        ("opencode/kimi", "opencode", "sync"),
    ]


@pytest.mark.parametrize(
    ("entry", "detail"),
    [
        ({"name": "", "provider": "p", "model": "m"}, api.NAME_REQUIRED),
        ({"name": "n", "provider": "", "model": "m"}, api.PROVIDER_REQUIRED),
        ({"name": "n", "provider": "p", "model": ""}, api.MODEL_REQUIRED),
        ({"name": "n", "provider": "p", "model": "m", "variant": "v" * 81}, api.VARIANT_TOO_LONG),
        ({"name": "n", "provider": "p", "model": "m", "title": "t" * 121}, api.TITLE_TOO_LONG),
    ],
)
def test_sync_validates_entries_and_is_atomic(
    api_client: TestClient, entry: dict[str, object], detail: str
) -> None:
    assert (
        _sync(api_client, "opencode", [{"name": "keep", "provider": "p", "model": "m"}]).status_code
        == 200
    )
    broken = _sync(
        api_client,
        "opencode",
        [{"name": "new", "provider": "p", "model": "m"}, entry],
    )
    assert broken.status_code == 422
    assert broken.json()["detail"] == detail
    assert [row["name"] for row in api_client.get("/api/models").json()] == ["keep"]


def test_sync_rejects_bad_runtime_and_body_with_contract_texts(api_client: TestClient) -> None:
    no_runtime = api_client.put(
        "/api/models/sync",
        json={"models": [{"name": "glm", "provider": "opencode", "model": "glm-4.6"}]},
        headers=HEADERS,
    )
    assert no_runtime.status_code == 422
    assert no_runtime.json()["detail"] == api.RUNTIME_REQUIRED

    bad_runtime = api_client.put(
        "/api/models/sync",
        json={"runtime": "http", "models": []},
        headers=HEADERS,
    )
    assert bad_runtime.status_code == 422
    assert bad_runtime.json()["detail"] == api.RUNTIME_REQUIRED

    not_array = api_client.put(
        "/api/models/sync",
        json={"runtime": "opencode", "models": "not-array"},
        headers=HEADERS,
    )
    assert not_array.status_code == 422
    assert not_array.json()["detail"] == api.SYNC_BODY_INVALID

    missing_array = api_client.put("/api/models/sync", json={"runtime": "dsh"}, headers=HEADERS)
    assert missing_array.status_code == 422
    assert missing_array.json()["detail"] == api.SYNC_BODY_INVALID


def test_sync_rejects_duplicate_names_in_payload(api_client: TestClient) -> None:
    response = _sync(
        api_client,
        "opencode",
        [
            {"name": "dup", "provider": "p", "model": "m1"},
            {"name": "dup", "provider": "p", "model": "m2"},
        ],
    )
    assert response.status_code == 422
    assert response.json()["detail"] == api.SYNC_DUPLICATE.format(name="dup")
    assert api_client.get("/api/models").json() == []


def test_post_and_sync_accept_long_provider_and_model_ids(api_client: TestClient) -> None:
    """`provider`/`model` не ограничены длиной: длинные значения доходят до базы и читаются."""
    long_provider = "p" * 250
    long_model = "m" * 250
    created = _create(
        api_client, name="manual-long", runtime="dsh", provider=long_provider, model=long_model
    )
    assert created.status_code == 201, created.text
    assert created.json()["provider"] == long_provider
    assert created.json()["model"] == long_model

    sync_provider = "s" * 250
    sync_model = "n" * 250
    synced = _sync(
        api_client,
        "opencode",
        [{"name": "opencode/long", "provider": sync_provider, "model": sync_model}],
    )
    assert synced.status_code == 200, synced.text
    assert synced.json() == {"runtime": "opencode", "synced": 1, "skipped": []}

    rows = api_client.get("/api/models").json()
    assert [
        (row["name"], row["runtime"], row["provider"], row["model"], row["source"]) for row in rows
    ] == [
        ("manual-long", "dsh", long_provider, long_model, "manual"),
        ("opencode/long", "opencode", sync_provider, sync_model, "sync"),
    ]


def test_sync_rejects_non_ascii_token_as_401(api_client: TestClient) -> None:
    """Не-ASCII заголовок токена — контрактный `401`, а не `500` из `compare_digest`."""
    payload = {
        "runtime": "opencode",
        "models": [{"name": "glm", "provider": "opencode", "model": "glm-4.6"}],
    }
    non_ascii = api_client.put(
        "/api/models/sync", json=payload, headers={"X-Registry-Token": b"\xe9"}
    )
    assert non_ascii.status_code == 401
    assert non_ascii.json()["detail"] == "Токен реестра не принят"

    assert api_client.put("/api/models/sync", json=payload).status_code == 401
    assert api_client.put("/api/models/sync", json=payload, headers=HEADERS).status_code == 200
