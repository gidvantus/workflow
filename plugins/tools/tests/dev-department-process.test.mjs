// Процесс отдела как данные: эталонная таблица ступеней, проверка документа, имена меток
// и матчер. Набор берёт **боевой** модуль `plugins/process.mjs` в любой раскладке
// (рабочая копия, пакет, старая) через `plugin-paths` — копий исходника здесь нет.
//
// Главная проверка — эталонный тест сценариев из постановки: на одних и тех же наборах
// меток таблица по умолчанию обязана давать прежние решения. Тег — имя метки GitHub,
// ступень хранит имена напрямую; несколько входящих тегов — это **И**, а не ИЛИ.
//
// Запуск: node plugins/tools/tests/dev-department-process.test.mjs
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as pluginPaths from '../plugin-paths.mjs'

const moduleFile = pluginPaths.pluginFile('process')
const proc = await import(pathToFileURL(path.resolve(moduleFile)).href)

let failures = 0
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  const shown = JSON.stringify(actual)
  console.log(
    (ok ? 'ok    ' : 'ФЕЙЛ  ') +
      name +
      ' → ' +
      shown +
      (ok ? '' : ' (ожидалось ' + JSON.stringify(expected) + ')'),
  )
}

const N = proc.PIPELINE_TAGS

/**
 * Снимок старого решения: какую ступень выбрал бы тик до перевода конвейера на данные.
 * Метки здесь уже имена, как и в живом документе v4.
 */
function legacyStep(labels, area = null) {
  const has = (name) => labels.includes(name)
  const started =
    has(N.progress) || has(N.review) || has(N.test) || has(N.ok) || has(N.failed)
  const routed = has(N.areaBackend) || has(N.areaFrontend) || has(N.areaFullstack)
  const waitingMockup = has(N.mockup) && !has(N.mockupsReady)

  if (has(N.areaFullstack) && !has(N.phaseFrontend) && has(N.test) && !has(N.review)) {
    return 'handoff-frontend'
  }
  if (has(N.ok)) return 'merge'
  if (has(N.dev) && !started && !routed && !waitingMockup && area) return 'route'
  if (has(N.frontend)) return 'dev-fullstack-frontend'
  if (has(N.review)) return 'review'
  if (has(N.test)) return 'test'
  if (has(N.failed)) return 'rework-test'
  if (has(N.progress)) return 'continue'
  if (waitingMockup && !started && !has(N.merged)) return 'mockup'
  if (has(N.dev) && !started && !waitingMockup) {
    if (has(N.areaBackend)) return 'dev-backend'
    if (has(N.areaFrontend)) return 'dev-frontend'
    if (has(N.areaFullstack)) return 'dev-fullstack-backend'
    return 'dev-fullstack-default'
  }
  return null
}

/** Решение таблицы по умолчанию для одного набора меток. */
function tableStep(labels, options = {}) {
  const area = options.area === undefined ? null : options.area
  const plan = proc.planOfProcess(proc.defaultProcess(), [{ item: 'issue', labels }], {
    skip: (step) => step.kind === 'route' && !area,
  })
  return plan.length > 0 ? plan[0].step.id : null
}

/** Роль решения таблицы: у резолвера `by-area` она выводится из имён ступени. */
function tableRole(labels) {
  const id = tableStep(labels)
  if (id === null) return null
  if (id !== 'continue') return stepOf(id).role
  return proc.areaRoleOfNames(labels)
}

/** Ступень таблицы по умолчанию по id. */
function stepOf(id) {
  return proc.defaultProcess().steps.find((row) => row.id === id)
}

console.log('=== эталонная таблица ступеней (13 строк постановки) ===')
check(
  ' id',
  proc.defaultProcess().steps.map((row) => row.id),
  [
    'mockup',
    'route',
    'handoff-frontend',
    'review',
    'test',
    'merge',
    'rework-test',
    'dev-backend',
    'dev-frontend',
    'dev-fullstack-backend',
    'dev-fullstack-frontend',
    'dev-fullstack-default',
    'continue',
  ],
)
check(
  'приоритеты — шаг 60 от 1',
  proc.defaultProcess().steps.map((row) => row.priority),
  [1, 61, 121, 181, 241, 301, 361, 421, 481, 541, 601, 661, 721],
)
check('имена тегов по умолчанию — 14', proc.DEFAULT_TAGS.length, 14)
check('у тегов нет ключей и подписей', proc.defaultProcess().tags, [...proc.DEFAULT_TAGS])
check(
  'каталог стражей',
  proc.GUARD_CATALOG.map((guard) => guard.id),
  ['route', 'mockup-stage', 'dispatch', 'no-code', 'same-head', 'checklist-gate', 'merged-already'],
)
check('ступень route — маршрутная и со стражем route', [stepOf('route').kind, stepOf('route').guard], [
  'route',
  'route',
])
check('ступень handoff-frontend — вид auto', stepOf('handoff-frontend').kind, 'auto')
check('ступень continue — резолвер by-area', stepOf('continue').role, 'by-area')
check('ступень rework-test — резолвер by-findings', stepOf('rework-test').role, 'by-findings')
check(
  'копия умолчаний не делится между вызовами',
  (() => {
    const first = proc.defaultProcess()
    first.steps[0].put.push(N.test)
    first.tags.push('чужое-имя')
    return [proc.defaultProcess().steps[0].put, proc.defaultProcess().tags.includes('чужое-имя')]
  })(),
  [[N.progress], false],
)

console.log('\n=== сценарии постановки: таблица по умолчанию даёт прежние решения ===')
const SCENARIOS = [
  ['макет поставлен', [N.mockup], 'mockup'],
  ['макет готов, задачи нет', [N.mockup, N.mockupsReady], null],
  ['свежая постановка с признаками маршрута', [N.dev], 'route', 'backend'],
  ['свежая постановка без признаков маршрута', [N.dev], 'dev-fullstack-default'],
  ['постановка с бэкендом', [N.dev, N.areaBackend], 'dev-backend'],
  ['постановка с фронтендом', [N.dev, N.areaFrontend], 'dev-frontend'],
  ['постановка с полным стеком', [N.dev, N.areaFullstack], 'dev-fullstack-backend'],
  ['передача фронтенду начата', [N.frontend, N.phaseFrontend], 'dev-fullstack-frontend'],
  ['работа взята', [N.progress], 'continue'],
  ['на код-ревью', [N.review], 'review'],
  ['на тестировании', [N.test], 'test'],
  ['тест полного стека на бэкенде', [N.test, N.areaFullstack], 'handoff-frontend'],
  ['тесты прошли', [N.ok], 'merge'],
  ['тестировщик вернул', [N.failed], 'rework-test'],
  ['меток нет', [], null],
]
for (const [name, labels, expectedId, area = null] of SCENARIOS) {
  check(name + ' — старый код', legacyStep(labels, area), expectedId)
  check(name + ' — таблица', tableStep(labels, { area }), expectedId)
}

console.log('\n=== несколько входящих тегов — это И, а не ИЛИ ===')
// `dev-backend` — только при `ready-for-dev` и `area:backend`. Один `ready-for-dev`
// означает «любой разработчик», один `area:backend` — ещё не взятую задачу.
check(
  'dev-backend — оба тега',
  proc.stepMatches(stepOf('dev-backend'), [N.dev, N.areaBackend]),
  true,
)
check('dev-backend — только ready-for-dev', proc.stepMatches(stepOf('dev-backend'), [N.dev]), false)
check(
  'dev-backend — только area:backend',
  proc.stepMatches(stepOf('dev-backend'), [N.areaBackend]),
  false,
)
check(
  'dev-backend — ready-for-dev и чужая половина',
  proc.stepMatches(stepOf('dev-backend'), [N.dev, N.areaFrontend]),
  false,
)
check(
  'dev-frontend — оба тега',
  proc.stepMatches(stepOf('dev-frontend'), [N.dev, N.areaFrontend]),
  true,
)
check('dev-frontend — только ready-for-dev', proc.stepMatches(stepOf('dev-frontend'), [N.dev]), false)
check('test — достаточно одного ready-for-test', proc.stepMatches(stepOf('test'), [N.test]), true)
check(
  'test — лишние метки не мешают',
  proc.stepMatches(stepOf('test'), [N.test, N.areaBackend, N.progress]),
  true,
)
check(
  'test — без in-progress, если он в unless',
  proc.stepMatches(stepOf('test'), [N.test, N.areaBackend]),
  true,
)
check(
  'handoff-frontend — нужны ready-for-test и area:fullstack',
  [
    proc.stepMatches(stepOf('handoff-frontend'), [N.test]),
    proc.stepMatches(stepOf('handoff-frontend'), [N.areaFullstack]),
    proc.stepMatches(stepOf('handoff-frontend'), [N.test, N.areaFullstack]),
  ],
  [false, false, true],
)

console.log('\n=== макет не перебивает начатую работу (страж mockup-stage) ===')
check('макет и ревью вместе — старый код', legacyStep([N.mockup, N.review]), 'review')
check('макет и ревью вместе — таблица', tableStep([N.mockup, N.review]), 'review')
check('макет и работа вместе', [legacyStep([N.mockup, N.progress]), tableStep([N.mockup, N.progress])], [
  'continue',
  'continue',
])
check('макет и тест вместе', tableStep([N.mockup, N.test]), 'test')
check('страж берёт начатую работу', proc.guardBlocks(stepOf('mockup'), [N.mockup, N.test]), true)
check('страж не берёт чистую постановку', proc.guardBlocks(stepOf('mockup'), [N.mockup]), false)
check('страж чужой ступени молчит', proc.guardBlocks(stepOf('review'), [N.review, N.test]), false)

console.log('\n=== окно смены гасит каждую ступень входа ===')
check('ступень макета — ступень входа', proc.isEntryStep(stepOf('mockup')), true)
check('выдача разработчику — ступень входа', proc.isEntryStep(stepOf('dev-backend')), true)
check(
  'начатая работа — не ступень входа',
  [proc.isEntryStep(stepOf('review')), proc.isEntryStep(stepOf('continue'))],
  [false, false],
)
check('маршрутная ступень — не ступень входа', proc.isEntryStep(stepOf('route')), false)
check('передача половины — не ступень входа', proc.isEntryStep(stepOf('handoff-frontend')), false)
const windowPlan = proc.planOfProcess(proc.defaultProcess(), [
  { item: 'mockup-1', labels: [N.mockup] },
  { item: 'dev-1', labels: [N.dev, N.areaBackend] },
])
check(
  'очередь разработки по-прежнему не берёт макет',
  proc.queueOfPlan(windowPlan).map((entry) => entry.item),
  ['dev-1'],
)
const mixedItems = [
  { item: 'review-1', labels: [N.review] },
  { item: 'mockup-1', labels: [N.mockup] },
]
check(
  'первая ступень смешанного плана — макет',
  proc.nextOfPlan(proc.planOfProcess(proc.defaultProcess(), mixedItems)).step.id,
  'mockup',
)
const startedPlan = proc.planOfProcess(proc.defaultProcess(), mixedItems, {
  skip: (step) => proc.isEntryStep(step),
})
check('без входных ступеней решается начатое ревью', proc.nextOfPlan(startedPlan).step.id, 'review')
check('и решается по своему тикету', proc.nextOfPlan(startedPlan).item, 'review-1')

console.log('\n=== половина работы в доработке (by-area) ===')
check(
  'передача фронтенду сильнее маршрута',
  proc.areaRoleOfNames([N.frontend, N.progress, N.areaFullstack]),
  'dev-frontend',
)
check('полный стек до передачи — бэкенд', proc.areaRoleOfNames([N.areaFullstack, N.progress]), 'dev-backend')
check(
  'вторая половина полного стека — фронтенд',
  proc.areaRoleOfNames([N.areaFullstack, N.frontend, N.phaseFrontend]),
  'dev-frontend',
)
check('только бэкенд', proc.areaRoleOfNames([N.areaBackend, N.progress]), 'dev-backend')
check('только фронтенд', proc.areaRoleOfNames([N.areaFrontend, N.progress]), 'dev-frontend')
check('без маршрута — полный стек', proc.areaRoleOfNames([N.progress]), 'dev-fullstack')
check(
  'решение таблицы по начатой работе совпадает с прежним',
  tableRole([N.progress, N.frontend, N.areaFullstack]),
  'dev-frontend',
)

console.log('\n=== переходы меток из строк таблицы ===')
check('макет ставит работу', stepOf('mockup').put, [N.progress])
check('передача фронтенду ставит фронт и снимает тест', [
  stepOf('handoff-frontend').put,
  stepOf('handoff-frontend').drop,
], [[N.frontend], [N.test]])
check('выдача снимает ready-for-dev', stepOf('dev-backend').drop, [N.dev])
check('доработка ставит работу и снимает провал', [
  stepOf('rework-test').put,
  stepOf('rework-test').drop,
], [[N.progress], [N.failed]])
check('продолжение ничего не ставит', [stepOf('continue').put, stepOf('continue').drop], [[], []])

console.log('\n=== разбор меток ступени ===')
check('все when стоят', proc.stepMatches(stepOf('review'), [N.review]), true)
check('нет входящей метки', proc.stepMatches(stepOf('review'), [N.test]), false)
check('unless мешает', proc.stepMatches(stepOf('dev-backend'), [N.dev, N.areaBackend, N.progress]), false)
check('пустой набор меток', proc.stepMatches(stepOf('review'), []), false)

console.log('\n=== порядок ступеней ===')
const unsorted = proc.defaultProcess()
unsorted.steps.reverse()
check(
  'матичер идёт по приоритету, а не по месту в массиве',
  proc
    .planOfProcess(unsorted, [
      { item: 'a', labels: [N.mockup] },
      { item: 'b', labels: [N.ok] },
    ])
    .map((entry) => entry.item),
  ['a', 'b'],
)
const withInsert = proc.defaultProcess()
withInsert.steps.push({
  id: 'между',
  title: 'Ступень между',
  kind: 'session',
  role: 'analyst',
  when: [N.progress],
  unless: [N.review, N.test, N.ok, N.failed],
  put: [],
  drop: [],
  guard: 'dispatch',
  priority: 91,
  enabled: true,
})
check(
  'вставленная ступень приоритетом 91 перекрывает продолжение',
  proc.planOfProcess(withInsert, [{ item: 'a', labels: [N.progress] }])[0].step.id,
  'между',
)
const disabled = proc.defaultProcess()
disabled.steps.find((row) => row.id === 'test').enabled = false
check(
  'выключенная ступень пропускается',
  proc.planOfProcess(disabled, [{ item: 'a', labels: [N.test] }])[0]?.step.id,
  undefined,
)
check(
  'вне смены исполняется только маршрутная ступень',
  proc
    .planOfProcess(
      proc.defaultProcess(),
      [
        { item: 'a', labels: [N.dev] },
        { item: 'b', labels: [N.review] },
      ],
      { kinds: ['route'] },
    )
    .map((entry) => entry.step.id),
  ['route'],
)
check(
  'снятый тикет в план не попадает',
  proc.planOfProcess(proc.defaultProcess(), [{ item: 'a', labels: [N.dev], dropped: true }]),
  [],
)

console.log('\n=== активный тикет и очередь для статуса ===')
const statusPlan = proc.planOfProcess(proc.defaultProcess(), [
  { item: 'review-1', labels: [N.dev, N.areaBackend] },
  { item: 'review-2', labels: [N.review] },
])
check('активная ступень — самая ранняя из начатых', proc.activeOfPlan(statusPlan)?.item, 'review-2')
check('очередь — тикеты, ждущие сессии', proc.queueOfPlan(statusPlan).map((entry) => entry.item), ['review-1'])
check('решение — первая ступень плана', proc.nextOfPlan(statusPlan).item, 'review-2')

console.log('\n=== разрешение процесса отдела ===')
const none = proc.processOf(undefined)
check('своего процесса нет — умолчания', [none.source, none.problems], ['default', []])
check('отпечаток умолчаний', none.digest.length, 12)
const saved = proc.processOf(proc.defaultProcess())
check('сохранённый документ — источник web', saved.source, 'web')
const renamed = proc.defaultProcess()
renamed.tags.push('qa-ready')
const renamedProcess = proc.processOf(renamed)
check('отпечаток меняется от нового имени в справочнике', renamedProcess.digest !== saved.digest, true)
const broken = proc.processOf({
  version: 4,
  tags: ['ready-for-dev'],
  steps: [{ id: 'x', title: 'X', kind: 'session', when: ['nope'], priority: 1 }],
})
check('битый документ процессом не становится', broken.source, 'default')
check('причина названа', broken.problems.length > 0, true)
check('служебный документ не прошёл проверку', proc.validateProcess({ version: 7 }).document, null)
// Нечитаемый v3 реестр отдаёт исходным (а не `null`), чтобы причина была слышна.
const brokenV3 = proc.processOf({ version: 3, tags: [], steps: [] })
check('нечитаемый v3 — отдел на умолчаниях', brokenV3.source, 'default')
check('нечитаемый v3 — проблема названа', brokenV3.problems.length > 0, true)

console.log('\n=== версия 1 читается и переводится в имена ===')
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
const DEFAULT_NAMES = Object.fromEntries(LEGACY_KEYS.map((key, index) => [key, proc.DEFAULT_TAGS[index]]))
// Нестандартные имена старого стенда: конвертер обязан брать их из `tags[key].name`,
// а не из зашитой таблицы умолчаний.
const LEGACY_NAMES = Object.fromEntries(
  LEGACY_KEYS.map((key) => {
    const renamed = {
      mockup: 'needs-design',
      mockupsReady: 'design-ready',
      progress: 'in-work',
      dev: 'ready-for-develop',
      frontend: 'ready-for-frontend-me',
      phaseFrontend: 'phase:frontend-me',
      review: 'review-me',
      test: 'test-me',
      ok: 'accepted',
      failed: 'rework-me',
      merged: 'shipped',
      areaBackend: 'area:backend-me',
      areaFrontend: 'area:frontend-me',
      areaFullstack: 'area:fullstack-me',
    }
    return [key, renamed[key]]
  }),
)
// Ступени в фикстурах строятся из умолчаний, поэтому имена → ключи идут по умолчаниям.
const LEGACY_BY_NAME = Object.fromEntries(Object.entries(DEFAULT_NAMES).map(([key, name]) => [name, key]))
/** Исходы умолчаний переводятся в старые ключи так же, как `put`/`drop` ступени. */
const legacyOutcomes = (outcomes) =>
  outcomes.map((outcome) => ({
    title: outcome.title,
    put: outcome.put.map((name) => LEGACY_BY_NAME[name]),
    drop: outcome.drop.map((name) => LEGACY_BY_NAME[name]),
  }))
const v1 = {
  version: 1,
  labels: { ...LEGACY_NAMES },
  steps: proc.defaultProcess().steps.map((step) => {
    const out = { ...step }
    for (const field of ['when', 'unless', 'put', 'drop']) {
      out[field] = step[field].map((name) => LEGACY_BY_NAME[name])
    }
    out.outcomes = legacyOutcomes(step.outcomes)
    delete out.agent
    return out
  }),
}
const legacyProcess = proc.processOf(v1)
check('старый документ — источник web', legacyProcess.source, 'web')
check('версия внутренней формы — 4', legacyProcess.document.version, 4)
check('теги версии 1 — имена из labels', legacyProcess.document.tags, Object.values(LEGACY_NAMES))
check('ступень версии 1 остаётся за диспетчером', legacyProcess.document.steps.find((row) => row.id === 'review').agent, null)
check(
  'ступени версии 1 читаются по именам',
  legacyProcess.document.steps.find((row) => row.id === 'review').when,
  [LEGACY_NAMES.review],
)

console.log('\n=== версия 2: агент на теге переезжает на ступень ===')
const v2 = {
  version: 2,
  tags: LEGACY_KEYS.map((key) => ({
    key,
    name: LEGACY_NAMES[key],
    title: key,
    agent: key === 'review' ? 'opencode' : null,
  })),
  steps: proc.defaultProcess().steps.map((step) => {
    const out = { ...step }
    for (const field of ['when', 'unless', 'put', 'drop']) {
      out[field] = step[field].map((name) => LEGACY_BY_NAME[name])
    }
    out.outcomes = legacyOutcomes(step.outcomes)
    delete out.agent
    return out
  }),
}
const converted = proc.processOf(v2)
check('v2 — источник web', converted.source, 'web')
check('v2 → v4: версия документа', converted.document.version, 4)
check(
  'v2 → v4: агент ступени выведен из входящего тега',
  converted.document.steps.find((row) => row.id === 'review').agent,
  'opencode',
)
check('v2 → v4: теги — имена', converted.document.tags, Object.values(LEGACY_NAMES))
check(
  'v2 → v4: имена доехали до when',
  [
    converted.document.steps.find((row) => row.id === 'review').when,
    converted.document.steps.find((row) => row.id === 'dev-backend').when,
  ],
  [[LEGACY_NAMES.review], [LEGACY_NAMES.dev, LEGACY_NAMES.areaBackend]],
)
check(
  'v2 → v4: чужая ступень остаётся за диспетчером',
  converted.document.steps.find((row) => row.id === 'test').agent,
  null,
)

console.log('\n=== версия 3: ключи заменяются именами, агент ступени сохраняется ===')
const v3 = {
  version: 3,
  tags: LEGACY_KEYS.map((key) => ({ key, name: LEGACY_NAMES[key], title: key })),
  steps: proc.defaultProcess().steps.map((step) => ({
    ...step,
    agent: step.id === 'review' ? 'opencode' : null,
    when: step.when.map((name) => LEGACY_BY_NAME[name]),
    unless: step.unless.map((name) => LEGACY_BY_NAME[name]),
    put: step.put.map((name) => LEGACY_BY_NAME[name]),
    drop: step.drop.map((name) => LEGACY_BY_NAME[name]),
    outcomes: legacyOutcomes(step.outcomes),
  })),
}
const fromV3 = proc.processOf(v3)
check('v3 → v4: версия', fromV3.document.version, 4)
check('v3 → v4: имена тегов', fromV3.document.tags, Object.values(LEGACY_NAMES))
check('v3 → v4: агент ступени на месте', fromV3.document.steps.find((row) => row.id === 'review').agent, 'opencode')
check('v3 → v4: ключей в ступени нет', fromV3.document.steps.find((row) => row.id === 'review').when, [LEGACY_NAMES.review])
check(
  'v3 → v4: нестандартное имя из tags доехало до ступени',
  fromV3.document.steps.find((row) => row.id === 'dev-backend').when,
  [LEGACY_NAMES.dev, LEGACY_NAMES.areaBackend],
)

console.log('\n=== версия 3 с именами по умолчанию читается как v4 ===')
const v3Defaults = {
  version: 3,
  tags: LEGACY_KEYS.map((key) => ({ key, name: DEFAULT_NAMES[key], title: key })),
  steps: proc.defaultProcess().steps.map((step) => ({
    ...step,
    when: step.when.map((name) => LEGACY_BY_NAME[name]),
    unless: step.unless.map((name) => LEGACY_BY_NAME[name]),
    put: step.put.map((name) => LEGACY_BY_NAME[name]),
    drop: step.drop.map((name) => LEGACY_BY_NAME[name]),
    outcomes: legacyOutcomes(step.outcomes),
  })),
}
const fromV3Defaults = proc.processOf(v3Defaults)
check('v3 по умолчанию → имена тегов', fromV3Defaults.document.tags, [...proc.DEFAULT_TAGS])
check('v3 по умолчанию → те же ступени, что v4', fromV3Defaults.document.steps, proc.defaultProcess().steps)

console.log('\n=== отказы справочника: имя ступени обязано быть в tags ===')
const unknown = proc.defaultProcess()
unknown.steps.find((row) => row.id === 'review').when = ['нет-такого']
check('неизвестный тег ступени — документ не принят', proc.validateProcess(unknown).document, null)
check(
  'текст отказа называет ступень и тег',
  proc.validateProcess(unknown).problems.includes('Неизвестный тег в ступени «review»: «нет-такого»'),
  true,
)
const emptyTag = proc.defaultProcess()
emptyTag.tags.push('')
check('пустое имя тега — документ не принят', proc.validateProcess(emptyTag).document, null)
const duplicateTag = proc.defaultProcess()
duplicateTag.tags.push(N.review)
check('повтор имени тега — документ не принят', proc.validateProcess(duplicateTag).document, null)
const unusedTag = proc.defaultProcess()
unusedTag.tags.push('qa-ready')
check('неиспользуемое имя в tags допустимо', proc.validateProcess(unusedTag).document.tags.includes('qa-ready'), true)

console.log('\n=== владение ступенью по полю agent ===')
const agents = [
  { code: 'dsh', title: 'Диспетчер', enabled: true },
  { code: 'opencode', title: 'OpenCode', enabled: true },
  { code: 'verify-ci', title: 'Verify CI', enabled: true },
  { code: 'off', title: 'Выключенный', enabled: false },
]
const owned = proc.defaultProcess()
owned.steps.find((row) => row.id === 'review').agent = 'opencode'
const ownedProcess = proc.processOf(owned)
const reviewStep = ownedProcess.document.steps.find((row) => row.id === 'review')
check('живой включённый агент — владелец ступени', proc.stepOwnerOf(reviewStep, agents), 'opencode')
check('dsh владельцем не считается', proc.stepOwnerOf({ ...reviewStep, agent: 'dsh' }, agents), null)
check('выключенный агент владельцем не считается', proc.stepOwnerOf({ ...reviewStep, agent: 'off' }, agents), null)
check('ступень без агента у диспетчера', proc.stepOwnerOf(stepOf('review'), agents), null)
check('неизвестный агент владельцем не считается', proc.stepOwnerOf({ ...reviewStep, agent: 'нет-такого' }, agents), null)
check(
  'отданная ступень не попадает в план',
  proc.planOfProcess(
    ownedProcess.document,
    [{ item: 'a', labels: [N.review] }],
    { skip: (step) => proc.stepOwnerOf(step, agents) !== null },
  ),
  [],
)
check(
  'назначение называет по каждому агенту его ступени',
  proc.assignmentOf(ownedProcess.document, agents),
  [
    {
      code: 'opencode',
      title: 'OpenCode',
      steps: [{ id: 'review', title: 'Код-ревью', role: 'code-review', kind: 'session', priority: 181, enabled: true }],
    },
    { code: 'verify-ci', title: 'Verify CI', steps: [] },
  ],
)
check(
  'выключенный агент в назначение не попадает',
  proc.assignmentOf(ownedProcess.document, agents).map((entry) => entry.code),
  ['opencode', 'verify-ci'],
)

const HOST_ROLES = [
  'design',
  'code-review',
  'tester',
  'devops-delivery',
  'dev-backend',
  'dev-frontend',
  'dev-fullstack',
]
const withRole = proc.defaultProcess()
withRole.steps[0].role = 'нет-такой'
check(
  'роль вне каталога хоста — проблема, а не тихая замена',
  proc.processOf(withRole, { roles: HOST_ROLES }).problems.length > 0,
  true,
)
check(
  'роль из каталога хоста проходит',
  proc.processOf(withRole, { roles: [...HOST_ROLES, 'нет-такой'] }).source,
  'web',
)

console.log('\n=== условные исходы ступени ===')
const reviewOutcomes = stepOf('review').outcomes
check('умолчания review: три исхода', reviewOutcomes.map((outcome) => outcome.title), ['SHIP', 'FIX', 'BLOCKED'])
check('умолчания review: SHIP ставит ready-for-test', reviewOutcomes[0], {
  title: 'SHIP',
  put: [N.test],
  drop: [],
})
check('умолчания review: FIX возвращает к разработке', reviewOutcomes[1], {
  title: 'FIX',
  put: [N.dev],
  drop: [],
})
check('умолчания review: BLOCKED ничего не меняет', reviewOutcomes[2], {
  title: 'BLOCKED',
  put: [],
  drop: [],
})
check(
  'умолчания test: GREEN/RED',
  stepOf('test').outcomes.map((outcome) => [outcome.title, outcome.put, outcome.drop]),
  [
    ['GREEN', [N.ok], []],
    ['RED', [N.failed], []],
  ],
)
check(
  'умолчания merge: слито/не слито',
  stepOf('merge').outcomes.map((outcome) => [outcome.title, outcome.put, outcome.drop]),
  [
    ['слито', [N.merged], []],
    ['не слито', [], []],
  ],
)
check(
  'умолчания остальных ступеней: исходов нет',
  proc
    .defaultProcess()
    .steps.filter((row) => !['review', 'test', 'merge'].includes(row.id))
    .every((row) => Array.isArray(row.outcomes) && row.outcomes.length === 0),
  true,
)

const copyA = proc.defaultProcess()
copyA.steps.find((row) => row.id === 'review').outcomes[0].put.push('qa-ready')
check(
  'глубокая копия умолчаний: правка исхода не течёт в образец',
  stepOf('review').outcomes[0].put,
  [N.test],
)

const withOutcomes = proc.defaultProcess()
withOutcomes.steps.find((row) => row.id === 'review').outcomes = [
  { title: 'SHIP', put: [N.test], drop: [N.review] },
  { title: 'FIX', put: [N.dev], drop: [] },
]
const acceptedOutcomes = proc.validateProcess(withOutcomes)
check('документ с исходами принят', acceptedOutcomes.problems, [])
check(
  'исходы канонизированы и сохранены в присланном порядке',
  acceptedOutcomes.document.steps.find((row) => row.id === 'review').outcomes,
  [
    { title: 'SHIP', put: [N.test], drop: [N.review] },
    { title: 'FIX', put: [N.dev], drop: [] },
  ],
)

const extraOutcomeKeys = proc.defaultProcess()
extraOutcomeKeys.steps.find((row) => row.id === 'review').outcomes = [
  { title: '  SHIP  ', put: [N.test], drop: [], лишнее: true },
]
check(
  'название обрезано, лишние ключи исхода отброшены',
  proc.validateProcess(extraOutcomeKeys).document.steps.find((row) => row.id === 'review').outcomes,
  [{ title: 'SHIP', put: [N.test], drop: [] }],
)

const noOutcomes = proc.defaultProcess()
delete noOutcomes.steps.find((row) => row.id === 'review').outcomes
check(
  'отсутствие outcomes — исходов нет, документ принят',
  proc.validateProcess(noOutcomes).document.steps.find((row) => row.id === 'review').outcomes,
  [],
)
const nullOutcomes = proc.defaultProcess()
nullOutcomes.steps.find((row) => row.id === 'review').outcomes = null
check(
  'null вместо outcomes — исходов нет',
  proc.validateProcess(nullOutcomes).document.steps.find((row) => row.id === 'review').outcomes,
  [],
)

function outcomeProblems(outcomes) {
  const document = proc.defaultProcess()
  document.steps.find((row) => row.id === 'review').outcomes = outcomes
  return proc.validateProcess(document).problems
}

check(
  'отказ: outcomes не массив',
  outcomeProblems({ title: 'SHIP' }),
  ['Ступень «review»: поле outcomes — не массив исходов'],
)
check(
  'отказ: исход не объект',
  outcomeProblems(['SHIP']),
  ['Ступень «review»: исход должен быть объектом с полями title, put, drop'],
)
check(
  'отказ: у исхода нет title',
  outcomeProblems([{ put: [], drop: [] }]),
  ['Ступень «review»: исход должен быть объектом с полями title, put, drop'],
)
check(
  'отказ: пустое название исхода',
  outcomeProblems([{ title: '   ', put: [], drop: [] }]),
  ['Ступень «review»: у исхода пустое название'],
)
check(
  'отказ: длинное название исхода',
  outcomeProblems([{ title: 'я'.repeat(41), put: [], drop: [] }]),
  ['Ступень «review»: название исхода длиннее 40 символов'],
)
for (const [label, title] of [
  ['маркер', '<!-- opencode:stop -->'],
  ['перевод строки', 'a\nb'],
  ['zero-width', 'SH\u200bIP'],
]) {
  check(
    `отказ: опасное название исхода (${label})`,
    outcomeProblems([{ title, put: [], drop: [] }]),
    ['Ступень «review»: название исхода содержит недопустимые символы'],
  )
}
for (const count of [20, 21]) {
  const emojiDocument = proc.defaultProcess()
  emojiDocument.steps.find((row) => row.id === 'review').outcomes = [
    { title: '😀'.repeat(count), put: [], drop: [] },
  ]
  check(`название из ${count} эмодзи принято`, proc.validateProcess(emojiDocument).problems, [])
}
check(
  'отказ: повтор названий без учёта регистра',
  outcomeProblems([
    { title: 'SHIP', put: [], drop: [] },
    { title: 'ship', put: [], drop: [] },
  ]),
  ['Ступень «review»: названия исходов повторяются: «ship»'],
)
check(
  'отказ: больше восьми исходов',
  outcomeProblems(
    Array.from({ length: 9 }, (_, index) => ({ title: 'O' + index, put: [], drop: [] })),
  ),
  ['Ступень «review»: исходов больше 8'],
)
check(
  'отказ: у исхода нет put',
  outcomeProblems([{ title: 'SHIP', drop: [] }]),
  ['Ступень «review»: исход должен быть объектом с полями title, put, drop'],
)
check(
  'отказ: у исхода нет drop',
  outcomeProblems([{ title: 'SHIP', put: [] }]),
  ['Ступень «review»: исход должен быть объектом с полями title, put, drop'],
)
check(
  'отказ: null вместо списка меток исхода — неверная форма',
  outcomeProblems([{ title: 'SHIP', put: null, drop: [] }]),
  ['Нужен объект процесса с полями version, tags, steps'],
)
check(
  'отказ: строка вместо списка меток исхода — неверная форма',
  outcomeProblems([{ title: 'SHIP', put: N.test, drop: [] }]),
  ['Нужен объект процесса с полями version, tags, steps'],
)
check(
  'отказ: неизвестный тег в исходе',
  outcomeProblems([{ title: 'SHIP', put: ['нет-такого'], drop: [] }]),
  ['Неизвестный тег в ступени «review»: «нет-такого»'],
)

const digestBase = proc.digestOf(proc.defaultProcess())
const digestEdited = proc.defaultProcess()
digestEdited.steps.find((row) => row.id === 'review').outcomes[0].put = [N.dev]
check('отпечаток меняется при правке исхода', proc.digestOf(digestEdited) !== digestBase, true)

console.log('\n=== модель ступени в каноне и дайджесте ===')
const withModel = proc.defaultProcess()
withModel.steps.find((row) => row.id === 'review').model = 'dsh/anthropic/claude'
const checkedModel = proc.validateProcess(withModel)
check('model ступени сохраняется в каноне', checkedModel.document && checkedModel.document.steps.find((row) => row.id === 'review').model, 'dsh/anthropic/claude')
check('model ступени меняет отпечаток', proc.digestOf(withModel) !== digestBase, true)
check('model null у умолчаний', proc.defaultProcess().steps.every((row) => row.model === null), true)
const oldWithoutModel = proc.defaultProcess()
for (const step of oldWithoutModel.steps) delete step.model
const checkedOld = proc.validateProcess(oldWithoutModel)
check('старый документ без model получает null', checkedOld.document && checkedOld.document.steps.every((row) => row.model === null), true)
const badModel = proc.defaultProcess()
badModel.steps[0].model = 42
check('model не строка — отказ формы', proc.validateProcess(badModel).document, null)
check('конверсия v3 даёт model null', fromV3.document.steps.every((row) => row.model === null), true)
const reorderedDocument = proc.defaultProcess()
reorderedDocument.steps = reorderedDocument.steps.map((row) => ({
  enabled: row.enabled,
  priority: row.priority,
  guard: row.guard,
  outcomes: row.outcomes.map((outcome) => ({ drop: outcome.drop, put: outcome.put, title: outcome.title })),
  drop: row.drop,
  put: row.put,
  unless: row.unless,
  when: row.when,
  agent: row.agent,
  role: row.role,
  kind: row.kind,
  title: row.title,
  id: row.id,
}))
check('отпечаток не зависит от порядка ключей JSON', proc.digestOf(reorderedDocument), digestBase)

console.log('\n=== две копии умолчаний совпадают ===')
const { spawnSync } = await import('node:child_process')
const backendDir = path.resolve(path.dirname(path.resolve(moduleFile)), '..', 'app', 'backend')
const pythonArgs = [
  '-c',
  'import json; from app.process_defaults import default_process; print(json.dumps(default_process(), ensure_ascii=False))',
]
const pythonOptions = {
  cwd: backendDir,
  encoding: 'utf8',
  env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
}
let pythonBin = 'python'
let pythonDefaults = spawnSync(pythonBin, pythonArgs, pythonOptions)
if (pythonDefaults.error && pythonDefaults.error.code === 'ENOENT') {
  pythonBin = 'py'
  pythonDefaults = spawnSync(pythonBin, pythonArgs, pythonOptions)
}
check('Python-копия умолчаний читается', pythonDefaults.status, 0)
function sortedDeep(value) {
  if (Array.isArray(value)) return value.map(sortedDeep)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortedDeep(value[key])]),
    )
  }
  return value
}
const pythonDocument = pythonDefaults.status === 0 ? JSON.parse(pythonDefaults.stdout) : null
check(
  'Python-умолчания: у каждой ступени model = null',
  pythonDocument && pythonDocument.steps.map((step) => step.model),
  pythonDocument && pythonDocument.steps.map(() => null),
)
check(
  'JS и Python умолчания совпадают',
  sortedDeep(proc.defaultProcess()),
  sortedDeep(pythonDocument),
)

console.log('\n=== паритет валидации названий исхода с Python ===')
// Общие с backend-тестом фикстуры и ожидания. Backend проверяет те же случаи в
// `test_outcome_title_length_counts_code_points` и
// `test_rejects_outcome_titles_equal_after_nfkc_casefold`; расхождение любой стороны
// с этим ожиданием роняет её собственный тест.
const PARITY = [
  { name: '21 эмодзи', titles: ['😀'.repeat(21)], expected: 'ok' },
  { name: '20 эмодзи', titles: ['😀'.repeat(20)], expected: 'ok' },
  { name: 'Straße/STRASSE', titles: ['Straße', 'STRASSE'], expected: 'duplicate' },
  { name: 'İ/i + точка', titles: ['İ', 'i\u0307'], expected: 'duplicate' },
  { name: 'zero-width', titles: ['SH\u200bIP'], expected: 'invalid' },
  { name: 'лигатура ﬀ/ff', titles: ['ﬀ', 'ff'], expected: 'duplicate' },
]
function outcomeDocument(titles) {
  return {
    version: 4,
    tags: ['ready-for-dev'],
    steps: [
      {
        id: 's',
        title: 'Ступень',
        kind: 'session',
        role: null,
        agent: null,
        when: ['ready-for-dev'],
        unless: [],
        put: [],
        drop: [],
        outcomes: titles.map((title) => ({ title, put: [], drop: [] })),
        guard: null,
        priority: 1,
        enabled: true,
      },
    ],
  }
}
PARITY.forEach((fixture) => {
  const problems = proc.validateProcess(outcomeDocument(fixture.titles)).problems
  const verdict =
    problems.length === 0
      ? 'ok'
      : problems[0].includes('недопустимые символы')
        ? 'invalid'
        : problems[0].includes('повторяются')
          ? 'duplicate'
          : 'other:' + problems[0]
  check(`паритет названий: ${fixture.name}`, verdict, fixture.expected)
})

console.log(failures === 0 ? '\nВСЕ ПРОВЕРКИ ПРОШЛИ' : '\nПРОВАЛО: ' + failures)
process.exit(failures === 0 ? 0 : 1)
