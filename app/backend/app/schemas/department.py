"""Схемы отдела, вида отдела и роли: тело ответа и тела запросов.

Ограничения длины и формата полей заданы **не** здесь, а валидаторами из
`app.api.departments`: так текст отказа ровно тот, что записан в контракте, и одинаков
для правки любой строки.

Время в ответе — строка `"ЧЧ:ММ"` (`"13:00"`), а не `"13:00:00"`: `<input type="time">`
на фронте получает значение из этого поля без собственного форматирования, и секунды
сделали бы его невалидным. Время работы — список окон `windows`; пустой список —
«расписания нет»: так отдел приходит сразу после создания и так выглядит «Маркетинг».
Порядок окон — по возрастанию начала, его задаёт сервер; фронт массив не сортирует.

`fields` — набор и порядок блоков страницы правки, и он теперь читается **из строки
вида**, а не из каталога по коду: у встроенного вида колонка `fields` заполнена сидом,
у custom-вида — выбранным при создании набором. Поэтому `fields` у ответа отдела
совпадает с `fields` связанного вида, а не вычисляется по `FIELD_KEYS_BY_CODE`.
"""

from datetime import datetime, time

from pydantic import BaseModel, ConfigDict, Field, computed_field, field_serializer


class RoleResponse(BaseModel):
    """Роль справочника в `GET /api/roles` и внутри ответа отдела."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    code: str
    title: str


class DepartmentKindRef(BaseModel):
    """Вид отдела внутри ответа отдела: `id` для правки, `code` для `data-testid`.

    `fields` читается из строки вида для вычисления `DepartmentResponse.fields`, но
    наружу в объекте `kind` не отдаётся (`exclude=True`): контракт `kind` — ровно
    `{id, code, title}`.
    """

    model_config = ConfigDict(from_attributes=True)

    id: int
    code: str
    title: str
    fields: list[str] = Field(default_factory=list, exclude=True)


class DepartmentKindResponse(BaseModel):
    """Вид справочника в `GET /api/department-kinds` вместе с набором полей страницы.

    `fields` берётся из колонки строки вида, а не из каталога по коду: у встроенных
    видов колонка заполнена миграцией `0020`, у custom — набором при создании.
    """

    model_config = ConfigDict(from_attributes=True)

    id: int
    code: str
    title: str
    fields: list[str]


class WindowInput(BaseModel):
    """Окно времени работы во входном теле: время приходит строкой и проверяется ручкой.

    `start_time: str`, а не `time`: отказ на `9:00`, `25:00` и `12:60` отдаёт валидатор
    `app.api.departments` одним и тем же текстом контракта, а не `422` схемы списком
    ошибок pydantic.
    """

    start_time: str
    end_time: str


class WindowValue(BaseModel):
    """Окно времени работы в ответе: время как `"ЧЧ:ММ"` без секунд.

    Полей ровно два: элемент колонки `windows` — это `{"start_time", "end_time"}`, и
    другие ключи в ответ отдела не попадают.
    """

    start_time: time
    end_time: time

    @field_serializer("start_time", "end_time")
    def serialize_clock(self, value: time) -> str:
        """В JSON — только часы и минуты: `"13:00"`, без секунд."""
        return value.strftime("%H:%M")


class DepartmentResponse(BaseModel):
    """Живой отдел в ответах `GET`, `POST` и `PATCH`.

    `deleted_at` наружу не отдаётся: клиент и так видит только живые строки.

    `project_id` типизирован `int | None`, а не `int`: отдел, заведённый до привязки к
    проекту, достаётся плоскими `PATCH`/`DELETE`, и жёсткий `int` уронил бы ответ на
    валидации `500` вместо честного `project_id: null` в списке живых отделов проекта.

    Строковые поля страницы правки отдаются как `null`, когда не заполнены: пустая
    строка в базе не появляется ни после одной правки.

    `enabled` — «работа отдела включена»; отдаётся всегда булевым, а не `null`: у флага
    нет значения «не заполнено», и выключенный отдел — это `false`, а не отсутствие поля.
    """

    model_config = ConfigDict(from_attributes=True)

    id: int
    project_id: int | None
    name: str
    kind: DepartmentKindRef
    windows: list[WindowValue]
    roles: list[RoleResponse]
    repo_path: str | None
    base_branch: str | None
    workspace: str | None
    human_workspace: str | None
    artifacts_dir: str | None
    compose_project: str | None
    telegram_token: str | None
    telegram_chat_id: str | None
    max_rework: int
    enabled: bool
    notifications_enabled: bool
    created_at: datetime
    updated_at: datetime

    @computed_field  # type: ignore[prop-decorator]
    @property
    def fields(self) -> list[str]:
        """Набор и порядок блоков страницы правки — из связанного вида отдела."""
        return list(self.kind.fields)


class DepartmentCreate(BaseModel):
    """Тело `POST /api/projects/{project_id}/departments`: встроенный вид или свой отдел.

    Ровно одно из двух: `kind_id` (встроенный вид справочника) **или** `title` + `fields`
    (свой отдел с названием и набором блоков страницы). Пустое тело, оба режима сразу,
    пустой или неизвестный набор блоков и слишком длинное название — отказ ручки, а не
    схемы: текст отказа — часть контракта (`app.api.departments`).

    `project_id` в теле нет: проект задаётся путём, а не полем формы. Имени, времени и
    ролей в теле тоже нет: при выборе вида имя — это `title` вида, а для своего отдела
    имя равно `title`; время и роли заполняются на странице правки.
    """

    kind_id: int | None = None
    title: str | None = None
    fields: list[str] | None = None


class DepartmentUpdate(BaseModel):
    """Тело `PATCH /api/departments/{id}`: любое непустое подмножество полей страницы.

    Поля, которого нет в теле, не меняется. Строковое поле со значением `null` или `""`
    означает «не заполнено» и стирает значение в базе. Булевы поля — `enabled` и
    `notifications_enabled`: `null` для них значит «не менять», потому что значения «пусто»
    у флажка нет. `role_ids` заменяет набор ролей целиком, пустой список роли стирает.
    `windows` заменяет набор окон целиком и проверяется ручкой: от одного до шести окон,
    без пересечений; `[]` и `null` — отказ «Укажите хотя бы одно окно времени работы».

    Пустое тело — отказ `422`, его проверяет ручка, а не схема.

    `name` в схеме нет: имя отдела равно названию вида и правкой не меняется.
    `project_id` присутствует ровно для того, чтобы присланное значение **не** роняло
    запрос: переноса отдела между проектами нет, поле игнорируется и строку не двигает.
    """

    repo_path: str | None = None
    base_branch: str | None = None
    workspace: str | None = None
    human_workspace: str | None = None
    artifacts_dir: str | None = None
    compose_project: str | None = None
    telegram_token: str | None = None
    telegram_chat_id: str | None = None
    max_rework: int | None = None
    enabled: bool | None = None
    notifications_enabled: bool | None = None
    role_ids: list[int] | None = None
    windows: list[WindowInput] | None = None
    project_id: int | None = None
