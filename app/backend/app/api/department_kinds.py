"""Ручки справочника видов отделов: только чтение.

Управляющих ручек (`POST`/`PATCH`/`DELETE`) у видов нет: встроенный справочник меняется
миграцией, потому что отделы ссылаются на вид по `id`, имя отдела равно названию вида, а
порядок и состав полей страницы правки — часть контракта. Свой отдел заводится не этой
ручкой, а созданием отдела (`POST /api/projects/{id}/departments`): вид принадлежит
проекту и создаётся вместе с отделом.

Вид отдаётся вместе с набором ключей полей страницы (`fields`): фронт держит подпись и
контрол на каждый ключ, порядок берёт из этого массива, а неизвестный ключ не рисует.
"""

from collections.abc import Sequence
from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db import get_db
from app.models.department_kind import DepartmentKind
from app.schemas.department import DepartmentKindResponse

router = APIRouter(prefix="/api/department-kinds", tags=["department-kinds"])

DbSession = Annotated[Session, Depends(get_db)]


@router.get(
    "",
    response_model=list[DepartmentKindResponse],
    summary="Справочник видов отделов",
)
def list_department_kinds(db: DbSession) -> Sequence[DepartmentKind]:
    """Только встроенные виды (`project_id IS NULL`), порядок — по `id` (он же порядок сида).

    У каждого вида — `fields`: блоки страницы правки в порядке отображения. Custom-виды
    проектов здесь не появляются: они принадлежат своим отделам и повторно не выбираются.
    """
    return db.scalars(
        select(DepartmentKind)
        .where(DepartmentKind.project_id.is_(None))
        .order_by(DepartmentKind.id)
    ).all()
