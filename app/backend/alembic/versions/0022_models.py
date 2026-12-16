"""Справочник моделей: таблица `models` с уникальным именем и средой запуска.

Ревизия аддитивная: существующие таблицы и процессы не меняются. Запись хранит
имя для ступени процесса (`name`, уникально), среду запуска (`runtime`: `opencode`
или `dsh`), провайдера и идентификатор (`provider`, `model` — `Text` без
произвольного предела длины), необязательный вариант (`variant`), подпись (`title`)
и источник (`source`: `sync` — пришла синхронизация рантайма, `manual` — заведена
человеком). `downgrade` снимает таблицу **с содержимым**: ручные модели придётся
завести снова, а сохранённые процессы с `steps[].model` после отката не пройдут
проверку ссылки на справочник — это названная потеря, а не тихая.

Revision ID: 0022_models
Revises: 0021_role_agent_config
Create Date: 2026-12-16

"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0022_models"
down_revision: str | None = "0021_role_agent_config"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Создать `models` и уникальный индекс имени."""
    op.create_table(
        "models",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("runtime", sa.String(20), nullable=False, server_default="opencode"),
        sa.Column("provider", sa.Text(), nullable=False),
        sa.Column("model", sa.Text(), nullable=False),
        sa.Column("variant", sa.String(80), nullable=True),
        sa.Column("title", sa.String(120), nullable=False),
        sa.Column("source", sa.String(20), nullable=False, server_default="manual"),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
    )
    op.create_index("uq_models_name", "models", ["name"], unique=True)


def downgrade() -> None:
    """Откат: таблица снимается вместе с записями справочника."""
    op.drop_index("uq_models_name", table_name="models")
    op.drop_table("models")
