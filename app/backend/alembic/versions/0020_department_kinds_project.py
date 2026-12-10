"""Свой отдел проекта: `department_kinds.project_id` и набор блоков `fields`.

Встроенные виды (`development`, `marketing`) остаются глобальными: у них
`project_id IS NULL`, а набор блоков страницы переезжает из каталога `FIELD_KEYS_BY_CODE`
в колонку `fields` строки. Бэкфилл идёт **по каталогу**, а не по двум захардкоженным
именам: если каталог и миграция разойдутся, `NOT NULL` упадёт на пустой строке — это
заметно сразу, а не в ответе ручки.

Порядок `upgrade` важен и не переставляется:

1. `project_id` **допускает `NULL`** и получает индекс и внешний ключ на `projects`: `NULL`
   — встроенный вид, число — вид, заведённый в проекте вместе с отделом;
2. `fields` добавляется **допускающей `NULL`**, потому что бэкфилл идёт следом;
3. `UPDATE department_kinds SET fields = ... WHERE code = ...` для каждой встроенной
   строки из `FIELD_KEYS_BY_CODE` (`json.dumps`, канонический порядок);
4. строки вне каталога (custom-виды, пережившие `downgrade`) получают пустой набор `[]`:
   иначе `NOT NULL` упадёт на них при повторном накате;
5. `fields` становится `NOT NULL`.

Ни одна строка `departments` не меняется, сироты не бэкфиллятся: миграция касается только
справочника видов.

`downgrade` снимает внешний ключ, индекс и обе колонки. Откат **теряет** привязку
custom-видов к проекту и их наборы блоков: вид без `project_id` стал бы глобальным, а
набора блоков у него не осталось бы. Встроенные виды остаются: их `code` и `title`
не трогаются, а набор восстанавливается из каталога при повторном `upgrade`. Строки
custom-видов после цикла «откат → накат» становятся глобальными видами с пустым набором
блоков (`fields = []`): их надо убрать руками или принять как известную потерю.

Revision ID: 0020_department_kinds_project
Revises: 0019_shift_session_agent
Create Date: 2026-12-10

"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

from alembic import op
from app.models.department_kind import FIELD_KEYS_BY_CODE

revision: str = "0020_department_kinds_project"
down_revision: str | None = "0019_shift_session_agent"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# На стенде (PostgreSQL) — `JSONB`, на прочих диалектах — `JSON`: тот же вариант, что у
# окон и процесса отдела.
FIELDS_TYPE = sa.JSON().with_variant(JSONB(), "postgresql")


def upgrade() -> None:
    """Привязка вида к проекту и набор блоков `fields` с бэкфиллом встроенных из каталога."""
    op.add_column(
        "department_kinds",
        sa.Column("project_id", sa.Integer(), nullable=True),
    )
    op.create_index("ix_department_kinds_project_id", "department_kinds", ["project_id"])
    op.create_foreign_key(
        "fk_department_kinds_project_id",
        "department_kinds",
        "projects",
        ["project_id"],
        ["id"],
    )

    # Сначала колонка допускает `NULL`: строки уже есть, и им нужен бэкфилл.
    op.add_column("department_kinds", sa.Column("fields", FIELDS_TYPE, nullable=True))
    for code, keys in FIELD_KEYS_BY_CODE.items():
        # Значение биндится типом колонки (`JSONB` на стенде), а не строкой: иначе
        # PostgreSQL отказывает на несовпадении типа `varchar` и `jsonb`.
        op.execute(
            sa.text("UPDATE department_kinds SET fields = :fields WHERE code = :code").bindparams(
                sa.bindparam("fields", value=list(keys), type_=FIELDS_TYPE),
                sa.bindparam("code", value=code, type_=sa.String()),
            )
        )
    # Строки вне каталога (custom-виды, пережившие `downgrade`) не бэкфиллятся по коду,
    # но `NOT NULL` иначе упадёт на них при повторном накате. Пустой набор — честнее
    # молчаливого падения: вид стал глобальным без блоков, и это названо в докстроке.
    op.execute(
        sa.text("UPDATE department_kinds SET fields = :fields WHERE code NOT IN :codes").bindparams(
            sa.bindparam("fields", value=[], type_=FIELDS_TYPE),
            sa.bindparam("codes", value=list(FIELD_KEYS_BY_CODE), expanding=True, type_=sa.String()),
        )
    )
    op.alter_column(
        "department_kinds",
        "fields",
        existing_type=FIELDS_TYPE,
        nullable=False,
    )


def downgrade() -> None:
    """Откат: набор блоков и привязка custom-видов к проекту теряются, встроенные остаются."""
    op.drop_column("department_kinds", "fields")
    op.drop_constraint("fk_department_kinds_project_id", "department_kinds", type_="foreignkey")
    op.drop_index("ix_department_kinds_project_id", table_name="department_kinds")
    op.drop_column("department_kinds", "project_id")
