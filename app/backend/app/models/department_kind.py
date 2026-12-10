"""Справочник видов отделов: строка таблицы `department_kinds` и каталог полей страницы.

Вид отдела — зеркало справочника ролей: живёт в базе, наполняется сидом ревизии
`0006_department_kinds` из константы `DEFAULT_DEPARTMENT_KINDS`, читается read-only
ручкой `GET /api/department-kinds`. Встроенные виды (`development`, `marketing`)
глобальны и read-only: у них `project_id IS NULL`, и управляющих ручек у справочника
нет — новый встроенный вид это новая ревизия, а не правка существующей строки.

Свой отдел проекта задаётся названием и набором блоков страницы: сервер создаёт вид
вместе с отделом (`app.api.departments.create_department`), и этот вид принадлежит
проекту (`project_id` — число). Код custom-вида генерирует сервер с префиксом
`CUSTOM_KIND_CODE_PREFIX`; клиент его не присылает, поэтому глобальный уникальный
индекс `uq_department_kinds_code` не конфликтует на кириллических названиях. Один
custom-вид — ровно один отдел, набор блоков фиксируется при создании и `PATCH`-ем не
меняется.

`fields` — набор и порядок блоков страницы правки **строки** вида. Это источник
ответов `GET /api/department-kinds` и `fields` отдела: страница рисует ровно то, что
лежит в колонке. `FIELD_KEYS_BY_CODE` остаётся каталогом **известных** ключей и их
порядка — по нему сидятся встроенные виды, канонизируется набор custom-вида и
проверяется допустимость ключа. Каталог не источник `fields` в ответах.

`KNOWN_FIELD_KEYS` — объединение полей всех встроенных видов в порядке `development` →
`marketing` без повторов. Это единственный список, по которому канонизируется и
проверяется набор блоков custom-отдела.

Для кода, которого в каталоге нет, набор полей пуст: страница показывает только
заголовок и кнопки и не падает. Набор полей — правило отображения, а не авторизация:
`PATCH` отдела принимает любое известное поле, отказ «поле не того вида» не заводится.

Признак включённости отдела («Работа отдела включена») — обычный блок: у встроенной
«Разработки» он есть, у «Маркетинга» нет, у custom-отдела — только если его выбрали.
Диспетчер по-прежнему обслуживает ровно отдел разработки: custom-вид в реестре
появится, но диспетчер его не обслужит — это ограничение объёма задачи.
"""

from sqlalchemy import JSON, ForeignKey, Index, Integer, String
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base

# Порядок вставки = порядок выдачи: `GET /api/department-kinds` сортирует по `id`, а
# автоинкремент присваивает номера в порядке строк этой таблицы.
DEFAULT_DEPARTMENT_KINDS: tuple[tuple[str, str], ...] = (
    ("development", "Разработка"),
    ("marketing", "Маркетинг"),
)

# Порядок ключей — порядок полей на странице правки. У «Разработки» одиннадцать полей
# (флаг работы, расписание, роли, шесть строк, лимит возврата, уведомления), у
# «Маркетинга» — четыре строки: ни флага работы, ни времени работы, ни ролей, ни лимита,
# ни уведомлений у него нет.
FIELD_KEYS_BY_CODE: dict[str, tuple[str, ...]] = {
    "development": (
        "enabled",
        "schedule",
        "roles",
        "repo_path",
        "base_branch",
        "workspace",
        "human_workspace",
        "artifacts_dir",
        "compose_project",
        "max_rework",
        "notifications",
    ),
    "marketing": ("repo_path", "base_branch", "workspace", "human_workspace"),
}

# Префикс кода вида, заведённого в проекте: `custom-` + 12 hex uuid. Код генерирует
# сервер, а не клиент, поэтому глобальный уникальный индекс кода не даёт коллизий.
CUSTOM_KIND_CODE_PREFIX = "custom-"

# Объединение полей всех встроенных видов в порядке каталога, без повторов: им
# проверяется и канонизируется набор блоков custom-отдела (порядок — порядок списка).
KNOWN_FIELD_KEYS: tuple[str, ...] = tuple(
    dict.fromkeys(key for keys in FIELD_KEYS_BY_CODE.values() for key in keys)
)

# Набор блоков страницы вида: на стенде (PostgreSQL) — `JSONB`, в тестах (SQLite) —
# `JSON`. Тот же вариант, что у окон и процесса отдела; JSON-операторы не используются.
FIELDS_JSON = JSON().with_variant(JSONB(), "postgresql")


class DepartmentKind(Base):
    """Вид отдела справочника: код для тестов и `data-testid`, название — для человека.

    Название вида становится именем отдела при создании (`Department.name`), поэтому
    имя отдела правкой не меняется, а второй отдел того же вида в проекте — конфликт.
    Встроенный вид (`project_id IS NULL`) выбирается по `kind_id`; свой отдел задаётся
    `title` и `fields`, и вид создаётся вместе с отделом и принадлежит проекту.
    """

    __tablename__ = "department_kinds"
    __table_args__ = (Index("uq_department_kinds_code", "code", unique=True),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    # `NULL` — встроенный вид справочника (глобальный, read-only); число — вид,
    # заведённый в этом проекте вместе с отделом. Внешний ключ на `projects`.
    project_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("projects.id"),
        nullable=True,
        index=True,
    )
    code: Mapped[str] = mapped_column(String(50), nullable=False)
    title: Mapped[str] = mapped_column(String(100), nullable=False)
    # Набор и порядок блоков страницы правки. Для встроенных — из каталога по коду,
    # для custom — выбранный при создании набор в каноническом порядке `KNOWN_FIELD_KEYS`.
    fields: Mapped[list[str]] = mapped_column(FIELDS_JSON, nullable=False, default=list)
