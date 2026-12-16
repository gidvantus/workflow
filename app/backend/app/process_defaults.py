"""Процесс отдела разработки по умолчанию: теги, ступени конвейера, стражи.

Процесс отдела — документ `{"version": 4, "tags": [имя, ...], "steps": [...]}`, который
лежит в колонке `departments.process`. `NULL` в колонке значит «своего процесса у отдела
нет»: диспетчер исполняет ровно эту таблицу, поэтому до первой правки в вебе конвейер
работает как раньше — на зашитом графе.

**Тег — имя метки.** Начиная с версии 4 тег — это имя метки на GitHub (`ready-for-dev`),
а ступень хранит имена напрямую в `when`, `unless`, `put`, `drop`. Ключей, подписей и
карты «ключ → имя» больше нет: `tags` — справочник имён проекта, из которого редактор
выбирает значения. Имя, которого нет в `tags`, документом не принимается.

**Агент ступени (версия 3+).** Агент живёт одним полем `steps[].agent` (`null` —
ступень берёт диспетчер). При чтении старых документов агент v2 выводится из её
`when`-ключей, как и раньше.

**Почему копия, а не файл.** Образ `api` собирается из `app/backend`, диспетчер — из
`plugins/`: файл репозитория не читает ни один из них, а собирать документ из чужого
дерева на старте контейнера значило бы поставить работу отдела в зависимость от того, что
смонтировано. Копия вторая, и это осознанная плата: `process.source` говорит только,
откуда взялся документ (`web`/`default`), а совпадение тел двух копий держит тест на 13
ступеней; поле `digest` — отпечаток одной копии, а не сверка двух.

**Ступень.** `id` (строка, уникальна), `title`, `kind` (`session` — поднимается сессия
роли, `route` — только маршрут по постановке, `auto` — только метки), `role` (`null`, код
роли, `by-area` — резолвер `implementer()`, `by-findings` — резолвер `roleForRework()`),
`agent` (`null` — ступень берёт диспетчер, иначе код живого агента), `model` (`null` —
модель по умолчанию поллера, иначе имя записи справочника моделей), `when` (≥1 имя
тега), `unless`, `put`, `drop` (0..14 имён), `outcomes` (0..8 условных исходов работы
`{title, put, drop}`, пусто — «по роли»), `guard` (`null` или id стража из `GUARDS`),
`priority` (1..999), `enabled`.

Лимитов (`maxAttempts`, `maxRework`, `stuckAfterMinutes`) в документе нет: они уже живут на
отделе и в общих настройках, и второй источник тех же чисел запрещён постановкой.

**Приоритет** — номер строки таблицы с шагом 60: 1, 61, … 721. Шаг оставлен для вставки
новой ступени между любыми двумя без перенумерации соседей.
"""

import copy
from typing import Any

# Версия формата документа, которую пишет веб. Версии 3, 2 и 1 читаются для стендов с
# сохранённым процессом и приводятся к версии 4 при чтении; веб пишет только 4.
PROCESS_VERSION = 4

# Версия 3: агент уже на ступени, но тег ещё `{key, name, title}`.
V3_PROCESS_VERSION = 3

# Версия 2: у наследия агент живёт на теге, у ступени его нет.
LEGACY_PROCESS_VERSION = 2

# Совсем старая версия 1 с `labels`: диспетчер читает её ради стендов.
V1_PROCESS_VERSION = 1

# Имена тегов по умолчанию — те же метки, что у зашитого графа диспетчера. Порядок
# фиксирован: он же порядок справочника тегов на экране «Процесс» и порядок тегов в
# документе.
DEFAULT_TAGS: tuple[str, ...] = (
    "needs-mockup",
    "mockups-ready",
    "in-progress",
    "ready-for-dev",
    "ready-for-frontend",
    "phase:frontend",
    "for-code-review",
    "ready-for-test",
    "tested",
    "test-failed",
    "merged",
    "area:backend",
    "area:frontend",
    "area:fullstack",
)

# Вид ступени: что она делает, когда её условия выполнены.
STEP_KINDS: tuple[str, ...] = ("session", "route", "auto")

# Роли-резолверы: половину работы и владельца замечаний решает код, а не документ.
ROLE_BY_AREA = "by-area"
ROLE_BY_FINDINGS = "by-findings"
ROLE_RESOLVERS: tuple[str, ...] = (ROLE_BY_AREA, ROLE_BY_FINDINGS)

# Каталог стражей: `(id, заголовок)`. Страж — это код, а не данные: документ выбирает
# страж по id, написать новый в редакторе нельзя. Порядок — порядок таблицы «Стражи»
# в `plugins/docs/DEPARTMENT-PROCESS.md`.
GUARDS: tuple[tuple[str, str], ...] = (
    ("route", "Маршрут"),
    ("mockup-stage", "Макет"),
    ("dispatch", "Выдача"),
    ("no-code", "Есть что ревьюить"),
    ("same-head", "Та же ревизия"),
    ("checklist-gate", "Чеклист прошлого круга"),
    ("merged-already", "PR уже слит"),
)

GUARD_IDS: tuple[str, ...] = tuple(guard_id for guard_id, _ in GUARDS)

# Приоритет ступени: целое от 1 до 999. Верхняя граница держит редактируемое поле ввода
# в разумных рамках, нижняя — не даёт поставить ступень «раньше первой».
PRIORITY_MIN = 1
PRIORITY_MAX = 999


def _step(
    priority: int,
    step_id: str,
    title: str,
    when: tuple[str, ...],
    *,
    kind: str = "session",
    role: str | None = None,
    agent: str | None = None,
    model: str | None = None,
    unless: tuple[str, ...] = (),
    put: tuple[str, ...] = (),
    drop: tuple[str, ...] = (),
    outcomes: tuple[dict[str, Any], ...] = (),
    guard: str | None = None,
    enabled: bool = True,
) -> dict[str, Any]:
    """Одна ступень документа: все ключи контракта, пустые — пустыми списками."""
    return {
        "id": step_id,
        "title": title,
        "kind": kind,
        "role": role,
        "agent": agent,
        "model": model,
        "when": list(when),
        "unless": list(unless),
        "put": list(put),
        "drop": list(drop),
        "outcomes": copy.deepcopy(list(outcomes)),
        "guard": guard,
        "priority": priority,
        "enabled": enabled,
    }


# Ступени по умолчанию — сегодняшний конвейер строка в строку: порядок строк таблицы
# §4.5 `plugins/docs/DEPARTMENT-PROCESS.md` и есть порядок `priority`. Порядок ветвлений
# диспетчера (макет → маршрут → передача фронтенду → ревью → тест → слияние → доработка →
# выдача) сохранён: ступень макета идёт первой, потому что постановка первична, а выдача
# задачи — последней.
DEFAULT_STEPS: tuple[dict[str, Any], ...] = (
    _step(
        1,
        "mockup",
        "Макет постановки",
        ("needs-mockup",),
        role="design",
        unless=("mockups-ready",),
        put=("in-progress",),
        guard="mockup-stage",
    ),
    _step(
        61,
        "route",
        "Маршрут по постановке",
        ("ready-for-dev",),
        kind="route",
        unless=(
            "in-progress",
            "for-code-review",
            "ready-for-test",
            "tested",
            "test-failed",
            "area:backend",
            "area:frontend",
            "area:fullstack",
        ),
        guard="route",
    ),
    _step(
        121,
        "handoff-frontend",
        "Передача фронтенду",
        ("ready-for-test", "area:fullstack"),
        kind="auto",
        unless=("phase:frontend",),
        put=("ready-for-frontend",),
        drop=("ready-for-test",),
    ),
    _step(
        181,
        "review",
        "Код-ревью",
        ("for-code-review",),
        role="code-review",
        guard="no-code",
        outcomes=(
            {"title": "SHIP", "put": ["ready-for-test"], "drop": []},
            {"title": "FIX", "put": ["ready-for-dev"], "drop": []},
            {"title": "BLOCKED", "put": [], "drop": []},
        ),
    ),
    _step(
        241,
        "test",
        "Тестирование",
        ("ready-for-test",),
        role="tester",
        outcomes=(
            {"title": "GREEN", "put": ["tested"], "drop": []},
            {"title": "RED", "put": ["test-failed"], "drop": []},
        ),
    ),
    _step(
        301,
        "merge",
        "Слияние",
        ("tested",),
        role="devops-delivery",
        guard="merged-already",
        outcomes=(
            {"title": "слито", "put": ["merged"], "drop": []},
            {"title": "не слито", "put": [], "drop": []},
        ),
    ),
    _step(
        361,
        "rework-test",
        "Доработка после тестировщика",
        ("test-failed",),
        role=ROLE_BY_FINDINGS,
        put=("in-progress",),
        drop=("test-failed",),
        guard="dispatch",
    ),
    _step(
        421,
        "dev-backend",
        "Бэкенд",
        ("ready-for-dev", "area:backend"),
        role="dev-backend",
        unless=("in-progress", "for-code-review", "ready-for-test", "tested", "test-failed"),
        put=("in-progress",),
        drop=("ready-for-dev",),
        guard="dispatch",
    ),
    _step(
        481,
        "dev-frontend",
        "Фронтенд",
        ("ready-for-dev", "area:frontend"),
        role="dev-frontend",
        unless=("in-progress", "for-code-review", "ready-for-test", "tested", "test-failed"),
        put=("in-progress",),
        drop=("ready-for-dev",),
        guard="dispatch",
    ),
    _step(
        541,
        "dev-fullstack-backend",
        "Полный стек: бэкенд",
        ("ready-for-dev", "area:fullstack"),
        role="dev-backend",
        unless=("in-progress", "for-code-review", "ready-for-test", "tested", "test-failed"),
        put=("in-progress",),
        drop=("ready-for-dev",),
        guard="dispatch",
    ),
    _step(
        601,
        "dev-fullstack-frontend",
        "Полный стек: фронтенд",
        ("ready-for-frontend",),
        role="dev-frontend",
        unless=("in-progress", "for-code-review", "ready-for-test", "tested", "test-failed"),
        put=("in-progress", "phase:frontend"),
        drop=("ready-for-frontend",),
        guard="dispatch",
    ),
    _step(
        661,
        "dev-fullstack-default",
        "Полный стек без маршрута",
        ("ready-for-dev",),
        role="dev-fullstack",
        unless=("in-progress", "for-code-review", "ready-for-test", "tested", "test-failed"),
        put=("in-progress",),
        drop=("ready-for-dev",),
        guard="dispatch",
    ),
    _step(
        721,
        "continue",
        "Продолжение взятой работы",
        ("in-progress",),
        role=ROLE_BY_AREA,
        guard="dispatch",
    ),
)


def default_process() -> dict[str, Any]:
    """Документ процесса по умолчанию: новый словарь на каждый вызов.

    Копия, а не ссылка на константы: ответ ручки и «Сбросить к умолчанию» на экране
    отдают документ наружу, и правка пришедшего объекта не должна менять образец.

    `tags` — справочник имён, `steps` — ступени на этих именах. Агент живёт на ступени
    (`steps[].agent`), `null` значит «ступень берёт диспетчер».
    """
    return {
        "version": PROCESS_VERSION,
        "tags": list(DEFAULT_TAGS),
        "steps": copy.deepcopy(list(DEFAULT_STEPS)),
    }
