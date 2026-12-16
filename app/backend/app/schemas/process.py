"""Форма документа процесса отдела: ответы ручек и проверка присланного тела `PUT`.

Документ процесса приходит свободным телом (`Any`), а не моделью pydantic, по той же
причине, что и документ реестра: таблица отказов — часть контракта, и порядок проверок
фиксирован, чтобы на документе с двумя ошибками ответ был предсказуемым. Проверка живёт
здесь, а не в ручке, потому что её же пересказывает `plugins/docs/DEPARTMENT-PROCESS.md`.

**Версия 4.** Сохранение принимает v2, v3 и v4 и всегда возвращает канонический v4:
`{"version": 4, "tags": ["ready-for-dev", ...], "steps": [...]}`. Тег — имя метки на
GitHub, ступень хранит имена напрямую. `tags` — справочник имён проекта: в нём могут быть
неиспользуемые имена, но имя ступени обязано в нём быть. Агент живёт на ступени
(`steps[].agent`): `null` — «ступень берёт диспетчер», иначе код живого агента.
Модель ступени (`steps[].model`) — `null` (модель по умолчанию среды агента) или имя
записи общего справочника моделей; среда записи обязана совпадать со средой агента
ступени (`null`/`dsh` → `dsh`).

**Конверсия старых версий.** v3 (`tags: [{key, name, title}]`) и v2 (то же плюс `agent`
на теге) переводятся по карте «ключ → имя»: `title` и агент на теге отбрасываются, ступень
получает имя вместо ключа. У v2 агент ступени по-прежнему выводится из её `when`-ключей
(единственный код тега, не равный `dsh`, в порядке `when`). v1 (`labels`) при чтении
переводится так же (имя из `labels`, агент `null`), но `PUT` v1 отклоняет.

**Порядок проверок** (нарушать нельзя, на нём держатся тесты):

1. версия — `Поддерживается только версия процесса 4`;
2. форма — объект с `version`, `tags`, `steps` (сюда же попадают тег не-строка и
   ступень не-объект);
3. `tags` — пустое имя, повтор имени;
4. внутри ступени — форма → `id` → дубль `id` → роль → агент → страж → приоритет → вид →
   имена тегов (`when`, `unless`, `put`, `drop`) → исходы (`outcomes`) → маршрутный страж →
   `enabled` → `title`.

**Исходы ступени.** Необязательное `steps[].outcomes` — массив 0..8 объектов
`{title, put, drop}`: условные исходы работы, которые применяет агент по своему вердикту.
У исхода оба ключа `put` и `drop` обязательны и оба — массивы.
`title` — 1..40 символов после `trim`, уникален в ступени без учёта регистра; `put`/`drop` —
те же имена тегов, что у ступени. Пустые `put` и `drop` вместе значат «ничего не менять».
Отсутствие поля, `null` и `[]` — «условных исходов нет»: исполнение меток остаётся по роли.
Исходы не участвуют в выборе ступени, в `when`/`unless` и в переходе при взятии.

**Нормализация.** Проверенный документ возвращается каноническим: теги — присланные имена
без повторов, ступени — в присланном порядке (порядок исполнения задаёт `priority`), у
каждой ступени ровно ключи контракта, `outcomes` — всегда массив канонических исходов
(пустой, если поля не было), `enabled` — `bool`, `priority` — `int`. Лишние ключи в теле и
в исходе отбрасываются, а не попадают в колонку.

**Роль.** Код роли принимается только из живых ролей справочника (`roles`) плюс два
резолвера `by-area`/`by-findings`.
"""

import unicodedata
from collections.abc import Mapping, Sequence
from typing import Any

from pydantic import BaseModel

from app.models.agent import DISPATCHER_AGENT_CODE
from app.process_defaults import (
    GUARD_IDS,
    LEGACY_PROCESS_VERSION,
    PRIORITY_MAX,
    PRIORITY_MIN,
    PROCESS_VERSION,
    ROLE_RESOLVERS,
    STEP_KINDS,
    V1_PROCESS_VERSION,
    V3_PROCESS_VERSION,
)

# Тексты отказов — часть контракта: их показывает экран «Процесс» дословно, и тестировщик
# сверяет их по таблице «Контракт половин». Ни одна другая половина их не сочиняет.
VERSION_UNSUPPORTED = "Поддерживается только версия процесса 4"
SHAPE_INVALID = "Нужен объект процесса с полями version, tags, steps"
TAG_NAME_EMPTY = "Имя тега пустое"
TAG_NAME_DUPLICATE = "Имена тегов повторяются: «{name}»"
STEP_AGENT_UNKNOWN = "Агент ступени «{id}» не найден: «{code}»"
STEP_MODEL_UNKNOWN = "Модель ступени {id} не найдена в справочнике: {name}"
STEP_MODEL_RUNTIME = "Модель ступени {id} не подходит среде {runtime}: {name}"
STEP_NO_WHEN = "У ступени «{id}» нет входящих тегов"
STEP_ID_DUPLICATE = "Дублируется id ступени: «{id}»"
STEP_TAG_UNKNOWN = "Неизвестный тег в ступени «{id}»: «{tag}»"
STEP_KIND_UNKNOWN = "Неизвестный вид ступени у «{id}»: «{kind}»"
STEP_ROLE_UNKNOWN = "Неизвестная роль у ступени «{id}»: «{role}»"
STEP_GUARD_UNKNOWN = "Неизвестный страж у ступени «{id}»: «{guard}»"
STEP_PRIORITY_INVALID = "Ступень «{id}»: приоритет — целое от 1 до 999"
STEP_ROUTE_GUARD = "Ступень «{id}»: у маршрутной ступени должен быть страж route"

# Условные исходы ступени: необязательный список `{title, put, drop}`. Исход — это то, что
# агент делает с метками после работы по своему вердикту; пустые `put` и `drop` вместе
# значат «ничего не менять». Лимиты и тексты — часть контракта, их показывает экран.
OUTCOME_MAX = 8
OUTCOME_TITLE_MAX_LENGTH = 40
OUTCOME_NOT_LIST = "Ступень «{id}»: поле outcomes — не массив исходов"
OUTCOME_SHAPE_INVALID = "Ступень «{id}»: исход должен быть объектом с полями title, put, drop"
OUTCOME_TITLE_EMPTY = "Ступень «{id}»: у исхода пустое название"
OUTCOME_TITLE_TOO_LONG = "Ступень «{id}»: название исхода длиннее 40 символов"
OUTCOME_TITLE_DUPLICATE = "Ступень «{id}»: названия исходов повторяются: «{title}»"
OUTCOME_TITLE_INVALID = "Ступень «{id}»: название исхода содержит недопустимые символы"
OUTCOME_LIMIT = "Ступень «{id}»: исходов больше 8"

# Запрет на символы, которыми название исхода могло бы сломать задание: управляющие
# (включая CR/LF), `\x7f`, угловые скобки и кавычку (узоры вида `<!-- opencode:… -->`),
# а также всё невидимое из категории Unicode `Cf` (zero-width и прочее).
_TITLE_FORBIDDEN_CHARS = frozenset('<>"')

# Страж маршрутной ступени: ступень вида `route` без него ничего не делает, и принять такой
# документ значило бы молча потерять входную ступень конвейера.
ROUTE_GUARD = "route"

# Ключи тегов версий 1–3 в том порядке, в котором они лежали в старом документе. Нужны
# только конверсии: новая форма ключей не знает.
_LEGACY_KEYS: tuple[str, ...] = (
    "mockup",
    "mockupsReady",
    "progress",
    "dev",
    "frontend",
    "phaseFrontend",
    "review",
    "test",
    "ok",
    "failed",
    "merged",
    "areaBackend",
    "areaFrontend",
    "areaFullstack",
)


class ProcessError(ValueError):
    """Отказ проверки документа процесса: текст исключения — `detail` ответа `422`."""


class ProcessGuard(BaseModel):
    """Страж в каталоге: id для документа и заголовок для списка в редакторе."""

    id: str
    title: str


class ProcessResponse(BaseModel):
    """`GET /api/departments/{id}/process`: сохранённый документ, умолчания, роли, стражи.

    `document: null` — своего процесса у отдела нет, диспетчер исполняет `defaults`.
    `roles` и `guards` приходят с сервера: своей копии справочников у фронта нет, иначе
    следующая роль появлялась бы в редакторе только после выкатки веба. Документ
    приводится к версии 4 на чтении, даже если в колонке лежит версия 3, 2 или 1.
    """

    document: dict[str, Any] | None
    defaults: dict[str, Any]
    roles: list[str]
    guards: list[ProcessGuard]


class ProcessSaveResponse(BaseModel):
    """`PUT .../process`: номер действующей ревизии реестра и сохранённый документ.

    Ревизия — это ревизия `registry_documents`, а не отдельный счётчик процесса: история
    процесса и есть история реестра, отдельной таблицы у неё нет.
    """

    revision: int
    document: dict[str, Any]


def _reject(text: str) -> ProcessError:
    return ProcessError(text)


def _tags(value: Any) -> list[str]:
    """Справочник имён: непустые строки без повторов, порядок присланный."""
    if not isinstance(value, list):
        raise _reject(SHAPE_INVALID)
    names: list[str] = []
    seen: set[str] = set()
    for raw in value:
        if not isinstance(raw, str):
            raise _reject(SHAPE_INVALID)
        name = raw.strip()
        if not name:
            raise _reject(TAG_NAME_EMPTY)
        if name in seen:
            raise _reject(TAG_NAME_DUPLICATE.format(name=name))
        seen.add(name)
        names.append(name)
    return names


def _tag_list(step_id: str, value: Any, tags: Sequence[str]) -> list[str]:
    """Имена тегов ступени: каждое обязано быть в справочнике `tags`."""
    if value is None:
        return []
    if not isinstance(value, list):
        raise _reject(SHAPE_INVALID)
    names: list[str] = []
    for item in value:
        if not isinstance(item, str):
            raise _reject(SHAPE_INVALID)
        name = item.strip()
        if not name or name not in tags:
            raise _reject(STEP_TAG_UNKNOWN.format(id=step_id, tag=name or item))
        if name not in names:
            names.append(name)
    return names


def _title_has_forbidden_chars(title: str) -> bool:
    """В названии нет символов, которые ломают задание или невидны глазу."""
    for char in title:
        if char in _TITLE_FORBIDDEN_CHARS:
            return True
        if ord(char) < 0x20 or ord(char) == 0x7F:
            return True
        if unicodedata.category(char) == "Cf":
            return True
    return False


def _outcomes(step_id: str, value: Any, tags: Sequence[str]) -> list[dict[str, Any]]:
    """Условные исходы ступени: `[]` или список `{title, put, drop}` в присланном порядке.

    Отсутствие поля и `null` — «условных исходов нет». У исхода оба ключа `put` и `drop`
    обязательны и оба обязаны быть массивами: пропуск ключа — не та форма объекта, что в
    контракте (`OUTCOME_SHAPE_INVALID`); `null` или строка вместо списка — неверная форма
    документа (`SHAPE_INVALID`). Название непустое после `trim`, без управляющих и
    невидимых символов, без `<>"`, не длиннее `OUTCOME_TITLE_MAX_LENGTH`, уникально в
    ступени без учёта регистра (`NFKC` + `casefold`). `put` и `drop` — те
    же имена тегов, что у ступени: 0..14, без повторов. Исходов не больше `OUTCOME_MAX`.
    Пустые `put` и `drop` одновременно допустимы — это «ничего не менять».
    """
    if value is None:
        return []
    if not isinstance(value, list):
        raise _reject(OUTCOME_NOT_LIST.format(id=step_id))
    if len(value) > OUTCOME_MAX:
        raise _reject(OUTCOME_LIMIT.format(id=step_id))
    outcomes: list[dict[str, Any]] = []
    seen_titles: set[str] = set()
    for item in value:
        if not isinstance(item, dict):
            raise _reject(OUTCOME_SHAPE_INVALID.format(id=step_id))
        if "title" not in item:
            raise _reject(OUTCOME_SHAPE_INVALID.format(id=step_id))
        raw_title = item["title"]
        if not isinstance(raw_title, str) or not raw_title.strip():
            raise _reject(OUTCOME_TITLE_EMPTY.format(id=step_id))
        title = raw_title.strip()
        if _title_has_forbidden_chars(title):
            raise _reject(OUTCOME_TITLE_INVALID.format(id=step_id))
        if len(title) > OUTCOME_TITLE_MAX_LENGTH:
            raise _reject(OUTCOME_TITLE_TOO_LONG.format(id=step_id))
        # Общий с поллером ключ уникальности: NFKC + casefold. NFKC сводит лигатуры и
        # совместимые формы, casefold — регистр и расширения вроде `ß` → `ss`.
        folded = unicodedata.normalize("NFKC", title).casefold()
        if folded in seen_titles:
            raise _reject(OUTCOME_TITLE_DUPLICATE.format(id=step_id, title=title))
        seen_titles.add(folded)
        # `put`/`drop` у исхода обязательны и всегда массивы. Пропуск ключа — не та форма
        # объекта, о которой говорит контракт (`OUTCOME_SHAPE_INVALID`); `null` или строка
        # вместо списка — неверная форма документа (`SHAPE_INVALID`), а не «пустой список».
        if "put" not in item or "drop" not in item:
            raise _reject(OUTCOME_SHAPE_INVALID.format(id=step_id))
        if not isinstance(item["put"], list) or not isinstance(item["drop"], list):
            raise _reject(SHAPE_INVALID)
        put = _tag_list(step_id, item["put"], tags)
        drop = _tag_list(step_id, item["drop"], tags)
        outcomes.append({"title": title, "put": put, "drop": drop})
    return outcomes


def _priority(step_id: str, value: Any) -> int:
    """Приоритет ступени: целое от 1 до 999. `True`/`False` — не число."""
    if isinstance(value, bool) or not isinstance(value, int):
        raise _reject(STEP_PRIORITY_INVALID.format(id=step_id))
    if value < PRIORITY_MIN or value > PRIORITY_MAX:
        raise _reject(STEP_PRIORITY_INVALID.format(id=step_id))
    return value


def _step_agent_from_tags(when: Sequence[str], tag_agents: dict[str, str]) -> str | None:
    """Агент ступени версии 2: первый по `when` код тега, не `dsh` и не пустой."""
    for key in when:
        code = tag_agents.get(key)
        if code:
            return code
    return None


def _legacy_tags(value: dict[str, Any], version: int) -> tuple[list[str], dict[str, str]] | None:
    """Имена тегов старого документа и карта «ключ → агент» для v2.

    Возвращает `None`, если набор неполный или чужой: подставлять умолчания вместо
    опечатки значит молча работать по другим тегам, чем человек сохранил.
    """
    if version == V1_PROCESS_VERSION:
        labels = value.get("labels")
        if not isinstance(labels, dict):
            return None
        names: list[str] = []
        for key in _LEGACY_KEYS:
            name = labels.get(key)
            if not isinstance(name, str) or not name.strip():
                return None
            names.append(name.strip())
        return names, {}

    raw_tags = value.get("tags")
    if not isinstance(raw_tags, list):
        return None
    by_key: dict[str, dict[str, Any]] = {}
    for entry in raw_tags:
        if isinstance(entry, dict) and isinstance(entry.get("key"), str):
            by_key[entry["key"].strip()] = entry
    names = []
    tag_agents: dict[str, str] = {}
    for key in _LEGACY_KEYS:
        entry = by_key.get(key)
        if not isinstance(entry, dict):
            return None
        name = entry.get("name")
        if not isinstance(name, str) or not name.strip():
            return None
        names.append(name.strip())
        if version == LEGACY_PROCESS_VERSION:
            agent = entry.get("agent")
            if isinstance(agent, str) and agent.strip() and agent.strip() != DISPATCHER_AGENT_CODE:
                tag_agents[key] = agent.strip()
    return names, tag_agents


def _convert_legacy_document(value: dict[str, Any], version: int) -> dict[str, Any] | None:
    """Привести документ версий 1–3 к форме v4 без проверки по живым справочникам."""
    tags = _legacy_tags(value, version)
    steps_value = value.get("steps")
    if tags is None or not isinstance(steps_value, list):
        return None
    names, tag_agents = tags
    key_names = dict(zip(_LEGACY_KEYS, names, strict=True))
    converted: list[dict[str, Any]] = []
    for step in steps_value:
        if not isinstance(step, dict):
            return None
        out = dict(step)
        for field in ("when", "unless", "put", "drop"):
            raw = step.get(field)
            if raw is None:
                continue
            if not isinstance(raw, list):
                return None
            mapped: list[str] = []
            for key in raw:
                if not isinstance(key, str) or key not in key_names:
                    return None
                if key_names[key] not in mapped:
                    mapped.append(key_names[key])
            out[field] = mapped
        raw_outcomes = step.get("outcomes")
        if raw_outcomes is not None:
            if not isinstance(raw_outcomes, list):
                return None
            mapped_outcomes: list[dict[str, Any]] = []
            for outcome in raw_outcomes:
                if not isinstance(outcome, dict):
                    return None
                mapped_outcome = dict(outcome)
                for field in ("put", "drop"):
                    raw = outcome.get(field)
                    if raw is None:
                        continue
                    if not isinstance(raw, list):
                        return None
                    mapped = []
                    for key in raw:
                        if not isinstance(key, str) or key not in key_names:
                            return None
                        if key_names[key] not in mapped:
                            mapped.append(key_names[key])
                    mapped_outcome[field] = mapped
                mapped_outcomes.append(mapped_outcome)
            out["outcomes"] = mapped_outcomes
        if version in (V1_PROCESS_VERSION, LEGACY_PROCESS_VERSION):
            when = step.get("when")
            when_keys = (
                [key for key in when if isinstance(key, str)] if isinstance(when, list) else []
            )
            out["agent"] = _step_agent_from_tags(when_keys, tag_agents)
        out["model"] = None
        converted.append(out)
    return {"version": PROCESS_VERSION, "tags": names, "steps": converted}


def to_process_v4(value: Any) -> dict[str, Any] | None:
    """Привести сохранённый документ к версии 4 без проверки по живым справочникам.

    Нужен чтению (`GET` процесса и документ реестра): в колонке может лежать v3, v2 или
    v1, а плагин и гость обязаны видеть одну форму. `None` — документ не разобран; ручки
    отдают `null` вместо выдуманной таблицы.
    """
    if not isinstance(value, dict):
        return None
    version = value.get("version")
    if version == PROCESS_VERSION:
        # Старые документы v4, сохранённые до поля `model`, читаются как `model: null`:
        # канон v4 всегда несёт это поле у каждой ступени.
        steps = value.get("steps")
        if isinstance(steps, list):
            canonical = dict(value)
            canonical["steps"] = [
                {**step, "model": step.get("model")} if isinstance(step, dict) else step
                for step in steps
            ]
            return canonical
        return value
    if version in (V1_PROCESS_VERSION, LEGACY_PROCESS_VERSION, V3_PROCESS_VERSION):
        return _convert_legacy_document(value, version)
    return None


def _step(
    raw: Any,
    roles: Sequence[str],
    seen: set[str],
    agent_runtimes: Mapping[str, str],
    tags: Sequence[str],
    model_runtimes: Mapping[str, str],
) -> dict[str, Any]:
    """Одна ступень: проверки в порядке таблицы отказов и канонический вид."""
    if not isinstance(raw, dict):
        raise _reject(SHAPE_INVALID)
    step_id = raw.get("id")
    if not isinstance(step_id, str) or not step_id.strip():
        raise _reject(SHAPE_INVALID)
    step_id = step_id.strip()
    if step_id in seen:
        raise _reject(STEP_ID_DUPLICATE.format(id=step_id))
    seen.add(step_id)
    role = raw.get("role")
    if role is not None:
        if not isinstance(role, str):
            raise _reject(SHAPE_INVALID)
        if role not in roles:
            raise _reject(STEP_ROLE_UNKNOWN.format(id=step_id, role=role))
    agent = raw.get("agent")
    if agent is not None:
        if not isinstance(agent, str):
            raise _reject(SHAPE_INVALID)
        agent = agent.strip()
        if agent == "":
            agent = None
        elif agent not in agent_runtimes:
            raise _reject(STEP_AGENT_UNKNOWN.format(id=step_id, code=agent))
    # Среда ступени: `null` и `dsh` исполняет диспетчер DSH, остальные — агент со своей
    # средой из справочника (`opencode`/`http`). Модель обязана быть из той же среды.
    if agent is None or agent == DISPATCHER_AGENT_CODE:
        step_runtime = "dsh"
    else:
        step_runtime = agent_runtimes[agent]
    model = raw.get("model")
    if model is not None:
        if not isinstance(model, str):
            raise _reject(SHAPE_INVALID)
        model = model.strip() or None
        if model is not None:
            if model not in model_runtimes:
                raise _reject(STEP_MODEL_UNKNOWN.format(id=step_id, name=model))
            if model_runtimes[model] != step_runtime:
                raise _reject(
                    STEP_MODEL_RUNTIME.format(id=step_id, runtime=step_runtime, name=model)
                )
    guard = raw.get("guard")
    if guard is not None:
        if not isinstance(guard, str):
            raise _reject(SHAPE_INVALID)
        if guard not in GUARD_IDS:
            raise _reject(STEP_GUARD_UNKNOWN.format(id=step_id, guard=guard))
    priority = _priority(step_id, raw.get("priority"))
    kind = raw.get("kind", "session")
    if kind not in STEP_KINDS:
        raise _reject(STEP_KIND_UNKNOWN.format(id=step_id, kind=kind))
    when = _tag_list(step_id, raw.get("when"), tags)
    if not when:
        raise _reject(STEP_NO_WHEN.format(id=step_id))
    unless = _tag_list(step_id, raw.get("unless"), tags)
    put = _tag_list(step_id, raw.get("put"), tags)
    drop = _tag_list(step_id, raw.get("drop"), tags)
    outcomes = _outcomes(step_id, raw.get("outcomes"), tags)
    if kind == "route" and guard != ROUTE_GUARD:
        raise _reject(STEP_ROUTE_GUARD.format(id=step_id))
    enabled = raw.get("enabled", True)
    if not isinstance(enabled, bool):
        raise _reject(SHAPE_INVALID)
    title = raw.get("title")
    if not isinstance(title, str) or not title.strip():
        # Заголовок — подпись ступени в таблице; пустой он оставил бы пустую строку экрана.
        raise _reject(SHAPE_INVALID)
    return {
        "id": step_id,
        "title": title.strip(),
        "kind": kind,
        "role": role,
        "agent": agent,
        "model": model,
        "when": when,
        "unless": unless,
        "put": put,
        "drop": drop,
        "outcomes": outcomes,
        "guard": guard,
        "priority": priority,
        "enabled": enabled,
    }


def validate_process_document(
    value: Any,
    role_codes: Sequence[str],
    agent_runtimes: Mapping[str, str],
    model_runtimes: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Проверить документ процесса и вернуть его каноническим в версии 4.

    Принимаются версии 2, 3 и 4: стенды с сохранённым процессом продолжают работать, а
    веб пишет только v4. Версия 1 в `PUT` отклоняется — её переводит только чтение.

    `role_codes` — коды живых ролей справочника: ими ограничен `role` ступени.
    Исключение — резолверы `by-area` и `by-findings`: они не роли, а правила выбора.
    `agent_runtimes` — карта «код живого агента → среда запуска»: ею ограничен `agent`
    ступени и задаётся среда ступени (`null`/`dsh` → `dsh`).
    `model_runtimes` — карта «имя модели → среда запуска»: `model` ступени обязан быть
    в справочнике и совпадать со средой агента ступени; `null` и отсутствие поля
    значат «модель по умолчанию».
    """
    if not isinstance(value, dict):
        raise _reject(SHAPE_INVALID)
    # `True == 1` в Python: версия должна быть числом-версией, а не флагом.
    version = value.get("version")
    if isinstance(version, bool) or version not in (
        LEGACY_PROCESS_VERSION,
        V3_PROCESS_VERSION,
        PROCESS_VERSION,
    ):
        raise _reject(VERSION_UNSUPPORTED)
    if version != PROCESS_VERSION:
        converted = _convert_legacy_document(value, version)
        if converted is None:
            raise _reject(SHAPE_INVALID)
        value = converted
    raw_tags = value.get("tags")
    raw_steps = value.get("steps")
    if not isinstance(raw_tags, list) or not isinstance(raw_steps, list):
        raise _reject(SHAPE_INVALID)
    tags = _tags(raw_tags)
    roles = list(role_codes) + list(ROLE_RESOLVERS)
    seen: set[str] = set()
    steps = [
        _step(raw, roles, seen, agent_runtimes, tags, model_runtimes or {}) for raw in raw_steps
    ]
    return {"version": PROCESS_VERSION, "tags": tags, "steps": steps}
