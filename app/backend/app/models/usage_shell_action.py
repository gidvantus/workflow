"""Модель детализации shell-действий: строка таблицы `usage_shell_actions`.

Отчёт «Куда идёт расход» (#143) показывает внутри агента, какие виды действий были у его
shell-шагов: `read` (чтение файлов и каталогов), `write` (запись, изменение, копирование
и удаление файлов), `utility` (вызов программы или утилиты) и `other` (всё остальное).
Полные строки команд не собираются и не хранятся: сборщик классифицирует команду по
первой содержательной команде и присылает только класс `action`.

Строка — одна пара «агент × вид действия» за сутки: `steps` — число шагов, четыре
колонки токенов — сумма по шагам этой пары. Уникальный индекс
`uq_usage_shell_actions_day_agent_action` держит одну строку на пару в сутки, а ручка
приёма заменяет сутки целиком в одной транзакции вместе с `usage_actions`, поэтому
повторный `POST` не задваивает.

`project_ref` — ключ проекта из реестра отдела **без внешнего ключа**, как у
`usage_actions`: проект ищет свои строки по всем ключам (`project_ref_keys`), потому что
часть строк могла лечь под прежним `str(id)` до присвоения кода.
"""

from datetime import date, datetime

from sqlalchemy import BigInteger, Date, DateTime, Index, Integer, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base

# Виды shell-действий — единственный список, от которого идут и приём, и отчёт.
# Порядок — порядок контракта сбора (от чтения к прочему).
SHELL_ACTIONS: tuple[str, ...] = (
    "read",
    "write",
    "utility",
    "other",
)


class UsageShellAction(Base):
    """Суточная детализация shell-шагов по агенту и виду действия.

    Строка ставится по ключу `(project_ref, spent_on, agent, action)`; токены считаются
    объёмом (`in + out + cacheRead + cacheWrite`), а не деньгами, — цены проекта и
    `total_cost` эта таблица не трогает. Это только детализация: в итоги, категории,
    доли агентов и дни её строки не подмешиваются.
    """

    __tablename__ = "usage_shell_actions"
    __table_args__ = (
        Index("ix_usage_shell_actions_project_ref", "project_ref"),
        Index(
            "uq_usage_shell_actions_day_agent_action",
            "project_ref",
            "spent_on",
            "agent",
            "action",
            unique=True,
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    project_ref: Mapped[str] = mapped_column(String(64), nullable=False)
    spent_on: Mapped[date] = mapped_column(Date, nullable=False)
    agent: Mapped[str] = mapped_column(String(50), nullable=False)
    action: Mapped[str] = mapped_column(String(20), nullable=False)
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
