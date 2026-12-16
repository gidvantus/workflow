"""Справочник моделей: строка таблицы `models`.

Модель — запись общего справочника, одна на всё приложение. Ступень процесса
выбирает её по имени (`steps[].model`), а исполнитель превращает запись в свои
параметры сессии: поллер OpenCode — в `{providerID, id: model, variant?}`, DSH-диспетчер —
в `agentOptions: {provider, model, reasoningEffort?}`. Привязки модели к роли, агенту
или проекту нет.

`runtime` — среда запуска записи: `opencode` (локальный OpenCode) или `dsh` (DSH).
Модель ступени обязана совпадать со средой её агента (`null`/`dsh` → `dsh`).
`source` — происхождение записи: `sync` меняет только машинная синхронизация своего
рантайма (`PUT /api/models/sync`), `manual` заводит и удаляет человек. Имя уникально
для всего справочника: запись другого рантайма или ручная запись с тем же именем не
затирается синком — имя возвращается в `skipped`.

`provider` и `model` — строки без произвольного предела длины (`Text`): контракт их
длину не ограничивает. `title` — подпись для экрана; пустое название при вводе
заменяется именем. `variant` — необязательный вариант модели (`high`, `fast`); он же
становится `reasoningEffort` у DSH; отсутствие — `NULL`.
"""

from datetime import datetime

from sqlalchemy import DateTime, Index, Integer, String, Text, func, select
from sqlalchemy.orm import Mapped, Session, mapped_column

from app.db import Base

# Источники записи: `sync` — пришла из синхронизации рантайма, `manual` — заведена человеком.
SOURCE_SYNC = "sync"
SOURCE_MANUAL = "manual"
MODEL_SOURCES: tuple[str, ...] = (SOURCE_SYNC, SOURCE_MANUAL)

# Среды запуска моделей: `opencode` и `dsh`. `http`-агенты сессии с моделью не запускают.
RUNTIME_OPENCODE = "opencode"
RUNTIME_DSH = "dsh"
MODEL_RUNTIMES: tuple[str, ...] = (RUNTIME_OPENCODE, RUNTIME_DSH)

# Пределы полей: тексты отказов `422` привязаны к этим числам.
NAME_MAX_LENGTH = 120
VARIANT_MAX_LENGTH = 80
TITLE_MAX_LENGTH = 120


class Model(Base):
    """Модель справочника: имя для ступени, среда запуска, провайдер и идентификатор."""

    __tablename__ = "models"
    __table_args__ = (Index("uq_models_name", "name", unique=True),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(NAME_MAX_LENGTH), nullable=False)
    runtime: Mapped[str] = mapped_column(
        String(20),
        nullable=False,
        default=RUNTIME_OPENCODE,
        server_default=RUNTIME_OPENCODE,
    )
    provider: Mapped[str] = mapped_column(Text, nullable=False)
    model: Mapped[str] = mapped_column(Text, nullable=False)
    variant: Mapped[str | None] = mapped_column(
        String(VARIANT_MAX_LENGTH), nullable=True, default=None
    )
    title: Mapped[str] = mapped_column(String(TITLE_MAX_LENGTH), nullable=False)
    source: Mapped[str] = mapped_column(
        String(20),
        nullable=False,
        default=SOURCE_MANUAL,
        server_default=SOURCE_MANUAL,
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
        onupdate=func.now(),
    )


def list_models(db: Session) -> list[Model]:
    """Все записи справочника в порядке `name` — он же порядок ответа `GET /api/models`."""
    return list(db.scalars(select(Model).order_by(Model.name)).all())


def model_entry(row: Model) -> dict[str, object]:
    """Запись справочника без `id`: форма элемента ключа `models` документа реестра."""
    return {
        "name": row.name,
        "runtime": row.runtime,
        "provider": row.provider,
        "model": row.model,
        "variant": row.variant,
        "title": row.title,
        "source": row.source,
    }


def model_item(row: Model) -> dict[str, object]:
    """Строка ответа `GET /api/models`: запись справочника плюс `id`."""
    return {"id": row.id, **model_entry(row)}
