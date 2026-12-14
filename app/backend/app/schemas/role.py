"""Схемы раздела «Роли»: тело ответа и тела запросов ролей.

Роли правятся из веба, поэтому у схемы два тела запроса. Ограничения и тексты отказов
живут **не** здесь, а в валидаторах `app.api.roles`: схема описывает только состав
полей, а отказ `422` одинаков для любой ручки и звучит ровно как в контракте.

`code` неизменяем: он задаётся при создании и попадает в путь каталога пресета DSH.
Если клиент прислал `code` в `PATCH`, ручка отвечает отказом, а не молча его выбрасывает.
"""

from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict


class RoleItem(BaseModel):
    """Роль в `GET /api/roles` и в ответах `POST`/`PATCH`.

    `skill_count` считается на чтении, а не хранится: колонка-счётчик разошлась бы с
    таблицей `role_skills` при первой же мягко удалённой строке.

    `prompt`, `permissions`, `steps` и `mode` — всё, из чего `opencode/skills.mjs`
    собирает `<config>/agents/<code>.md`; в ответе они нужны форме правки.
    """

    model_config = ConfigDict(from_attributes=True)

    id: int
    code: str
    title: str
    description: str
    prompt: str
    permissions: list[dict[str, str]]
    steps: int
    mode: str
    skill_count: int
    updated_at: datetime


class RoleCreate(BaseModel):
    """Тело `POST /api/roles`: `code` обязателен, остальное — по умолчанию.

    `prompt`/`permissions`/`steps`/`mode` необязательны: роль можно завести только
    названием, а настройки агента дозаполнить в форме правки.
    """

    code: str | None = None
    title: str | None = None
    description: str | None = None
    # `prompt` и `mode` принимаются как `Any`, как и `permissions`/`steps`: тип-проверку
    # делает валидатор `app.api.roles`, и его же текст отказа видит фронт. Иначе нестроковое
    # значение отклонял бы Pydantic, и клиент получал бы «Сервер не отвечает» вместо контракта.
    prompt: Any = None
    permissions: Any = None
    steps: Any = None
    mode: Any = None


class RoleCopy(BaseModel):
    """Тело `POST /api/roles/{id}/copy`: новые код, название и описание копии.

    Настройки агента (`prompt`, `permissions`, `steps`, `mode`) и живые скиллы исходной
    роли копируются сервером, а не приходят в теле: человек задаёт только «шапку» копии.
    Код обязателен и проверяется валидатором `app.api.roles` — тем же, что у `POST`.
    """

    code: str | None = None
    title: str | None = None
    description: str | None = None


class RoleUpdate(BaseModel):
    """Тело `PATCH /api/roles/{id}`: любое непустое подмножество полей.

    `code` в схеме есть ровно для того, чтобы присланное значение получало понятный
    отказ «Код роли не меняется», а не тихо терялось.
    """

    code: str | None = None
    title: str | None = None
    description: str | None = None
    # Те же `Any`, что и в `RoleCreate`: отказ по типу — текст валидатора, а не Pydantic.
    prompt: Any = None
    permissions: Any = None
    steps: Any = None
    mode: Any = None
