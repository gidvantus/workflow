"""Цвет агента и исполнитель в записях расхода.

Ревизия аддитивная: существующие столбцы не меняются, поэтому данные отделов и процессов
не переписываются. Она добавляет три необязательные связи с агентом:

1. `agents.color` — ключ палитры интерфейса (`blue`, `green`, …), а не произвольный цвет.
   Колонка `NOT NULL` с умолчанием `blue`: старые агенты получают цвет без `UPDATE`.
   Живому `dsh` назначается `slate` — диспетчер не должен сливаться с гостями.
2. `project_expenses.agent` — код агента, внёсшего ручную запись. `NULL` — исполнитель не
   указан, поэтому старые строки остаются нейтральными.
3. `usage_sessions.agent` — код агента, вёдшего сессию смены. `NULL` — harness его не
   прислал; роль сессии при этом сохраняется.

Коды хранятся строками, а не внешними ключами: мягко удалённый агент пропадает из
справочника, но прошлая запись расхода обязана сохранить свою подпись.

Revision ID: 0018_agent_colors
Revises: 0017_expense_agent
Create Date: 2026-12-04

"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0018_agent_colors"
down_revision: str | None = "0017_expense_agent"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# Порядок палитры — тот же, что в `app.models.agent.AGENT_COLORS`.
PALETTE = ("blue", "green", "amber", "red", "violet", "teal", "pink", "slate")


def upgrade() -> None:
    """Добавить цвет агента и коды исполнителей в обе половины журнала."""
    op.add_column(
        "agents",
        sa.Column("color", sa.String(20), nullable=False, server_default="blue"),
    )
    # Существующие агенты получают разные цвета по порядку id: иначе весь справочник
    # был бы одного цвета, и различить двух заведённых ранее агентов было бы нельзя.
    whens = " ".join(
        f"WHEN {index} THEN '{color}'" for index, color in enumerate(PALETTE)
    )
    op.execute(
        sa.text(
            f"UPDATE agents SET color = CASE ((id - 1) % {len(PALETTE)}) {whens} "
            f"ELSE 'blue' END"
        )
    )
    op.execute(sa.text("UPDATE agents SET color = 'slate' WHERE code = 'dsh'"))

    op.add_column(
        "project_expenses",
        sa.Column("agent", sa.String(50), nullable=True),
    )
    op.add_column(
        "usage_sessions",
        sa.Column("agent", sa.String(50), nullable=True),
    )


def downgrade() -> None:
    """Откат: коды исполнителей и цвет агента снимаются вместе с колонками."""
    op.drop_column("usage_sessions", "agent")
    op.drop_column("project_expenses", "agent")
    op.drop_column("agents", "color")
