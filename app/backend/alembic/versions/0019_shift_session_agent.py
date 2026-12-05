"""Код агента в исторических сессиях смен: до появления поля смену вёл только dsh.

Столбец `usage_sessions.agent` добавлен в `0018_agent_colors`; записи, созданные до
этого, получили `NULL` и остались без цвета в журнале. В этом проекте смены закрывал
диспетчер `dsh` (внешний агент пишет расход отдельной ручной записью), поэтому
исторический `NULL` — это именно он, а не «неизвестно».

Заполняются только `NULL`: новые сессии уже приносят свой код, и перезаписывать их
нельзя. Откат ничего не делает: отличить восстановленный `dsh` от настоящего нечем,
а стереть его значило бы потерять реальную подпись.

Revision ID: 0019_shift_session_agent
Revises: 0018_agent_colors
Create Date: 2026-12-05

"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0019_shift_session_agent"
down_revision: str | None = "0018_agent_colors"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Проставить `dsh` историческим сессиям, у которых код агента не записан."""
    op.execute(sa.text("UPDATE usage_sessions SET agent = 'dsh' WHERE agent IS NULL"))


def downgrade() -> None:
    """Откат не стирает данные: настоящий `dsh` не отличить от восстановленного."""
