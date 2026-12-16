"""Схемы ручек `/api/models`: запись справочника, тело создания и тело синка.

Проверки полей живут в ручке (`app/api/models.py`): тексты отказов — часть контракта
и показываются на экране дословно, поэтому порядок проверок фиксирован там, а здесь
только форма данных.
"""

from typing import Any

from pydantic import BaseModel


class ModelItem(BaseModel):
    """Строка `GET /api/models`: запись справочника и её источник."""

    id: int
    name: str
    providerID: str
    modelID: str
    variant: str | None
    title: str
    source: str


class ModelCreate(BaseModel):
    """Тело `POST /api/models`: все поля необязательны для собственных текстов отказа."""

    name: Any = None
    providerID: Any = None
    modelID: Any = None
    variant: Any = None
    title: Any = None


class ModelSync(BaseModel):
    """Тело `PUT /api/models/sync`: массив моделей от машинного синка OpenCode."""

    models: Any = None


class ModelSyncResponse(BaseModel):
    """Ответ синка: сколько записей легло в справочник и какие имена заняты ручными."""

    synced: int
    skipped: list[str]
