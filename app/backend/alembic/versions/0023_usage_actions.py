"""Разбивка действий OpenCode: таблица `usage_actions` и два индекса.

Ревизия аддитивная и обратимая: существующие таблицы не меняются. Строка — одна пара
«агент × категория» за сутки (`spent_on`, `agent`, `category`) с числом шагов и четырьмя
счётчиками токенов (`BIGINT`). Уникальный индекс `uq_usage_actions_day_agent_category`
держит одну строку на пару в сутки, индекс `ix_usage_actions_project_ref` обслуживает
выборку отчёта по проекту. Внешнего ключа на `projects` нет — как у `usage_shifts`:
строка приходит из реестра отдела и переживает удаление проекта в вебе; проект ищет
свои строки по ключам `project_ref_keys`.

`downgrade` снимает оба индекса и таблицу **с содержимым**: разбивка, накопленная с
момента установки сборщика, после отката теряется и заново не приходит.

Revision ID: 0023_usage_actions
Revises: 0022_models
Create Date: 2026-12-28

"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0023_usage_actions"
down_revision: str | None = "0022_models"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Создать `usage_actions` с индексом проекта и уникальным ключом суток пары."""
    op.create_table(
        "usage_actions",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("project_ref", sa.String(length=64), nullable=False),
        sa.Column("spent_on", sa.Date(), nullable=False),
        sa.Column("agent", sa.String(length=50), nullable=False),
        sa.Column("category", sa.String(length=20), nullable=False),
        sa.Column("steps", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("tokens_input", sa.BigInteger(), nullable=False, server_default=sa.text("0")),
        sa.Column("tokens_output", sa.BigInteger(), nullable=False, server_default=sa.text("0")),
        sa.Column(
            "tokens_cache_read", sa.BigInteger(), nullable=False, server_default=sa.text("0")
        ),
        sa.Column(
            "tokens_cache_write", sa.BigInteger(), nullable=False, server_default=sa.text("0")
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_usage_actions_project_ref", "usage_actions", ["project_ref"])
    op.create_index(
        "uq_usage_actions_day_agent_category",
        "usage_actions",
        ["project_ref", "spent_on", "agent", "category"],
        unique=True,
    )


def downgrade() -> None:
    """Откат: оба индекса и таблица с накопленной разбивкой."""
    op.drop_index("uq_usage_actions_day_agent_category", table_name="usage_actions")
    op.drop_index("ix_usage_actions_project_ref", table_name="usage_actions")
    op.drop_table("usage_actions")
