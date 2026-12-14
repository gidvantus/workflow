"""Схемы объединённого журнала расходов: тело записи, строка журнала и список с итогом.

Журнал один на два источника факта. Ручную запись человек вводит формой, смену пишет
отдел сам (`POST /api/usage/shifts`).

Суммы в теле нет ни у одной половины: её считает сервер по ценам проекта. Ручная запись
приходит теми же четырьмя количествами, что и смена, — `{"spent_on": …, "tokens": {…}}`,
и отличается от смены только тем, что у неё нет интервала и числа сессий.

Ограничения и форматы проверяются **не** здесь, а валидаторами из `app.api.expenses`:
так текст отказа ровно тот, что записан в контракте, и одинаков для всех случаев.
Поэтому значения полей описаны свободными типами, а не `int`/`str`: `422` схемы
отдаётся до ручки, и с жёстким типом нечисловое количество получило бы массив pydantic
вместо текста контракта, а мягко удалённый проект — `422` вместо `404`. Ручка разбирает
значение сама и отвечает по контракту.

Деньги в ответе — строки ровно с шестью знаками: формат и формулу держит `app.money`,
и своей копии у журнала нет. Клиент не считает сам и не округляет.
"""

from datetime import date, datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.money import format_cost
from app.schemas.usage import UsageTokens

# Ключ источника строки журнала: его читает фронт, чтобы отличить половину.
MANUAL_KIND: Literal["manual"] = "manual"
SHIFT_KIND: Literal["shift"] = "shift"


class JournalEntry(BaseModel):
    """Строка объединённого журнала проекта.

    Поля интервала, причины и числа сессий есть только у смены: у ручной записи их нет
    вовсе, а не `null` в ответе (`response_model_exclude_none` в ручках). Так фронту не
    нужно угадывать, чем половины различаются: он смотрит на `kind` и на наличие
    `started_at`.
    """

    kind: Literal["manual", "shift"]
    id: int
    # День расхода: у ручной записи его назвал человек, у смены это дата `ended_at` в UTC.
    spent_on: date
    tokens: UsageTokens
    # Сумма строки — снимок на момент записи, строка ровно с шестью знаками.
    amount: str
    # Исполнитель: у ручной записи — один код агента, у смены — все коды, какие
    # прислал harness по её сессиям. `None` — исполнитель не указан (старые строки).
    agent: str | None = None
    agents: list[str] | None = None
    # Код агента, записавшего строку автоматикой (#111); у смены его нет,
    # и `response_model_exclude_none` не присылает `null`.
    agent_code: str | None = None
    # У смены: интервал, причина закрытия и число сессий, вошедших в её сумму.
    started_at: datetime | None = None
    ended_at: datetime | None = None
    reason: str | None = None
    sessions_count: int | None = None

    @field_validator("amount", mode="before")
    @classmethod
    def _format_amount(cls, value: object) -> str:
        """`Decimal("0.4")` из базы → `"0.400000"`; сумма у строки есть всегда."""
        return format_cost(value)


class JournalTokensInput(BaseModel):
    """Четыре количества в теле ручной записи: все обязательны по контракту.

    Типы свободные (`bool | int | float | str | None`), а не `int`: проверку и текст
    отказа даёт ручка. `bool` стоит в объединении **первым**: без него pydantic
    приводит `true` к `1`, запись создаётся с ненулевым количеством, и отказ контракта
    («целое неотрицательное число») не срабатывает.
    """

    model_config = ConfigDict(populate_by_name=True)

    in_: bool | int | float | str | None = Field(default=None, alias="in")
    out: bool | int | float | str | None = None
    cacheRead: bool | int | float | str | None = None
    cacheWrite: bool | int | float | str | None = None

    def as_mapping(self) -> dict[str, Any]:
        """Поля по именам контракта: `{"in": …, "out": …, "cacheRead": …, "cacheWrite": …}`.

        Ключ `in` — слово из Python, и обращаться к нему атрибутом нельзя; ответ и
        проверка идут по словарю, а не через `getattr`.
        """
        return {
            "in": self.in_,
            "out": self.out,
            "cacheRead": self.cacheRead,
            "cacheWrite": self.cacheWrite,
        }


class ExpenseCreate(BaseModel):
    """Тело `POST /api/projects/{project_id}/expenses`: день и четыре количества.

    Суммы в теле нет: её считает сервер по ценам проекта. `spent_on` приходит строкой
    `ГГГГ-ММ-ДД` (поле `<input type="date">` на фронте), количества — целыми числами
    внутри `tokens`.

    Поля необязательны в pydantic и обязательны по контракту (`json_schema_extra`):
    пропущенное поле должно получить текст ручки, а не массив ошибок валидации, и
    мягко удалённый проект — `404`, а не `422`.
    """

    model_config = ConfigDict(
        json_schema_extra={"required": ["spent_on", "tokens"]},
    )

    spent_on: str | int | float | None = None
    tokens: JournalTokensInput | None = None
    # Код агента, внёсшего запись. Необязателен: без него строка остаётся нейтральной.
    agent: Any = None
    # Код агента-автоматики (#111): необязателен, проверяется ручкой тем же текстом, что у
    # `/api/agents`. Пустое или отсутствующее значение — ручная запись (`NULL`).
    agent_code: Any = None


class _ExpenseTotal(BaseModel):
    """Итог проекта строкой ровно с шестью знаками — общий для всех ответов журнала.

    Валидатор один на все ответы (`format_cost` из `app.money`): второй копии формата
    денег быть не должно, иначе чтение журнала, пересчёт строки и удаление печатали бы
    одно и то же число по-разному.
    """

    total: str

    @field_validator("total", mode="before")
    @classmethod
    def _format_total(cls, value: object) -> str:
        return format_cost(value)


class ExpenseListResponse(_ExpenseTotal):
    """Ответ `GET .../expenses`: итог проекта, итог периода и обе половины журнала.

    `total` — хранимая стоимость проекта (`projects.total_cost`), а не сумма прочитанных
    строк: смену прибавляет ручка приёма смены, ручную запись — ручка записи, и обе
    прибавляют уже округлённые суммы; пересчёт и удаление пересобирают его суммой строк.

    `period_total` — сумма `amount` только показанных строк (#111), через `Decimal`. Без
    фильтра он равен сумме всего журнала и на согласованных данных сходится с `total`;
    паспорт проекта берёт `total` и фильтром не меняется.

    Пустой журнал — `{"total": "0.000000", "period_total": "0.000000", "items": []}`.

    Порядок строк задаёт сервер (`spent_on DESC, sort_at DESC, id DESC`): фронт его не
    пересортировывает.
    """

    period_total: str
    items: list[JournalEntry]

    @field_validator("period_total", mode="before")
    @classmethod
    def _format_period_total(cls, value: object) -> str:
        """Та же форма денег, что у `total`: сумма отфильтрованных строк."""
        return format_cost(value)


class DailyTotal(BaseModel):
    """Сумма дня в графике обзора: календарный день и его сумма.

    День — `spent_on` строк журнала (у смены это дата `ended_at` в UTC, как и в строке).
    Сумма форматируется `format_cost`, второй копии формата денег здесь нет.
    """

    date: date
    amount: str

    @field_validator("amount", mode="before")
    @classmethod
    def _format_amount(cls, value: object) -> str:
        return format_cost(value)


class OverviewJournalEntry(JournalEntry):
    """Строка обзора всех проектов: та же строка журнала плюс её проект.

    Проект нужен потому, что строки разных проектов стоят в одном списке, и по одной
    строке не видно, чей это расход. `project_name` — имя живого проекта на момент
    чтения: у смены снимок названия (`project_title`) остаётся её собственным полем.
    """

    project_id: int
    project_name: str


class OverviewJournalResponse(_ExpenseTotal):
    """Ответ `GET /api/expenses`: итоги, журнал всех живых проектов и суммы по дням.

    `total` — сумма `projects.total_cost` по текущему фильтру проекта и **без учёта
    дат**: это стоимость всех живых проектов или одного выбранного. `period_total` —
    сумма только показанных строк. `daily` — суммы по дням `spent_on` по возрастанию,
    только дни, где есть строки.

    Пустой ответ — `{"total": "0.000000", "period_total": "0.000000", "items": [],
    "daily": []}`.
    """

    period_total: str
    items: list[OverviewJournalEntry]
    daily: list[DailyTotal]

    @field_validator("period_total", mode="before")
    @classmethod
    def _format_period_total(cls, value: object) -> str:
        return format_cost(value)


class ExpenseRecalculated(_ExpenseTotal):
    """Ответ `POST .../recalculate`: пересчитанная строка журнала и новый итог проекта.

    `item` — та же строка, что отдаёт `GET`: ручная запись или смена, с новым `amount`.
    `total` — итог проекта после пересчёта, пересобранный суммой строк.
    """

    item: JournalEntry


class ExpenseDeleted(_ExpenseTotal):
    """Ответ `DELETE` строки журнала: новый итог проекта.

    Строки в ответе нет: её уже нет в журнале, и показывать нечего.
    """
