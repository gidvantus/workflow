"""Справочник моделей `/api/models`: ручные записи, синк и тексты отказов.

Контракт `#139`: `GET` отдаёт ручные и синхронизированные записи по `name`, `POST`
заводит ручную, `DELETE` удаляет только ручную, `PUT /api/models/sync` под токеном
заменяет только `source=sync` и не теряет ручные. Тексты отказов показываются на
экране дословно, поэтому они сверяются строками таблицы контракта.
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


def _create(client: TestClient, **overrides: object) -> object:
    payload = {
        "name": "claude-opus-fast",
        "providerID": "anthropic",
        "modelID": "claude-opus-4-1",
        "variant": "fast",
        "title": "Claude Opus 4.1",
    }
    payload.update(overrides)
    return client.post("/api/models", json=payload)


def _sync(client: TestClient, entries: list[object]) -> object:
    return client.put("/api/models/sync", json={"models": entries}, headers=HEADERS)


def test_get_returns_empty_list(client: TestClient) -> None:
    response = client.get("/api/models")
    assert response.status_code == 200
    assert response.json() == []


def test_post_creates_manual_model_and_get_orders_by_name(client: TestClient) -> None:
    first = _create(client, name="zeta", title="Zeta")
    assert first.status_code == 201
    assert first.json() == {
        "id": first.json()["id"],
        "name": "zeta",
        "providerID": "anthropic",
        "modelID": "claude-opus-4-1",
        "variant": "fast",
        "title": "Zeta",
        "source": "manual",
    }
    second = _create(client, name="alpha", variant=None, title=None)
    assert second.status_code == 201
    assert second.json()["variant"] is None
    assert second.json()["title"] == "alpha"

    listed = client.get("/api/models")
    assert [row["name"] for row in listed.json()] == ["alpha", "zeta"]
    assert all(row["source"] == "manual" for row in listed.json())


def test_post_empty_variant_and_title_normalize(client: TestClient) -> None:
    response = _create(client, variant="  ", title="  ")
    assert response.status_code == 201
    assert response.json()["variant"] is None
    assert response.json()["title"] == "claude-opus-fast"


@pytest.mark.parametrize(
    ("overrides", "detail"),
    [
        ({"name": "  "}, api.NAME_REQUIRED),
        ({"name": "a" * 121}, api.NAME_TOO_LONG),
        ({"providerID": ""}, api.PROVIDER_REQUIRED),
        ({"modelID": " "}, api.MODEL_ID_REQUIRED),
        ({"variant": "v" * 81}, api.VARIANT_TOO_LONG),
        ({"title": "t" * 121}, api.TITLE_TOO_LONG),
    ],
)
def test_post_rejects_fields_with_contract_texts(
    client: TestClient, overrides: dict[str, object], detail: str
) -> None:
    response = _create(client, **overrides)
    assert response.status_code == 422
    assert response.json()["detail"] == detail
    assert client.get("/api/models").json() == []


def test_post_rejects_duplicate_name(client: TestClient) -> None:
    assert _create(client).status_code == 201
    response = _create(client, title="Другая подпись")
    assert response.status_code == 409
    assert response.json()["detail"] == api.NAME_TAKEN


def test_delete_manual_model(client: TestClient) -> None:
    created = _create(client).json()
    response = client.delete(f"/api/models/{created['id']}")
    assert response.status_code == 204
    assert client.get("/api/models").json() == []

    missing = client.delete(f"/api/models/{created['id']}")
    assert missing.status_code == 404
    assert missing.json()["detail"] == api.MODEL_NOT_FOUND


def test_delete_sync_model_is_409_with_contract_text(api_client: TestClient) -> None:
    response = _sync(api_client, [{"name": "glm", "providerID": "opencode", "modelID": "glm-4.6"}])
    assert response.status_code == 200
    model = api_client.get("/api/models").json()[0]
    assert model["source"] == "sync"

    refused = api_client.delete(f"/api/models/{model['id']}")
    assert refused.status_code == 409
    assert refused.json()["detail"] == api.SYNC_MODEL_UNDELETABLE


def test_sync_without_or_with_wrong_token_is_401(
    client: TestClient, api_client: TestClient
) -> None:
    payload = {"models": [{"name": "glm", "providerID": "opencode", "modelID": "glm-4.6"}]}
    assert client.put("/api/models/sync", json=payload).status_code == 401
    wrong = client.put("/api/models/sync", json=payload, headers={"X-Registry-Token": "bad"})
    assert wrong.status_code == 401
    assert wrong.json()["detail"] == "Токен реестра не принят"
    assert api_client.get("/api/models").json() == []


def test_sync_replaces_only_sync_rows_and_keeps_manual(
    api_client: TestClient, client: TestClient
) -> None:
    created = _create(api_client, name="manual-one", title="Ручная")
    assert created.status_code == 201

    first = _sync(
        api_client,
        [
            {
                "name": "opencode/glm-4.6",
                "providerID": "opencode",
                "modelID": "glm-4.6",
                "title": "GLM-4.6",
            },
            {"name": "manual-one", "providerID": "x", "modelID": "y"},
        ],
    )
    assert first.status_code == 200, first.text
    assert first.json() == {"synced": 1, "skipped": ["manual-one"]}

    rows = client.get("/api/models").json()
    assert [(row["name"], row["source"]) for row in rows] == [
        ("manual-one", "manual"),
        ("opencode/glm-4.6", "sync"),
    ]
    sync_row = next(row for row in rows if row["source"] == "sync")
    assert sync_row["variant"] is None
    assert sync_row["title"] == "GLM-4.6"

    second = _sync(
        api_client,
        [{"name": "opencode/kimi", "providerID": "opencode", "modelID": "kimi"}],
    )
    assert second.json() == {"synced": 1, "skipped": []}
    after = client.get("/api/models").json()
    assert [(row["name"], row["source"]) for row in after] == [
        ("manual-one", "manual"),
        ("opencode/kimi", "sync"),
    ]
    assert after[0]["id"] == created.json()["id"]


@pytest.mark.parametrize(
    ("entry", "detail"),
    [
        ({"name": "", "providerID": "p", "modelID": "m"}, api.NAME_REQUIRED),
        ({"name": "n", "providerID": "", "modelID": "m"}, api.PROVIDER_REQUIRED),
        ({"name": "n", "providerID": "p", "modelID": ""}, api.MODEL_ID_REQUIRED),
        (
            {"name": "n", "providerID": "p", "modelID": "m", "variant": "v" * 81},
            api.VARIANT_TOO_LONG,
        ),
        ({"name": "n", "providerID": "p", "modelID": "m", "title": "t" * 121}, api.TITLE_TOO_LONG),
    ],
)
def test_sync_validates_entries_and_is_atomic(
    api_client: TestClient, entry: dict[str, object], detail: str
) -> None:
    assert (
        _sync(api_client, [{"name": "keep", "providerID": "p", "modelID": "m"}]).status_code == 200
    )
    broken = _sync(
        api_client,
        [
            {"name": "new", "providerID": "p", "modelID": "m"},
            entry,
        ],
    )
    assert broken.status_code == 422
    assert broken.json()["detail"] == detail
    assert [row["name"] for row in api_client.get("/api/models").json()] == ["keep"]


def test_post_and_sync_accept_long_provider_and_model_ids(
    api_client: TestClient,
) -> None:
    """`providerID`/`modelID` не ограничены длиной: длинные значения доходят до базы и читаются."""
    long_provider = "p" * 250
    long_model = "m" * 250
    created = _create(api_client, name="manual-long", providerID=long_provider, modelID=long_model)
    assert created.status_code == 201, created.text
    assert created.json()["providerID"] == long_provider
    assert created.json()["modelID"] == long_model

    sync_provider = "s" * 250
    sync_model = "n" * 250
    synced = _sync(
        api_client,
        [{"name": "opencode/long", "providerID": sync_provider, "modelID": sync_model}],
    )
    assert synced.status_code == 200, synced.text
    assert synced.json() == {"synced": 1, "skipped": []}

    rows = api_client.get("/api/models").json()
    assert [(row["name"], row["providerID"], row["modelID"], row["source"]) for row in rows] == [
        ("manual-long", long_provider, long_model, "manual"),
        ("opencode/long", sync_provider, sync_model, "sync"),
    ]


def test_sync_rejects_non_ascii_token_as_401(api_client: TestClient) -> None:
    """Не-ASCII заголовок токена — контрактный `401`, а не `500` из `compare_digest`."""
    payload = {"models": [{"name": "glm", "providerID": "opencode", "modelID": "glm-4.6"}]}
    non_ascii = api_client.put(
        "/api/models/sync", json=payload, headers={"X-Registry-Token": b"\xe9"}
    )
    assert non_ascii.status_code == 401
    assert non_ascii.json()["detail"] == "Токен реестра не принят"

    assert api_client.put("/api/models/sync", json=payload).status_code == 401
    assert api_client.put("/api/models/sync", json=payload, headers=HEADERS).status_code == 200


def test_sync_rejects_duplicate_names_in_payload(api_client: TestClient) -> None:
    response = _sync(
        api_client,
        [
            {"name": "dup", "providerID": "p", "modelID": "m1"},
            {"name": "dup", "providerID": "p", "modelID": "m2"},
        ],
    )
    assert response.status_code == 422
    assert response.json()["detail"] == api.SYNC_DUPLICATE.format(name="dup")
    assert api_client.get("/api/models").json() == []
