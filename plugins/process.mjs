// Процесс отдела как данные: умолчания, проверка документа, имена меток и матчер ступеней.
//
// Модуль вынесен из `dev-department.mjs` по двум причинам. Первая — тест: матчер и
// проверку документа можно проверять чистыми функциями, без фейкового ctx, таймеров и
// GitHub. Вторая — источник правды: таблица ступеней и имена меток живут в одном месте,
// а диспетчер только исполняет то, что вернул матчер.
//
// Документ процесса: `{version, tags, steps}`. Тег — **имя метки на GitHub** (`tags` —
// массив строк, справочник проекта). Ступень: `{id, title, kind, role, agent, model, when,
// unless, put, drop, outcomes, guard, priority, enabled}`, где `when`/`unless`/`put`/`drop` —
// массивы имён из `tags`, а `outcomes` — условные исходы `{title, put, drop}`. Агент
// ступени — `step.agent` (`null` — её берёт диспетчер), модель — `step.model` (`null` —
// модель по умолчанию среды агента, иначе имя записи справочника).
//
// Версия 4 убрала ключи, подписи и карту «ключ → имя». Диспетчер обязан читать и версии
// 3, 2, 1: v3 (`tags: [{key, name, title}]`, ступени на ключах) и v2 (то же плюс агент на
// теге) переводятся по карте «ключ → имя»; v2 ещё выводит агента ступени из её
// `when`-ключей. v1 (`labels`) читается так же, агент ступени — `null`.
//
// Копия таблицы умолчаний есть и в Python (`app/backend/app/process_defaults.py`):
// `api` собирается из `app/backend`, диспетчер — из `plugins`, и файл репозитория не
// читает ни один из них. Расхождение копий сегодня сверяется глазами при каждой правке
// таблицы: `process.source` показывает только источник (`web`/`default`), а тела ступеней
// из двух языков ни один тест не сравнивает.

import crypto from 'node:crypto'

/** Версия формата, которую пишет веб. Диспетчер читает ещё версии 3, 2 и 1. */
export const PROCESS_VERSION = 4

/** Версия 3 с тегами `{key, name, title}`: только для чтения стендов. */
export const V3_PROCESS_VERSION = 3

/** Версия 2 с агентом на теге: только для чтения стендов. */
export const LEGACY_PROCESS_VERSION = 2

/** Версия 1 с `labels`: только для чтения стендов. */
export const V1_PROCESS_VERSION = 1

/** Код диспетчера: ступень, отданная ему, берёт он сам. */
export const DISPATCHER_AGENT_CODE = 'dsh'

/**
 * Канонические имена служебных меток. Это константы поведения диспетчера, а не слой
 * документа: переименование тега в справочнике не переименовывает служебные действия.
 */
export const PIPELINE_TAGS = {
  mockup: 'needs-mockup',
  mockupsReady: 'mockups-ready',
  progress: 'in-progress',
  dev: 'ready-for-dev',
  frontend: 'ready-for-frontend',
  phaseFrontend: 'phase:frontend',
  review: 'for-code-review',
  test: 'ready-for-test',
  ok: 'tested',
  failed: 'test-failed',
  merged: 'merged',
  areaBackend: 'area:backend',
  areaFrontend: 'area:frontend',
  areaFullstack: 'area:fullstack',
}

/** Имена тегов по умолчанию в порядке справочника (совпадает с Python-копией). */
export const DEFAULT_TAGS = Object.values(PIPELINE_TAGS)

/** Ключи тегов версий 1–3 в порядке старого документа: нужны только конверсии. */
const LEGACY_KEYS = [
  'mockup',
  'mockupsReady',
  'progress',
  'dev',
  'frontend',
  'phaseFrontend',
  'review',
  'test',
  'ok',
  'failed',
  'merged',
  'areaBackend',
  'areaFrontend',
  'areaFullstack',
]

/**
 * Каталог стражей: id и заголовок. Страж — код, а не данные: документ выбирает страж по
 * id, написать новый в редакторе нельзя. Порядок совпадает с таблицей «Стражи» в
 * `plugins/docs/DEPARTMENT-PROCESS.md`.
 */
export const GUARD_CATALOG = [
  { id: 'route', title: 'Маршрут' },
  { id: 'mockup-stage', title: 'Макет' },
  { id: 'dispatch', title: 'Выдача' },
  { id: 'no-code', title: 'Есть что ревьюить' },
  { id: 'same-head', title: 'Та же ревизия' },
  { id: 'checklist-gate', title: 'Чеклист прошлого круга' },
  { id: 'merged-already', title: 'PR уже слит' },
]

/** Id стражей: по ним проверяется `guard` ступени. */
export const GUARD_IDS = GUARD_CATALOG.map((guard) => guard.id)

/** Вид ступени: что она делает, когда её условия выполнены. */
export const STEP_KINDS = ['session', 'route', 'auto']

/** Резолверы роли: половину работы и владельца замечаний решает код, а не документ. */
export const ROLE_BY_AREA = 'by-area'
export const ROLE_BY_FINDINGS = 'by-findings'
export const ROLE_RESOLVERS = [ROLE_BY_AREA, ROLE_BY_FINDINGS]

/**
 * Метки «работа уже начата». Ступень, у которой такая метка в `when`, — ступень
 * продолжения: она берёт тикет, по которому работа идёт, а не свежий из очереди.
 */
export const ACTIVE_TAGS = [
  'in-progress',
  'for-code-review',
  'ready-for-test',
  'tested',
  'test-failed',
  'ready-for-frontend',
]

/**
 * Метки, при которых ступень макета не берётся: по тикету уже шла работа.
 *
 * Это содержимое стража `mockup-stage` — прежний фильтр `mockupStage()` отсекал
 * `in-progress|for-code-review|ready-for-test|tested|merged|test-failed` и снятые с
 * конвейера тикеты (снятие приходит в план отдельным полем `dropped`).
 */
export const MOCKUP_STAGE_BLOCKED_TAGS = [
  'in-progress',
  'for-code-review',
  'ready-for-test',
  'tested',
  'test-failed',
  'merged',
]

/** Приоритет ступени: целое от 1 до 999, как в проверке веба. */
export const PRIORITY_MIN = 1
export const PRIORITY_MAX = 999

/** Порядок строк таблицы: первая ступень — самая ранняя. Шаг 60 оставляет место между. */
const PRIORITY_STEP = 60

/**
 * Одна ступень умолчаний: все ключи контракта, пустые — пустыми массивами.
 * @param {number} priority
 * @param {string} id
 * @param {string} title
 * @param {string[]} when
 * @param {object} [extra]
 * @returns {object}
 */
function step(priority, id, title, when, extra = {}) {
  return {
    id,
    title,
    kind: extra.kind || 'session',
    role: extra.role || null,
    agent: extra.agent || null,
    model: extra.model || null,
    when: [...when],
    unless: [...(extra.unless || [])],
    put: [...(extra.put || [])],
    drop: [...(extra.drop || [])],
    outcomes: (extra.outcomes || []).map((outcome) => ({
      title: outcome.title,
      put: [...outcome.put],
      drop: [...outcome.drop],
    })),
    guard: extra.guard || null,
    priority,
    enabled: true,
  }
}

/**
 * Таблица ступеней по умолчанию — сегодняшний конвейер строка в строку: порядок строк
 * таблицы §4.5 `plugins/docs/DEPARTMENT-PROCESS.md` и есть порядок `priority`.
 */
export const DEFAULT_PROCESS_STEPS = [
  step(1, 'mockup', 'Макет постановки', [PIPELINE_TAGS.mockup], {
    role: 'design',
    unless: [PIPELINE_TAGS.mockupsReady],
    put: [PIPELINE_TAGS.progress],
    guard: 'mockup-stage',
  }),
  step(61, 'route', 'Маршрут по постановке', [PIPELINE_TAGS.dev], {
    kind: 'route',
    unless: [
      PIPELINE_TAGS.progress,
      PIPELINE_TAGS.review,
      PIPELINE_TAGS.test,
      PIPELINE_TAGS.ok,
      PIPELINE_TAGS.failed,
      PIPELINE_TAGS.areaBackend,
      PIPELINE_TAGS.areaFrontend,
      PIPELINE_TAGS.areaFullstack,
    ],
    guard: 'route',
  }),
  step(121, 'handoff-frontend', 'Передача фронтенду', [PIPELINE_TAGS.test, PIPELINE_TAGS.areaFullstack], {
    kind: 'auto',
    unless: [PIPELINE_TAGS.phaseFrontend],
    put: [PIPELINE_TAGS.frontend],
    drop: [PIPELINE_TAGS.test],
  }),
  step(181, 'review', 'Код-ревью', [PIPELINE_TAGS.review], {
    role: 'code-review',
    guard: 'no-code',
    outcomes: [
      { title: 'SHIP', put: [PIPELINE_TAGS.test], drop: [] },
      { title: 'FIX', put: [PIPELINE_TAGS.dev], drop: [] },
      { title: 'BLOCKED', put: [], drop: [] },
    ],
  }),
  step(241, 'test', 'Тестирование', [PIPELINE_TAGS.test], {
    role: 'tester',
    outcomes: [
      { title: 'GREEN', put: [PIPELINE_TAGS.ok], drop: [] },
      { title: 'RED', put: [PIPELINE_TAGS.failed], drop: [] },
    ],
  }),
  step(301, 'merge', 'Слияние', [PIPELINE_TAGS.ok], {
    role: 'devops-delivery',
    guard: 'merged-already',
    outcomes: [
      { title: 'слито', put: [PIPELINE_TAGS.merged], drop: [] },
      { title: 'не слито', put: [], drop: [] },
    ],
  }),
  step(361, 'rework-test', 'Доработка после тестировщика', [PIPELINE_TAGS.failed], {
    role: ROLE_BY_FINDINGS,
    put: [PIPELINE_TAGS.progress],
    drop: [PIPELINE_TAGS.failed],
    guard: 'dispatch',
  }),
  step(421, 'dev-backend', 'Бэкенд', [PIPELINE_TAGS.dev, PIPELINE_TAGS.areaBackend], {
    role: 'dev-backend',
    unless: [
      PIPELINE_TAGS.progress,
      PIPELINE_TAGS.review,
      PIPELINE_TAGS.test,
      PIPELINE_TAGS.ok,
      PIPELINE_TAGS.failed,
    ],
    put: [PIPELINE_TAGS.progress],
    drop: [PIPELINE_TAGS.dev],
    guard: 'dispatch',
  }),
  step(481, 'dev-frontend', 'Фронтенд', [PIPELINE_TAGS.dev, PIPELINE_TAGS.areaFrontend], {
    role: 'dev-frontend',
    unless: [
      PIPELINE_TAGS.progress,
      PIPELINE_TAGS.review,
      PIPELINE_TAGS.test,
      PIPELINE_TAGS.ok,
      PIPELINE_TAGS.failed,
    ],
    put: [PIPELINE_TAGS.progress],
    drop: [PIPELINE_TAGS.dev],
    guard: 'dispatch',
  }),
  step(
    541,
    'dev-fullstack-backend',
    'Полный стек: бэкенд',
    [PIPELINE_TAGS.dev, PIPELINE_TAGS.areaFullstack],
    {
      role: 'dev-backend',
      unless: [
        PIPELINE_TAGS.progress,
        PIPELINE_TAGS.review,
        PIPELINE_TAGS.test,
        PIPELINE_TAGS.ok,
        PIPELINE_TAGS.failed,
      ],
      put: [PIPELINE_TAGS.progress],
      drop: [PIPELINE_TAGS.dev],
      guard: 'dispatch',
    },
  ),
  step(601, 'dev-fullstack-frontend', 'Полный стек: фронтенд', [PIPELINE_TAGS.frontend], {
    role: 'dev-frontend',
    unless: [
      PIPELINE_TAGS.progress,
      PIPELINE_TAGS.review,
      PIPELINE_TAGS.test,
      PIPELINE_TAGS.ok,
      PIPELINE_TAGS.failed,
    ],
    put: [PIPELINE_TAGS.progress, PIPELINE_TAGS.phaseFrontend],
    drop: [PIPELINE_TAGS.frontend],
    guard: 'dispatch',
  }),
  step(661, 'dev-fullstack-default', 'Полный стек без маршрута', [PIPELINE_TAGS.dev], {
    role: 'dev-fullstack',
    unless: [
      PIPELINE_TAGS.progress,
      PIPELINE_TAGS.review,
      PIPELINE_TAGS.test,
      PIPELINE_TAGS.ok,
      PIPELINE_TAGS.failed,
    ],
    put: [PIPELINE_TAGS.progress],
    drop: [PIPELINE_TAGS.dev],
    guard: 'dispatch',
  }),
  step(721, 'continue', 'Продолжение взятой работы', [PIPELINE_TAGS.progress], {
    role: ROLE_BY_AREA,
    guard: 'dispatch',
  }),
]

/** Документ процесса по умолчанию: новый объект на каждый вызов. */
export function defaultProcess() {
  return {
    version: PROCESS_VERSION,
    tags: [...DEFAULT_TAGS],
    steps: DEFAULT_PROCESS_STEPS.map((row) => ({
      ...row,
      when: [...row.when],
      unless: [...row.unless],
      put: [...row.put],
      drop: [...row.drop],
      outcomes: row.outcomes.map((outcome) => ({
        title: outcome.title,
        put: [...outcome.put],
        drop: [...outcome.drop],
      })),
    })),
  }
}

/** Объект, а не массив и не `null`: так же читает отдел `plugins/registry.mjs`. */
function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Строка с непустым значением после обрезки пробелов. */
function isText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** Уникальные значения в порядке появления: повторы одного имени в списке не нужны. */
function unique(list) {
  const seen = new Set()
  const result = []
  for (const value of list) {
    if (seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

/**
 * Справочник v4: массив непустых имён без повторов. Порядок — присланный.
 * @returns {string[]|null}
 */
function tagsOfV4(raw, problems) {
  if (!Array.isArray(raw)) {
    problems.push('Нужен объект процесса с полями version, tags, steps')
    return null
  }
  const names = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string') {
      problems.push('Нужен объект процесса с полями version, tags, steps')
      continue
    }
    const name = item.trim()
    if (name === '') {
      problems.push('Имя тега пустое')
      continue
    }
    if (seen.has(name)) {
      problems.push(`Имена тегов повторяются: «${name}»`)
      continue
    }
    seen.add(name)
    names.push(name)
  }
  return names
}

/**
 * Старые теги (v1–v3) в форме «имена» и карта «ключ → агент» для v2.
 * @returns {{tags: string[], keyNames: Record<string,string>, tagAgents: Record<string,string>}|null}
 */
function legacyTags(value, problems) {
  if (value.version === V1_PROCESS_VERSION) {
    if (!isObject(value.labels)) {
      problems.push('Нужен объект процесса с полями version, tags, steps')
      return null
    }
    const tags = []
    const keyNames = {}
    for (const key of LEGACY_KEYS) {
      const name = value.labels[key]
      if (!isText(name)) {
        problems.push(`Имя тега пустое`)
        continue
      }
      keyNames[key] = name.trim()
      tags.push(name.trim())
    }
    return tags.length === LEGACY_KEYS.length ? { tags, keyNames, tagAgents: {} } : null
  }

  if (!Array.isArray(value.tags)) {
    problems.push('Нужен объект процесса с полями version, tags, steps')
    return null
  }
  const byKey = new Map()
  for (const entry of value.tags) {
    if (!isObject(entry) || !isText(entry.key)) {
      problems.push('Нужен объект процесса с полями version, tags, steps')
      continue
    }
    byKey.set(entry.key.trim(), entry)
  }
  const tags = []
  const keyNames = {}
  const tagAgents = {}
  for (const key of LEGACY_KEYS) {
    const entry = byKey.get(key)
    if (!entry || !isText(entry.name)) {
      problems.push(`Имя тега пустое`)
      continue
    }
    keyNames[key] = entry.name.trim()
    tags.push(entry.name.trim())
    if (value.version === LEGACY_PROCESS_VERSION) {
      const agent = entry.agent
      if (isText(agent) && agent.trim() !== DISPATCHER_AGENT_CODE) {
        tagAgents[key] = agent.trim()
      }
    }
  }
  return tags.length === LEGACY_KEYS.length ? { tags, keyNames, tagAgents } : null
}

/** Агент ступени версии 2: первый по `when` код тега, не `dsh` и не пустой. */
function stepAgentFromTags(when, tagAgents) {
  for (const key of when) {
    const code = tagAgents[key]
    if (code) return code
  }
  return null
}

/** Приоритет: целое от 1 до 999. `true` числом не считается. */
function priorityOf(raw, stepId, problems) {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    problems.push(`Ступень «${stepId}»: приоритет — целое от 1 до 999`)
    return null
  }
  if (raw < PRIORITY_MIN || raw > PRIORITY_MAX) {
    problems.push(`Ступень «${stepId}»: приоритет — целое от 1 до 999`)
    return null
  }
  return raw
}

/**
 * Список имён ступени. Для старых документов ключи переводятся по `keyNames`.
 * @returns {string[]}
 */
function tagNamesOf(raw, stepId, keyNames, tags, problems) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    problems.push('Нужен объект процесса с полями version, tags, steps')
    return []
  }
  const names = []
  for (const value of raw) {
    if (typeof value !== 'string') {
      problems.push('Нужен объект процесса с полями version, tags, steps')
      continue
    }
    const name = keyNames === null ? value.trim() : keyNames[value]
    if (!name || !tags.includes(name)) {
      problems.push(`Неизвестный тег в ступени «${stepId}»: «${value}»`)
      continue
    }
    names.push(name)
  }
  return unique(names)
}

/** Лимиты исходов: не больше 8 на ступень, название 1..40 символов после `trim`. */
const OUTCOME_MAX = 8
const OUTCOME_TITLE_MAX_LENGTH = 40

// Символы, которыми название исхода ломает задание: управляющие (включая CR/LF), `\x7f`,
// `<>"` и всё невидимое из категории Unicode `Cf` (zero-width и прочее).
const OUTCOME_TITLE_FORBIDDEN = /[\x00-\x1f\x7f<>"]|\p{Cf}/u

function hasKey(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

/**
 * Общий с Python ключ уникальности названий: `NFKC` + `casefold`.
 *
 * В JS нет `casefold`, поэтому после `toLowerCase` повторяем его расширения, где иначе
 * вердикты сторон расходятся: `ß` → `ss`, `ς` → `σ`.
 */
function foldOutcomeTitle(title) {
  return title
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ß', 'ss')
    .replaceAll('ς', 'σ')
}

/**
 * Условные исходы ступени: `[]` или список `{title, put, drop}` в присланном порядке.
 *
 * Правила и тексты — те же, что в `app/backend/app/schemas/process.py`: отсутствие поля и
 * `null` — «исходов нет»; пропуск `title`/`put`/`drop` — не та форма объекта
 * (`OUTCOME_SHAPE_INVALID`); не-массив самих `put`/`drop` — общая неверная форма документа.
 * Название — без управляющих/невидимых (`Cf`) и `<>"`, длина по code points, уникальность
 * по общему с Python ключу `NFKC` + `casefold`.
 * @returns {Array<{title: string, put: string[], drop: string[]}>|null}
 */
function outcomesOf(raw, stepId, keyNames, tags, problems) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    problems.push(`Ступень «${stepId}»: поле outcomes — не массив исходов`)
    return null
  }
  if (raw.length > OUTCOME_MAX) {
    problems.push(`Ступень «${stepId}»: исходов больше 8`)
    return null
  }
  const outcomes = []
  const seen = new Set()
  for (const item of raw) {
    if (!isObject(item) || !hasKey(item, 'title')) {
      problems.push(`Ступень «${stepId}»: исход должен быть объектом с полями title, put, drop`)
      return null
    }
    if (typeof item.title !== 'string' || item.title.trim() === '') {
      problems.push(`Ступень «${stepId}»: у исхода пустое название`)
      return null
    }
    const title = item.title.trim()
    if (OUTCOME_TITLE_FORBIDDEN.test(title)) {
      problems.push(`Ступень «${stepId}»: название исхода содержит недопустимые символы`)
      return null
    }
    if ([...title].length > OUTCOME_TITLE_MAX_LENGTH) {
      problems.push(`Ступень «${stepId}»: название исхода длиннее 40 символов`)
      return null
    }
    const folded = foldOutcomeTitle(title)
    if (seen.has(folded)) {
      problems.push(`Ступень «${stepId}»: названия исходов повторяются: «${title}»`)
      return null
    }
    seen.add(folded)
    if (!hasKey(item, 'put') || !hasKey(item, 'drop')) {
      problems.push(`Ступень «${stepId}»: исход должен быть объектом с полями title, put, drop`)
      return null
    }
    if (!Array.isArray(item.put) || !Array.isArray(item.drop)) {
      problems.push('Нужен объект процесса с полями version, tags, steps')
      return null
    }
    const put = tagNamesOf(item.put, stepId, keyNames, tags, problems)
    const drop = tagNamesOf(item.drop, stepId, keyNames, tags, problems)
    outcomes.push({ title, put, drop })
  }
  return outcomes
}

/**
 * Проверить документ процесса и вернуть его каноническим в версии 4.
 *
 * Принимаются версии 1, 2, 3 и 4: стенды с сохранённым процессом обязаны продолжать
 * работать после выкатки. Версия 1 переводится в `tags` (`name` из `labels`), версия 2 —
 * в имена с агентом ступени из её `when`-ключей, версия 3 — в имена с агентом ступени.
 * Веб пишет только версию 4.
 *
 * `options.roles` — коды ролей, которые хост умеет поднимать (`role-permissions.mjs`),
 * плюс резолверы. Каталог необязателен: без него проверка роли не выполняется.
 *
 * @param {unknown} value документ из веба
 * @param {{roles?: string[]}} [options]
 * @returns {{document: object|null, problems: string[]}}
 */
export function validateProcess(value, options = {}) {
  const problems = []
  if (!isObject(value)) {
    return { document: null, problems: ['Нужен объект процесса с полями version, tags, steps'] }
  }
  if (
    value.version !== PROCESS_VERSION &&
    value.version !== V3_PROCESS_VERSION &&
    value.version !== LEGACY_PROCESS_VERSION &&
    value.version !== V1_PROCESS_VERSION
  ) {
    return { document: null, problems: ['Поддерживается только версия процесса 4'] }
  }
  if (!Array.isArray(value.steps)) {
    return { document: null, problems: ['Нужен объект процесса с полями version, tags, steps'] }
  }

  let tags
  let keyNames = null
  let tagAgents = {}
  if (value.version === PROCESS_VERSION) {
    const names = tagsOfV4(value.tags, problems)
    if (names === null) return { document: null, problems }
    tags = names
  } else {
    const legacy = legacyTags(value, problems)
    if (legacy === null) return { document: null, problems }
    tags = legacy.tags
    keyNames = legacy.keyNames
    tagAgents = legacy.tagAgents
  }
  if (problems.length > 0) {
    return { document: null, problems }
  }

  const roles = options.roles ? new Set([...options.roles, ...ROLE_RESOLVERS]) : null
  const seen = new Set()
  const steps = []
  for (const raw of value.steps) {
    if (!isObject(raw) || !isText(raw.id)) {
      problems.push('Нужен объект процесса с полями version, tags, steps')
      continue
    }
    const id = raw.id.trim()
    if (seen.has(id)) {
      problems.push(`Дублируется id ступени: «${id}»`)
      continue
    }
    seen.add(id)
    const role = raw.role === undefined ? null : raw.role
    if (role !== null) {
      if (typeof role !== 'string' || (roles !== null && !roles.has(role))) {
        problems.push(`Неизвестная роль у ступени «${id}»: «${role}»`)
        continue
      }
    }
    let agent
    if (value.version < V3_PROCESS_VERSION) {
      const whenKeys = Array.isArray(raw.when)
        ? raw.when.filter((key) => typeof key === 'string')
        : []
      agent = stepAgentFromTags(whenKeys, tagAgents)
    } else if (raw.agent === undefined || raw.agent === null) {
      agent = null
    } else if (typeof raw.agent !== 'string') {
      problems.push(`Агент ступени «${id}» задан не кодом`)
      continue
    } else {
      agent = raw.agent.trim() === '' ? null : raw.agent.trim()
    }
    // Модель ступени: `null` — модель по умолчанию среды агента, иначе имя записи
    // справочника (`opencode/...` или `dsh/...`). Старые версии документа поля не
    // знают — получают `null` в каноне. Существование имени и совпадение среды с
    // агентом проверяет веб при сохранении, а исполнитель — при запуске сессии.
    let model = null
    if (value.version === PROCESS_VERSION && raw.model !== undefined && raw.model !== null) {
      if (typeof raw.model !== 'string') {
        problems.push('Нужен объект процесса с полями version, tags, steps')
        continue
      }
      const trimmedModel = raw.model.trim()
      model = trimmedModel === '' ? null : trimmedModel
    }
    const guard = raw.guard === undefined ? null : raw.guard
    if (guard !== null) {
      if (typeof guard !== 'string' || !GUARD_IDS.includes(guard)) {
        problems.push(`Неизвестный страж у ступени «${id}»: «${guard}»`)
        continue
      }
    }
    const priority = priorityOf(raw.priority, id, problems)
    if (priority === null) continue
    const kind = raw.kind === undefined || raw.kind === null ? 'session' : raw.kind
    if (!STEP_KINDS.includes(kind)) {
      problems.push(`Неизвестный вид ступени у «${id}»: «${kind}»`)
      continue
    }
    const when = tagNamesOf(raw.when, id, keyNames, tags, problems)
    if (when.length === 0) {
      problems.push(`У ступени «${id}» нет входящих тегов`)
      continue
    }
    const unless = tagNamesOf(raw.unless, id, keyNames, tags, problems)
    const put = tagNamesOf(raw.put, id, keyNames, tags, problems)
    const drop = tagNamesOf(raw.drop, id, keyNames, tags, problems)
    const problemsBeforeOutcomes = problems.length
    const outcomes = outcomesOf(raw.outcomes, id, keyNames, tags, problems)
    if (outcomes === null || problems.length > problemsBeforeOutcomes) continue
    if (kind === 'route' && guard !== 'route') {
      problems.push(`Ступень «${id}»: у маршрутной ступени должен быть страж route`)
      continue
    }
    const title = isText(raw.title) ? raw.title.trim() : id
    steps.push({
      id,
      title,
      kind,
      role,
      agent,
      model,
      when,
      unless,
      put,
      drop,
      outcomes,
      guard,
      priority,
      enabled: raw.enabled !== false,
    })
  }
  if (problems.length > 0) {
    return { document: null, problems }
  }
  return { document: { version: PROCESS_VERSION, tags, steps }, problems: [] }
}

/**
 * Короткий отпечаток документа: 12 шестнадцатеричных символов.
 *
 * Считается по канону (ключи в порядке контракта, ступени в порядке документа), поэтому
 * перестановка ключей в JSON отпечаток не меняет.
 */
export function digestOf(document) {
  const canonical = {
    version: document.version,
    tags: [...(document.tags || [])],
    steps: document.steps.map((row) => [
      row.id,
      row.title,
      row.kind,
      row.role,
      row.agent === undefined ? null : row.agent,
      row.model === undefined ? null : row.model,
      row.when,
      row.unless,
      row.put,
      row.drop,
      (row.outcomes || []).map((outcome) => [outcome.title, outcome.put, outcome.drop]),
      row.guard,
      row.priority,
      row.enabled !== false,
    ]),
  }
  return crypto.createHash('sha1').update(JSON.stringify(canonical)).digest('hex').slice(0, 12)
}

/**
 * Разрешить процесс отдела: документ из реестра, иначе умолчания.
 *
 * `source: 'web'` — документ сохранён в вебе и проверку прошёл; `source: 'default'` —
 * своего процесса у отдела нет, работает таблица по умолчанию. Невалидный документ
 * процессом не становится: отдел работает на умолчаниях, а причина остаётся в `problems`.
 *
 * @param {unknown} raw отдел `process` из документа реестра
 * @param {{roles?: string[]}} [options]
 * @returns {{document: object, source: 'web'|'default', problems: string[], digest: string}}
 */
export function processOf(raw, options = {}) {
  if (raw === undefined || raw === null) {
    const document = defaultProcess()
    return { document, source: 'default', problems: [], digest: digestOf(document) }
  }
  const checked = validateProcess(raw, options)
  if (checked.document) {
    return {
      document: checked.document,
      source: 'web',
      problems: [],
      digest: digestOf(checked.document),
    }
  }
  const document = defaultProcess()
  return {
    document,
    source: 'default',
    problems: checked.problems,
    digest: digestOf(document),
  }
}

/**
 * Владелец ступени: код её агента, если агент живой, включён и не `dsh`, иначе `null`.
 *
 * @param {object} step ступень документа
 * @param {Array<{code: string, enabled?: boolean}>|undefined} liveAgents живые агенты
 * @returns {string|null}
 */
export function stepOwnerOf(step, liveAgents) {
  const code = step && typeof step.agent === 'string' ? step.agent : null
  if (!code || code === DISPATCHER_AGENT_CODE) return null
  const agent = (liveAgents || []).find((candidate) => candidate.code === code)
  if (!agent || agent.enabled === false) return null
  return code
}

/**
 * Назначение каждому агенту: `[{code, title, steps}]` по включённым живым агентам с кодом
 * не `dsh`. `steps` — все его ступени по возрастанию приоритета; выключенные тоже в списке.
 */
export function assignmentOf(document, liveAgents) {
  const steps = sortedSteps(document)
  const result = []
  for (const agent of liveAgents || []) {
    if (!agent || typeof agent.code !== 'string' || agent.code === DISPATCHER_AGENT_CODE) continue
    if (agent.enabled === false) continue
    const owned = steps
      .filter((step) => step.agent === agent.code)
      .map((step) => ({
        id: step.id,
        title: step.title,
        role: step.role,
        kind: step.kind,
        priority: step.priority,
        enabled: step.enabled !== false,
      }))
    result.push({
      code: agent.code,
      title: isText(agent.title) ? agent.title : agent.code,
      steps: owned,
    })
  }
  return result
}

/** Ступени включённого процесса по возрастанию приоритета; выключенные — в конце. */
export function sortedSteps(document) {
  return document.steps
    .map((row, index) => ({ row, index }))
    .sort((left, right) => left.row.priority - right.row.priority || left.index - right.index)
    .map((entry) => entry.row)
}

/** Все `when` стоят и ни одна `unless` не стоит. */
export function stepMatches(step, labels) {
  const present = labels instanceof Set ? labels : new Set(labels || [])
  for (const name of step.when) {
    if (!present.has(name)) return false
  }
  for (const name of step.unless) {
    if (present.has(name)) return false
  }
  return true
}

/** Ступень продолжения: работа по тикету уже начата. */
export function isActiveStep(step) {
  return step.when.some((name) => ACTIVE_TAGS.includes(name))
}

/**
 * Страж ступени как предикат по меткам: `true` — ступень для этого тикета не работает.
 *
 * Здесь только те стражи, которым не нужен ни GitHub, ни состояние диспетчера.
 *
 * @param {object} step ступень документа
 * @param {string[]|Set<string>} labels имена стоящих меток
 */
export function guardBlocks(step, labels) {
  if (step.guard !== 'mockup-stage') return false
  const present = labels instanceof Set ? labels : new Set(labels || [])
  return MOCKUP_STAGE_BLOCKED_TAGS.some((name) => present.has(name))
}

/**
 * Роль половины по стоящим именам меток — порядок прежних `findActive()`/`implementer()`.
 *
 * Передача фронтенду (`ready-for-frontend`) решает раньше маршрута `area:*`: к этому
 * моменту бэкенд-часть полного стека уже сделана, и сессия должна подняться у фронтендера.
 *
 * @param {string[]|Set<string>} names
 */
export function areaRoleOfNames(names) {
  const present = names instanceof Set ? names : new Set(names || [])
  if (present.has(PIPELINE_TAGS.frontend)) return 'dev-frontend'
  if (present.has(PIPELINE_TAGS.areaFullstack)) {
    return present.has(PIPELINE_TAGS.phaseFrontend) ? 'dev-frontend' : 'dev-backend'
  }
  if (present.has(PIPELINE_TAGS.areaFrontend)) return 'dev-frontend'
  if (present.has(PIPELINE_TAGS.areaBackend)) return 'dev-backend'
  return 'dev-fullstack'
}

/**
 * Ступень входа: тикет ждёт сессии, но работа по нему ещё не начата.
 */
export function isEntryStep(step) {
  return step.kind === 'session' && !isActiveStep(step)
}

/**
 * План по ступеням: для каждого тикета — первая подходящая ступень по приоритету.
 *
 * `items` — `[{item, labels, dropped}]`: `labels` — имена стоящих меток. `dropped` —
 * тикет снят с конвейера и в план не попадает. Возвращает массив `{step, item}` по
 * возрастанию приоритета ступени; внутри одной ступени порядок — порядок `items`.
 *
 * @param {object} document
 * @param {Array<{item: any, labels: string[]|Set<string>, dropped?: boolean}>} items
 * @param {{kinds?: string[], skip?: (step: object, item: any) => boolean}} [options]
 * @returns {Array<{step: object, item: any}>}
 */
export function planOfProcess(document, items, options = {}) {
  const kinds = options.kinds ? new Set(options.kinds) : null
  const skip = typeof options.skip === 'function' ? options.skip : null
  const steps = sortedSteps(document).filter(
    (row) => row.enabled !== false && (!kinds || kinds.has(row.kind)),
  )
  const plan = []
  for (const entry of items) {
    if (entry.dropped) continue
    const labels = entry.labels instanceof Set ? entry.labels : new Set(entry.labels || [])
    for (const row of steps) {
      if (guardBlocks(row, labels)) continue
      if (skip && skip(row, entry.item)) continue
      if (!stepMatches(row, labels)) continue
      plan.push({ step: row, item: entry.item })
      break
    }
  }
  return plan.sort((left, right) => left.step.priority - right.step.priority)
}

/** Единственное решение: ступень с наименьшим приоритетом и первый подходящий тикет. */
export function nextOfPlan(plan) {
  return plan.length > 0 ? plan[0] : null
}

/** Первая ступень продолжения из плана: активный тикет для карточки статуса. */
export function activeOfPlan(plan) {
  return plan.find((entry) => isActiveStep(entry.step)) || null
}

/** Входные метки очереди разработки: ступень с ними отвечает на `ready-for-dev`. */
const QUEUE_TAGS = [PIPELINE_TAGS.dev, PIPELINE_TAGS.frontend]

/**
 * Тикеты, ждущие сессии, но ещё не взятые: очередь разработки для карточки статуса.
 */
export function queueOfPlan(plan) {
  return plan.filter(
    (entry) => isEntryStep(entry.step) && entry.step.when.some((name) => QUEUE_TAGS.includes(name)),
  )
}

/** Шаг приоритета: экспортируется для теста, чтобы таблица не разъехалась с числами. */
export const PROCESS_PRIORITY_STEP = PRIORITY_STEP
