"""Модель записи журнала расходов проекта: строка таблицы `project_expenses`.

Запись принадлежит проекту: у неё всегда есть `project_id`. Сумма `amount` — снимок,
посчитанный сервером в момент записи по ценам проекта. Смена цен уже записанные суммы не
пересчитывает, пока строку не пересчитают вручную: кнопка «Пересчитать» пересчитывает
`amount` по текущим ценам проекта той же формулой (`app.money.amount_for`).

Журнал не только дополняется (#88): строку можно пересчитать и удалить. Отдельного
`updated_at` у строки нет — пересчёт меняет только `amount`, а дата правки человеку не
нужна; `deleted_at` тоже нет — удаление физическое и необратимое, восстановления через
интерфейс нет. Строки переживают мягкое удаление проекта — ручки журнала по удалённому
проекту отвечают `404`, но сами записи остаются в таблице.
"""

from datetime import date, datetime
from decimal import Decimal

from sqlalchemy import BigInteger, Date, DateTime, ForeignKey, Integer, Numeric, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base


class ProjectExpense(Base):
    """Расход проекта за день: четыре количества токенов и посчитанная сумма.

    `spent_on` — календарный день без времени, `created_at` — момент записи. Порядок
    журнала — `spent_on DESC, id DESC`: свежий день сверху, внутри дня — последняя
    запись сверху.
    """

    __tablename__ = "project_expenses"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    project_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("projects.id"),
        nullable=False,
        index=True,
    )
    spent_on: Mapped[date] = mapped_column(Date, nullable=False)
    tokens_input: Mapped[int] = mapped_column(BigInteger, nullable=False)
    tokens_output: Mapped[int] = mapped_column(BigInteger, nullable=False)
    tokens_cache_read: Mapped[int] = mapped_column(BigInteger, nullable=False)
    tokens_cache_write: Mapped[int] = mapped_column(BigInteger, nullable=False)
    # Деньги: `Numeric(24, 6)` — доллары США с шестью знаками, как и у смены: сумма
    # ручной записи и сумма смены печатаются в одной ведомости одним форматом, и
    # округление до копейки потеряло бы расход мелкой записи. Знаков до точки
    # восемнадцать: разрешённые контрактом цена (10 знаков до разделителя) и количество
    # (10^12) дают сумму до 4·10^16, и колонка обязана её держать — иначе PostgreSQL
    # ответил бы `numeric field overflow` на валидном вводе.
    amount: Mapped[Decimal] = mapped_column(Numeric(24, 6), nullable=False)
    # Код агента, записавшего расход автоматикой (#111): снимок слага, без внешнего ключа.
    # `NULL` — ручная запись; живость кода не проверяется, название подставит справочник.
    agent_code: Mapped[str | None] = mapped_column(String(50), nullable=True)
    # Исполнитель ручной записи, выбранный человеком. `NULL` — не указан: старые строки
    # и записи без выбора остаются нейтральными. Код строкой, а не внешним ключом:
    # мягко удалённый агент исчезает из справочника, но подпись прошлой записи остаётся.
    agent: Mapped[str | None] = mapped_column(String(50), nullable=True, default=None)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
    )
