"""Код агента в записи журнала расходов: nullable-колонка `project_expenses.agent_code`.

Ревизия аддитивная: существующие строки получают `NULL`, а `NULL` — это ручная запись.
Внешнего ключа нет: код агента — снимок на момент автоматической записи (#111), как
`project_title` у смены, и живость кода проверяется справочником, а не базой. Старые
записи не бэкфиллятся: история не переписывается, а пустой код читается фронтом как
«ручная запись».

`downgrade` снимает колонку: код агента у всех записей теряется, сами записи остаются.

Revision ID: 0017_expense_agent
Revises: 0016_agents
Create Date: 2026-12-03

"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0017_expense_agent"
down_revision: str | None = "0016_agents"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Добавить колонку кода агента: `NULL` — ручная запись."""
    op.add_column(
        "project_expenses",
        sa.Column("agent_code", sa.String(length=50), nullable=True),
    )


def downgrade() -> None:
    """Откат: снять колонку вместе с кодами агентов."""
    op.drop_column("project_expenses", "agent_code")
