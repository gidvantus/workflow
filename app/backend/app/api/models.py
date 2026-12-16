"""Ручки справочника моделей: `GET`/`POST`/`DELETE /api/models` и машинный синк.

Справочник один на всё приложение: ручные записи (`source=manual`) заводит и удаляет
человек, синхронизированные (`source=sync`) — только машинная ручка
`PUT /api/models/sync` с заголовком `X-Registry-Token`. У записи есть среда запуска
`runtime` (`opencode` или `dsh`); синк приносит массив своего рантайма и заменяет
только записи `source=sync` этого рантайма в одной транзакции. Тело проверяется до
изменений, поэтому ошибка не трогает справочник; имена, занятые ручными записями или
записями другого рантайма, не перетираются и возвращаются в `skipped`.

**Порядок проверок** фиксирован — имя, среда, провайдер, идентификатор, вариант,
название — и тексты отказов взяты дословно из таблицы контракта: экран показывает
`detail` как есть и своих формулировок не сочиняет.
"""

from collections.abc import Mapping
from typing import Annotated, Any

from fastapi import APIRouter, Body, Depends, HTTPException, Response, status
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.registry import require_registry_token
from app.db import get_db
from app.models.model import (
    MODEL_RUNTIMES,
    NAME_MAX_LENGTH,
    RUNTIME_OPENCODE,
    SOURCE_MANUAL,
    SOURCE_SYNC,
    TITLE_MAX_LENGTH,
    VARIANT_MAX_LENGTH,
    Model,
    list_models,
    model_item,
)
from app.schemas.model import ModelItem, ModelSyncResponse

router = APIRouter(prefix="/api/models", tags=["models"])

DbSession = Annotated[Session, Depends(get_db)]

# Тексты отказов — часть контракта: человек и фронт видят их дословно.
NAME_REQUIRED = "Укажите имя модели"
NAME_TOO_LONG = "Имя модели длиннее 120 символов"
RUNTIME_REQUIRED = "Укажите среду модели: opencode или dsh"
PROVIDER_REQUIRED = "Укажите провайдера модели"
MODEL_REQUIRED = "Укажите идентификатор модели"
VARIANT_TOO_LONG = "Вариант модели длиннее 80 символов"
TITLE_TOO_LONG = "Название модели длиннее 120 символов"
SYNC_BODY_INVALID = "Тело синхронизации: нужен массив models"
SYNC_DUPLICATE = "Имя модели повторяется в синхронизации: {name}"
NAME_TAKEN = "Модель с таким именем уже есть"
SYNC_MODEL_UNDELETABLE = "Синхронизированную модель удаляет синхронизация"
MODEL_NOT_FOUND = "Модель не найдена"
BODY_INVALID = "Нужен объект модели с полями name, runtime, provider, model"


def _reject(detail: str) -> HTTPException:
    """Отказ проверки: `422` с текстом, который фронт показывает дословно."""
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail)


def _text(raw: Any) -> str:
    """Строковое поле из тела: `None` и не строка читаются как пустая строка."""
    return raw.strip() if isinstance(raw, str) else ""


def _runtime(raw: Any) -> str:
    """Среда запуска модели: обязательна и только `opencode` или `dsh`."""
    value = _text(raw)
    if not value or value not in MODEL_RUNTIMES:
        raise _reject(RUNTIME_REQUIRED)
    return value


def _parse_entry(raw: Any, runtime: str | None = None) -> dict[str, Any]:
    """Одна запись из тела `POST` или элемента `PUT /api/models/sync`.

    У синка среда задана сверху (`runtime` тела) и применяется ко всем записям:
    поля `runtime` у элемента нет. У `POST` среда берётся из самой записи.
    """
    if not isinstance(raw, dict):
        raise _reject(BODY_INVALID)
    name = _text(raw.get("name"))
    if not name:
        raise _reject(NAME_REQUIRED)
    if len(name) > NAME_MAX_LENGTH:
        raise _reject(NAME_TOO_LONG)
    entry_runtime = runtime if runtime is not None else _runtime(raw.get("runtime"))
    provider = _text(raw.get("provider"))
    if not provider:
        raise _reject(PROVIDER_REQUIRED)
    model = _text(raw.get("model"))
    if not model:
        raise _reject(MODEL_REQUIRED)
    variant = _text(raw.get("variant")) or None
    if variant is not None and len(variant) > VARIANT_MAX_LENGTH:
        raise _reject(VARIANT_TOO_LONG)
    title = _text(raw.get("title")) or name
    if len(title) > TITLE_MAX_LENGTH:
        raise _reject(TITLE_TOO_LONG)
    return {
        "name": name,
        "runtime": entry_runtime,
        "provider": provider,
        "model": model,
        "variant": variant,
        "title": title,
    }


def _parse_sync(payload: Any) -> tuple[str, list[dict[str, Any]]]:
    """Проверить всё тело синка до любых изменений в базе."""
    if not isinstance(payload, dict):
        raise _reject(RUNTIME_REQUIRED)
    runtime = _runtime(payload.get("runtime"))
    if not isinstance(payload.get("models"), list):
        raise _reject(SYNC_BODY_INVALID)
    entries: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in payload["models"]:
        entry = _parse_entry(raw, runtime)
        name = entry["name"]
        if name in seen:
            raise _reject(SYNC_DUPLICATE.format(name=name))
        seen.add(name)
        entries.append(entry)
    return runtime, entries


def _entry_model(entry: dict[str, Any], source: str) -> Model:
    """Строка `models` из проверенной записи."""
    return Model(
        name=entry["name"],
        runtime=entry["runtime"],
        provider=entry["provider"],
        model=entry["model"],
        variant=entry["variant"],
        title=entry["title"],
        source=source,
    )


@router.get("", response_model=list[ModelItem], summary="Справочник моделей")
def list_models_route(db: DbSession) -> list[dict[str, Any]]:
    """Ручные и синхронизированные записи справочника в порядке `name`."""
    return [model_item(row) for row in list_models(db)]


@router.post(
    "",
    status_code=status.HTTP_201_CREATED,
    response_model=ModelItem,
    summary="Добавить ручную модель",
    responses={
        status.HTTP_409_CONFLICT: {"description": f"Имя занято: «{NAME_TAKEN}»."},
        status.HTTP_422_UNPROCESSABLE_CONTENT: {
            "description": "Тексты отказов проверки полей — в таблице контракта."
        },
    },
)
def create_model(db: DbSession, payload: Annotated[Any, Body()] = None) -> dict[str, Any]:
    """`201` и запись справочника; дубль имени — `409` с текстом контракта."""
    entry = _parse_entry(payload)
    taken = db.scalar(select(Model.id).where(Model.name == entry["name"]))
    if taken is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, NAME_TAKEN)
    model = _entry_model(entry, SOURCE_MANUAL)
    db.add(model)
    try:
        db.commit()
    except IntegrityError as error:
        db.rollback()
        raise HTTPException(status.HTTP_409_CONFLICT, NAME_TAKEN) from error
    db.refresh(model)
    return model_item(model)


@router.delete(
    "/{model_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Удалить ручную модель",
    responses={
        status.HTTP_404_NOT_FOUND: {"description": f"Модели нет: «{MODEL_NOT_FOUND}»."},
        status.HTTP_409_CONFLICT: {"description": f"Запись синка: «{SYNC_MODEL_UNDELETABLE}»."},
    },
)
def delete_model(model_id: int, db: DbSession) -> Response:
    """Удаляет только ручную запись; синхронизированную `409` — ею управляет синк."""
    model = db.get(Model, model_id)
    if model is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, MODEL_NOT_FOUND)
    if model.source == SOURCE_SYNC:
        raise HTTPException(status.HTTP_409_CONFLICT, SYNC_MODEL_UNDELETABLE)
    db.delete(model)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.put(
    "/sync",
    response_model=ModelSyncResponse,
    summary="Синхронизировать модели рантайма",
    dependencies=[Depends(require_registry_token)],
    responses={
        status.HTTP_401_UNAUTHORIZED: {"description": "Нет токена: «Токен реестра не принят»."},
        status.HTTP_422_UNPROCESSABLE_CONTENT: {
            "description": "Тексты отказов проверки полей — в таблице контракта."
        },
    },
)
def sync_models(db: DbSession, payload: Annotated[Any, Body()] = None) -> dict[str, Any]:
    """Заменить записи `source=sync` указанного рантайма, не трогая остальные.

    Всё тело проверяется до первого изменения; удаление и вставка идут одной
    транзакцией. Ручные записи и записи других рантаймов остаются; имена, занятые
    ими, не перетираются и возвращаются в `skipped` в порядке присланного списка.
    """
    runtime, entries = _parse_sync(payload)
    blocked_names: set[str] = set(
        db.scalars(
            select(Model.name).where(~((Model.source == SOURCE_SYNC) & (Model.runtime == runtime)))
        ).all()
    )
    db.execute(delete(Model).where(Model.source == SOURCE_SYNC, Model.runtime == runtime))
    synced = 0
    skipped: list[str] = []
    for entry in entries:
        if entry["name"] in blocked_names:
            skipped.append(str(entry["name"]))
            continue
        db.add(_entry_model(entry, SOURCE_SYNC))
        synced += 1
    db.commit()
    return {"runtime": runtime, "synced": synced, "skipped": skipped}


def model_runtimes(db: Session) -> Mapping[str, str]:
    """Карта «имя модели → среда запуска»: по ней процесс проверяет `model` ступени."""
    return {
        name: runtime
        for name, runtime in db.execute(select(Model.name, Model.runtime)).all()
        if name
    }


def model_names(db: Session) -> list[str]:
    """Имена всех моделей справочника: ими ограничен `model` ступени процесса."""
    return [name for name in db.scalars(select(Model.name).order_by(Model.name)) if name]


__all__ = [
    "BODY_INVALID",
    "MODEL_NOT_FOUND",
    "MODEL_REQUIRED",
    "NAME_REQUIRED",
    "NAME_TAKEN",
    "NAME_TOO_LONG",
    "PROVIDER_REQUIRED",
    "RUNTIME_OPENCODE",
    "RUNTIME_REQUIRED",
    "SYNC_BODY_INVALID",
    "SYNC_DUPLICATE",
    "SYNC_MODEL_UNDELETABLE",
    "TITLE_TOO_LONG",
    "VARIANT_TOO_LONG",
    "create_model",
    "delete_model",
    "list_models_route",
    "model_names",
    "model_runtimes",
    "router",
    "sync_models",
]
