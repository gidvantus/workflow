"""Доменные модели приложения. Импорт моделей нужен alembic и тестам."""

from app.models.agent import Agent
from app.models.department import Department, department_roles
from app.models.department_kind import (
    CUSTOM_KIND_CODE_PREFIX,
    DEFAULT_DEPARTMENT_KINDS,
    FIELD_KEYS_BY_CODE,
    KNOWN_FIELD_KEYS,
    DepartmentKind,
)
from app.models.expense import ProjectExpense
from app.models.model import Model
from app.models.project import Project
from app.models.registry import RegistryDocument
from app.models.role import DEFAULT_ROLES, Role
from app.models.role_skill import RoleSkill
from app.models.task import Task
from app.models.usage_action import ACTION_CATEGORIES, UsageAction
from app.models.usage_session import UsageSession
from app.models.usage_shell_action import SHELL_ACTIONS, UsageShellAction
from app.models.usage_shift import UsageShift

__all__ = [
    "ACTION_CATEGORIES",
    "CUSTOM_KIND_CODE_PREFIX",
    "DEFAULT_DEPARTMENT_KINDS",
    "DEFAULT_ROLES",
    "FIELD_KEYS_BY_CODE",
    "KNOWN_FIELD_KEYS",
    "SHELL_ACTIONS",
    "Agent",
    "Department",
    "DepartmentKind",
    "Model",
    "Project",
    "ProjectExpense",
    "RegistryDocument",
    "Role",
    "RoleSkill",
    "Task",
    "UsageAction",
    "UsageSession",
    "UsageShellAction",
    "UsageShift",
    "department_roles",
]
