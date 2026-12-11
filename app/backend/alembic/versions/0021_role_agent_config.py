"""Настройки агента OpenCode в роли: `prompt`, `permissions`, `steps`, `mode`.

До этой миграции роль в вебе знала только `title` и `description`, а всё остальное —
тело промта, права, шаги и режим — жило лишь в `<config>/agents/<code>.md` руками.
Теперь эти четыре поля хранятся в строке роли и раскладываются обратно в файл агентом
`opencode/skills.mjs`; веб становится источником правды, конфиг OpenCode — копией.

Порядок `upgrade`:

1. `prompt` и `steps`/`mode` добавляются сразу с `NOT NULL` и дефолтом: у существующих
   ролей пустой промт и 120 шагов — честное «ещё не заполнено»;
2. `permissions` добавляется **допускающей `NULL`**, потому что бэкфилл идёт следом;
3. девять ролей, у которых был файл агента, получают свои `mode`/`steps`/`permissions`/
   `prompt` из `ROLE_AGENT_DEFAULTS` — той же константы, что использует тест каталога;
4. строки вне каталога (`jev`, `marketing`, `letter-creator`) получают `[]`: иначе
   `NOT NULL` упадёт на них при повторном накате;
5. `permissions` становится `NOT NULL`.

`downgrade` снимает четыре колонки. Откат **теряет** промт, права, шаги и режим,
заполненные в вебе: в файле `<config>/agents` они останутся, но при повторном накате
восстановятся только девять каталожных ролей — остальным придётся заполнить их снова.
Это названная потеря, а не тихая.

Revision ID: 0021_role_agent_config
Revises: 0020_department_kinds_project
Create Date: 2026-12-11

"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

from alembic import op
from app.models.role import AGENT_MODE_DEFAULT, AGENT_STEPS_DEFAULT
from app.models.role_agent_defaults import ROLE_AGENT_DEFAULTS

revision: str = "0021_role_agent_config"
down_revision: str | None = "0020_department_kinds_project"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# На стенде (PostgreSQL) — `JSONB`, на прочих диалектах — `JSON`: тот же вариант, что
# у окон и процесса отдела.
PERMISSIONS_TYPE = sa.JSON().with_variant(JSONB(), "postgresql")


def upgrade() -> None:
    """Четыре поля агента в роли с бэкфиллом девяти каталожных ролей."""
    op.add_column(
        "roles",
        sa.Column("prompt", sa.Text(), nullable=False, server_default=""),
    )
    op.add_column(
        "roles",
        sa.Column("steps", sa.Integer(), nullable=False, server_default=str(AGENT_STEPS_DEFAULT)),
    )
    op.add_column(
        "roles",
        sa.Column("mode", sa.String(length=20), nullable=False, server_default=AGENT_MODE_DEFAULT),
    )

    # Сначала колонка допускает `NULL`: строки уже есть, и им нужен бэкфилл.
    op.add_column("roles", sa.Column("permissions", PERMISSIONS_TYPE, nullable=True))
    for code, defaults in ROLE_AGENT_DEFAULTS.items():
        # Значение биндится типом колонки (`JSONB` на стенде), а не строкой.
        op.execute(
            sa.text(
                "UPDATE roles SET prompt = :prompt, permissions = :permissions,"
                " steps = :steps, mode = :mode WHERE code = :code"
            ).bindparams(
                sa.bindparam("prompt", value=str(defaults["prompt"]), type_=sa.Text()),
                sa.bindparam("permissions", value=defaults["permissions"], type_=PERMISSIONS_TYPE),
                sa.bindparam("steps", value=int(defaults["steps"]), type_=sa.Integer()),
                sa.bindparam("mode", value=str(defaults["mode"]), type_=sa.String()),
                sa.bindparam("code", value=code, type_=sa.String()),
            )
        )
    # Роли вне каталога (`jev`, `marketing`, `letter-creator`) получают пустой список:
    # иначе `NOT NULL` упадёт на них при повторном накате.
    op.execute(
        sa.text("UPDATE roles SET permissions = :permissions WHERE permissions IS NULL").bindparams(
            sa.bindparam("permissions", value=[], type_=PERMISSIONS_TYPE),
        )
    )
    op.alter_column(
        "roles",
        "permissions",
        existing_type=PERMISSIONS_TYPE,
        nullable=False,
    )


def downgrade() -> None:
    """Откат: промт, права, шаги и режим теряются, файлы агентов остаются."""
    op.drop_column("roles", "permissions")
    op.drop_column("roles", "mode")
    op.drop_column("roles", "steps")
    op.drop_column("roles", "prompt")
