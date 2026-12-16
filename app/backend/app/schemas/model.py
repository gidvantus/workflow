"""Схемы ответов ручек `/api/models`: запись справочника и ответ синка.

Тела `POST /api/models` и `PUT /api/models/sync` принимаются свободным `Body()`, а
проверки полей и порядок текстов отказов живут в ручке (`app/api/models.py`): тексты —
часть контракта и показываются на экране дословно. Здесь только формы ответов.
"""

from pydantic import BaseModel


class ModelItem(BaseModel):
    """Строка `GET /api/models`: запись справочника, её среда и источник."""

    id: int
    name: str
    runtime: str
    provider: str
    model: str
    variant: str | None
    title: str
    source: str


class ModelSyncResponse(BaseModel):
    """Ответ синка: рантайм, сколько записей легло и какие имена заняты чужими."""

    runtime: str
    synced: int
    skipped: list[str]
