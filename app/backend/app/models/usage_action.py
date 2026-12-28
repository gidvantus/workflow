"""Модель снимка действий OpenCode: строка таблицы `usage_actions`.

Отчёт «Куда идёт расход» (#141) — отдельный аналитический слой: сборщик
`opencode/usage-actions.mjs` присылает суточную разбивку шагов OpenCode по категориям
действий, а веб хранит её строками этой таблицы и отдаёт отчётом
`GET /api/projects/{id}/usage-report`. Это не замена и не дубль журнала расходов:
денег и `total_cost` здесь нет, а `created_at` — только момент записи строки.

Строка — одна пара «агент × категория» за сутки: `steps` — число шагов, четыре
колонки токенов — сумма по шагам этой пары. Уникальный индекс
`uq_usage_actions_day_agent_category` держит одну строку на пару в сутки, а ручка
приёма заменяет сутки целиком в одной транзакции (удалить снимок дня и вставить
новый), поэтому повторный `POST` не задваивает.

`project_ref` — ключ проекта из реестра отдела **без внешнего ключа**, как у смен:
проект мог прийти из реестра раньше строки в вебе, а удаление проекта не должно
уносить историю разбивки. Проект ищет свои строки по всем ключам
(`app.project_refs.project_ref_keys`), потому что часть строк могла лечь под прежним
`str(id)` до присвоения кода.
"""

from datetime import date, datetime

from sqlalchemy import BigInteger, Date, DateTime, Index, Integer, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base

# Категории действий шага — единственный список, от которого идут и приём, и отчёт.
# Порядок — порядок контракта сбора (от самого ответа к уточнениям).
ACTION_CATEGORIES: tuple[str, ...] = (
    "research",
    "edit",
    "shell",
    "github",
    "skill",
    "web",
    "subagent",
    "answer",
    "other",
)


class UsageAction(Base):
    """Суточная разбивка шагов OpenCode по агенту и категории действия.

    Строка ставится по ключу `(project_ref, spent_on, agent, category)`; токены
    считаются объёмом (`in + out + cacheRead + cacheWrite`), а не деньгами, — цены
    проекта и `total_cost` эта таблица не трогает.
    """

    __tablename__ = "usage_actions"
    __table_args__ = (
        Index("ix_usage_actions_project_ref", "project_ref"),
        Index(
            "uq_usage_actions_day_agent_category",
            "project_ref",
            "spent_on",
            "agent",
            "category",
            unique=True,
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    project_ref: Mapped[str] = mapped_column(String(64), nullable=False)
    spent_on: Mapped[date] = mapped_column(Date, nullable=False)
    agent: Mapped[str] = mapped_column(String(50), nullable=False)
    category: Mapped[str] = mapped_column(String(20), nullable=False)
    steps: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    tokens_input: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default="0"
    )
    tokens_output: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default="0"
    )
    tokens_cache_read: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default="0"
    )
    tokens_cache_write: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default="0"
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
    )
