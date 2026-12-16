"""Справочник моделей: строка таблицы `models`.

Модель — запись общего справочника, одна на всё приложение. Ступень процесса
выбирает её по имени (`steps[].model`), а поллер OpenCode превращает запись в
`{providerID, id: modelID, variant?}` для `POST /api/session`. Привязки модели к
роли, агенту или проекту нет.

`source` — происхождение записи: `sync` меняет только машинная синхронизация
(`PUT /api/models/sync`), `manual` заводит и удаляет человек. Имя уникально для
всего справочника: ручная запись с тем же именем не даёт синхронизации завести
свою (такое имя приходит в `skipped`).

`title` — подпись для экрана; пустое название при вводе заменяется именем.
`variant` — необязательный вариант модели (`high`, `fast`); отсутствие — `NULL`.
"""

from datetime import datetime

from sqlalchemy import DateTime, Index, Integer, String, func, select
from sqlalchemy.orm import Mapped, Session, mapped_column

from app.db import Base

# Источники записи: `sync` — пришла из OpenCode, `manual` — заведена человеком.
SOURCE_SYNC = "sync"
SOURCE_MANUAL = "manual"
MODEL_SOURCES: tuple[str, ...] = (SOURCE_SYNC, SOURCE_MANUAL)

# Пределы полей: тексты отказов `422` привязаны к этим числам.
NAME_MAX_LENGTH = 120
VARIANT_MAX_LENGTH = 80
TITLE_MAX_LENGTH = 120


class Model(Base):
    """Модель справочника: имя для ступени, провайдер и идентификатор для OpenCode."""

    __tablename__ = "models"
    __table_args__ = (Index("uq_models_name", "name", unique=True),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(NAME_MAX_LENGTH), nullable=False)
    provider_id: Mapped[str] = mapped_column(String(200), nullable=False)
    model_id: Mapped[str] = mapped_column(String(200), nullable=False)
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
    """Запись справочника без `id`: форма ключа `models` документа реестра и ответа синка."""
    return {
        "name": row.name,
        "providerID": row.provider_id,
        "modelID": row.model_id,
        "variant": row.variant,
        "title": row.title,
        "source": row.source,
    }


def model_item(row: Model) -> dict[str, object]:
    """Строка ответа `GET /api/models`: запись справочника плюс `id`."""
    return {"id": row.id, **model_entry(row)}
