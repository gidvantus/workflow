"""Ручка `/api/schema` и страж пометки токена в документе OpenAPI.

Страница «API» собирает состав ручек только из этого документа, поэтому тесты держат три
свойства: ручка отдаёт полный документ, состав документа совпадает с составом
приложения, а у каждой ручки с зависимостью `require_registry_token` объявлен `401`.
"""

from collections.abc import Iterator
from typing import Any

from fastapi import FastAPI, status
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

from app import main
from app.api.registry import require_registry_token

# Методы, которые попадают в документ, — в нижнем регистре, как ключи операции в `paths`.
HTTP_METHODS = ("get", "post", "put", "patch", "delete")


def _api_routes(app: FastAPI) -> Iterator[APIRoute]:
    """Все `APIRoute` приложения, включая вложенные роутеры.

    Свежий FastAPI держит `include_router` лениво: в `app.routes` лежит `_IncludedRouter`,
    а сами `APIRoute` — в его `original_router.routes`. Обход рекурсивный, чтобы тест не
    зависел от того, развернул ли фреймворк роутеры заранее.
    """

    def walk(routes: list[Any]) -> Iterator[APIRoute]:
        for route in routes:
            if isinstance(route, APIRoute):
                yield route
                continue
            nested = getattr(route, "original_router", None)
            if nested is not None:
                yield from walk(nested.routes)

    yield from walk(app.routes)


def _has_token_dependency(route: APIRoute) -> bool:
    """Есть ли в цепочке зависимостей ручки `require_registry_token`."""

    def walk(dependencies: list[Any]) -> bool:
        for dependency in dependencies:
            if dependency.call is require_registry_token:
                return True
            if walk(dependency.dependencies):
                return True
        return False

    return walk(route.dependant.dependencies)


def test_schema_returns_openapi_document(client: TestClient) -> None:
    """`GET /api/schema` — `200` и объект с полным документом OpenAPI."""
    response = client.get("/api/schema")

    assert response.status_code == 200
    document = response.json()
    assert isinstance(document, dict)
    assert document["openapi"]
    assert document["info"]["title"]
    assert isinstance(document["components"]["schemas"], dict)
    assert document["paths"]


def test_schema_paths_match_application_routes(client: TestClient) -> None:
    """Пары «путь, метод» в документе совпадают с составом приложения."""
    response = client.get("/api/schema")

    document = response.json()
    documented = {
        (path, method)
        for path, operations in document["paths"].items()
        for method in operations
        if method in HTTP_METHODS
    }
    application = {
        (route.path, method)
        for route in _api_routes(main.app)
        if route.include_in_schema
        for method in (item.lower() for item in (route.methods or set()))
    }

    assert documented == application
    assert ("/api/schema", "get") in documented


def test_token_routes_declare_unauthorized() -> None:
    """У каждой ручки с `require_registry_token` ответ `401` объявлен в документе."""
    guarded = [route for route in _api_routes(main.app) if _has_token_dependency(route)]

    assert guarded
    missing = [
        route.path for route in guarded if status.HTTP_401_UNAUTHORIZED not in route.responses
    ]
    assert missing == []
