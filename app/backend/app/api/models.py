"""Ручки справочника моделей: `GET`/`POST`/`DELETE /api/models` и машинный синк.

Справочник один на всё приложение: ручные записи (`source=manual`) заводит и удаляет
человек, синхронизированные (`source=sync`) — только машинная ручка
`PUT /api/models/sync` с заголовком `X-Registry-Token`. Синк заменяет свои записи
целиком в одной транзакции: тело проверяется до изменений, поэтому ошибка не трогает
справочник; имена, занятые ручными записями, синк не перетирает и возвращает в
`skipped`.

**Порядок проверок** фиксирован — имя, провайдер, идентификатор, вариант, название —
и тексты отказов взяты дословно из таблицы контракта: экран показывает `detail` как
есть и своих формулировок не сочиняет.
"""

from collections.abc import Sequence
from typing import Annotated, Any

from fastapi import APIRouter, Body, Depends, HTTPException, Response, status
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.registry import require_registry_token
from app.db import get_db
from app.models.model import (
    NAME_MAX_LENGTH,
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
PROVIDER_REQUIRED = "Укажите провайдера модели"
MODEL_ID_REQUIRED = "Укажите идентификатор модели"
VARIANT_TOO_LONG = "Вариант модели длиннее 80 символов"
TITLE_TOO_LONG = "Название модели длиннее 120 символов"
SYNC_DUPLICATE = "Имя модели повторяется в синхронизации: {name}"
NAME_TAKEN = "Модель с таким именем уже есть"
SYNC_MODEL_UNDELETABLE = "Синхронизированную модель удаляет синхронизация"
MODEL_NOT_FOUND = "Модель не найдена"
BODY_INVALID = "Нужен объект модели с полями name, providerID, modelID"


def _reject(detail: str) -> HTTPException:
    """Отказ проверки: `422` с текстом, который фронт показывает дословно."""
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail)


def _text(raw: Any) -> str:
    """Строковое поле из тела: `None` и не строка читаются как пустая строка."""
    return raw.strip() if isinstance(raw, str) else ""


def _parse_entry(raw: Any) -> dict[str, Any]:
    """Одна запись из тела `POST` или элемента `PUT /api/models/sync`."""
    if not isinstance(raw, dict):
        raise _reject(BODY_INVALID)
    name = _text(raw.get("name"))
    if not name:
        raise _reject(NAME_REQUIRED)
    if len(name) > NAME_MAX_LENGTH:
        raise _reject(NAME_TOO_LONG)
    provider_id = _text(raw.get("providerID"))
    if not provider_id:
        raise _reject(PROVIDER_REQUIRED)
    model_id = _text(raw.get("modelID"))
    if not model_id:
        raise _reject(MODEL_ID_REQUIRED)
    variant = _text(raw.get("variant")) or None
    if variant is not None and len(variant) > VARIANT_MAX_LENGTH:
        raise _reject(VARIANT_TOO_LONG)
    title = _text(raw.get("title")) or name
    if len(title) > TITLE_MAX_LENGTH:
        raise _reject(TITLE_TOO_LONG)
    return {
        "name": name,
        "provider_id": provider_id,
        "model_id": model_id,
        "variant": variant,
        "title": title,
    }


def _parse_sync(payload: Any) -> list[dict[str, Any]]:
    """Проверить всё тело синка до любых изменений в базе."""
    if not isinstance(payload, dict) or not isinstance(payload.get("models"), list):
        raise _reject(BODY_INVALID)
    entries: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in payload["models"]:
        entry = _parse_entry(raw)
        name = entry["name"]
        if name in seen:
            raise _reject(SYNC_DUPLICATE.format(name=name))
        seen.add(name)
        entries.append(entry)
    return entries


def _entry_model(entry: dict[str, Any], source: str) -> Model:
    """Строка `models` из проверенной записи."""
    return Model(
        name=entry["name"],
        provider_id=entry["provider_id"],
        model_id=entry["model_id"],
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
    summary="Синхронизировать модели OpenCode",
    dependencies=[Depends(require_registry_token)],
    responses={
        status.HTTP_401_UNAUTHORIZED: {"description": "Нет токена: «Токен реестра не принят»."},
        status.HTTP_422_UNPROCESSABLE_CONTENT: {
            "description": "Тексты отказов проверки полей — в таблице контракта."
        },
    },
)
def sync_models(db: DbSession, payload: Annotated[Any, Body()] = None) -> dict[str, Any]:
    """Заменить записи `source=sync` целиком, не трогая ручные.

    Всё тело проверяется до первого изменения; удаление и вставка идут одной
    транзакцией. Имена, занятые ручными записями, не перетираются и возвращаются
    в `skipped` в порядке присланного списка.
    """
    entries = _parse_sync(payload)
    manual_names: set[str] = set(
        db.scalars(select(Model.name).where(Model.source == SOURCE_MANUAL)).all()
    )
    db.execute(delete(Model).where(Model.source == SOURCE_SYNC))
    synced = 0
    skipped: list[str] = []
    for entry in entries:
        if entry["name"] in manual_names:
            skipped.append(str(entry["name"]))
            continue
        db.add(_entry_model(entry, SOURCE_SYNC))
        synced += 1
    db.commit()
    return {"synced": synced, "skipped": skipped}


def model_names(db: Session) -> Sequence[str]:
    """Имена всех моделей справочника: ими ограничен `model` ступени процесса."""
    return [name for name in db.scalars(select(Model.name).order_by(Model.name)) if name]
