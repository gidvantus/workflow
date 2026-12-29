"""Детализация shell-действий: таблица `usage_shell_actions` и два индекса.

Ревизия аддитивная и обратимая: существующие таблицы и данные не меняются. Строка —
одна пара «агент × вид shell-действия» за сутки (`spent_on`, `agent`, `action`) с числом
шагов и четырьмя счётчиками токенов (`BIGINT`). Полные строки команд не хранятся:
`action` — один из четырёх классов `read`, `write`, `utility`, `other`. Уникальный
индекс `uq_usage_shell_actions_day_agent_action` держит одну строку на пару в сутки,
индекс `ix_usage_shell_actions_project_ref` обслуживает выборку отчёта по проекту.
Внешнего ключа на `projects` нет — как у `usage_actions`: строка переживает удаление
проекта в вебе, проект ищет свои строки по ключам `project_ref_keys`.

Выборка отчёта фильтрует `project_ref` через `lower(project_ref)`, поэтому индекс по
`project_ref` используется только как вспомогательный: он повторяет состав индекса
`usage_actions` и держит уникальность вместе с ключом суток.

`downgrade` снимает оба индекса и таблицу **с содержимым**: детализация shell, накопленная
с момента установки сборщика, после отката теряется и сама заново не приходит.

Revision ID: 0024_usage_shell_actions
Revises: 0023_usage_actions
Create Date: 2026-12-29

"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0024_usage_shell_actions"
down_revision: str | None = "0023_usage_actions"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Создать `usage_shell_actions` с индексом проекта и уникальным ключом суток пары."""
    op.create_table(
        "usage_shell_actions",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("project_ref", sa.String(length=64), nullable=False),
        sa.Column("spent_on", sa.Date(), nullable=False),
        sa.Column("agent", sa.String(length=50), nullable=False),
        sa.Column("action", sa.String(length=20), nullable=False),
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
    op.create_index("ix_usage_shell_actions_project_ref", "usage_shell_actions", ["project_ref"])
    op.create_index(
        "uq_usage_shell_actions_day_agent_action",
        "usage_shell_actions",
        ["project_ref", "spent_on", "agent", "action"],
        unique=True,
    )


def downgrade() -> None:
    """Откат: оба индекса и таблица с накопленной детализацией shell."""
    op.drop_index("uq_usage_shell_actions_day_agent_action", table_name="usage_shell_actions")
    op.drop_index("ix_usage_shell_actions_project_ref", table_name="usage_shell_actions")
    op.drop_table("usage_shell_actions")
