#!/usr/bin/env node
// Поллер отдела разработки: один тик — обойти репозитории из реестра проектов
// OpenCode и отдать готовые задачи ролям.
//
// Источник кода и логики — репозиторий Workflow, каталог `opencode/`.
// Рабочая копия для запуска — `<config>/workflow/opencode/poller.mjs`, её
// раскладывает `node opencode/deploy.mjs`. Руками рабочую копию не правят.
//
// Что читает:
//   `<config>/projects.json` — кеш реестра (v2), который обновляет
//   `opencode/sync.mjs` из веба. Задачи в реестре не хранятся: очередь — GitHub,
//   состояние — метки issue, а `repo` отдела — ссылка на репозиторий.
//
// Что делает за тик:
//   1. берёт каждый отдел реестра, который включён, содержит `repo` и `workspace`
//      и не делит репозиторий/каталог с отделом, стоящим раньше в документе;
//   2. берёт ступени процесса отдела (`process.steps`), закреплённые за
//      OpenCode (`agent: "opencode"`, `enabled: true`). Если таких ступеней нет —
//      репозиторий не опрашивается: поллер работает только там, где его выбрали;
//   3. если сейчас не рабочее окно отдела (`windows`), проект пропускается;
//   4. GET /repos/{repo}/issues?state=open и выбирает кандидата по входящим
//      меткам закреплённых ступеней (`when`/`unless`, имена — из `process.tags`);
//   5. читает комментарии и считает возвраты по вердиктам ролей;
//   6. создаёт дочернюю сессию диспетчера проекта с ролью ступени: описание
//      агента берётся из `<config>/agents/<role>.md`, а скиллы, которые агент
//      разрешает и которые лежат в `<config>/skills/`, прикрепляются к первому
//      сообщению. Если лимит возвратов исчерпан — снимает метки и зовёт человека
//      комментарием.
//
// Запуск:
//   node poller.mjs                    # один тик
//   node poller.mjs --dry-run          # показать, что взял бы, ничего не делая
//   node poller.mjs --watch            # повторять каждые 5 минут
//   node poller.mjs --repo gidvantus/workflow
//   node poller.mjs --config-dir D:\opencode-config
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const DEFAULT_MAX_ACTIVE = 2
const DEFAULT_STALE_HOURS = 3
const DEFAULT_COOLDOWN_MIN = 30
const DEFAULT_MAX_REWORK = 1
const DEFAULT_INTERVAL_SECONDS = 5 * 60
const STATE_VERSION = 2
const SELF_DIR = path.dirname(fileURLToPath(import.meta.url))

const AGENTS = { backend: 'dev-backend', frontend: 'dev-frontend', fullstack: 'dev-fullstack' }
const DEFAULT_MODEL = { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'low' }

const DEFAULT_LABELS = {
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

// Исполнитель ступени в документе процесса: `agent: "opencode"` — ступень
// обслуживает этот поллер, любой другой агент (или null) — не его дело.
const OPENCODE_AGENT = 'opencode'

// Запасной процесс для отдела без документа: прежнее поведение поллера.
// Нужен только тестам и реестрам, где `process` ещё не завели; отдел с пустым
// списком ступеней поллер не обслуживает (см. `tick`).
const LEGACY_STEPS = [
  {
    id: 'dev',
    title: 'Разработка',
    kind: 'session',
    role: 'by-area',
    when: ['dev'],
    unless: ['progress', 'review'],
    put: ['progress'],
    drop: ['dev'],
    priority: 1,
    enabled: true,
  },
  {
    id: 'failed',
    title: 'Доработка после тестирования',
    kind: 'session',
    role: 'by-findings',
    when: ['failed'],
    unless: ['progress', 'review'],
    put: ['progress'],
    drop: ['failed'],
    priority: 2,
    enabled: true,
  },
]

function errorText(error) {
  return error && error.message ? error.message : String(error)
}

/**
 * Ревизия развёрнутой рабочей копии: `deploy.mjs` кладёт рядом с кодом
 * `<config>/workflow/deploy.json` с коммитом источника и временем раскладки.
 * Читаем её в лог старта, чтобы «старый поллер работает» было видно сразу,
 * без раскопок по mtime и git — это ровно та причина, что дала три остановки
 * после #109 (фикс был в репозитории, но не в запущенной копии).
 */
export function deployedRevision(file = path.join(SELF_DIR, '..', 'deploy.json')) {
  let raw
  try {
    raw = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
  } catch {
    return { ok: false, file, commit: null, deployedAt: null, text: 'ревизия поллера: deploy.json не найден (' + file + ')' }
  }
  const commit = typeof raw.commit === 'string' && raw.commit ? raw.commit : null
  const deployedAt = typeof raw.deployedAt === 'string' && raw.deployedAt ? raw.deployedAt : null
  const text = 'ревизия поллера: ' + (commit || 'без коммита')
    + ' (развёрнут ' + (deployedAt || 'время неизвестно') + ')'
  return { ok: true, file, commit, deployedAt, text }
}

function stripBom(text) {
  const value = String(text)
  return value.charCodeAt(0) === 0xFEFF ? value.slice(1) : value
}

function resolveConfigDir(explicit) {
  if (explicit) return path.resolve(explicit)
  if (process.env.OPENCODE_CONFIG_DIR) return path.resolve(process.env.OPENCODE_CONFIG_DIR)
  return path.join(os.homedir(), '.config', 'opencode')
}

function resolvePaths(options) {
  const configDir = resolveConfigDir(options.configDir)
  return {
    configDir,
    registry: options.registry ? path.resolve(options.registry) : path.join(configDir, 'projects.json'),
    // Состояние лежит рядом с кодом: у каждой рабочей копии оно своё.
    state: options.state ? path.resolve(options.state) : path.join(SELF_DIR, 'poller.json'),
    // Старое место — только для разового чтения при переезде.
    legacyState: options.state ? null : path.join(configDir, 'state', 'poller.json'),
  }
}

function parseArgs(argv) {
  const parsed = {
    configDir: null,
    registry: null,
    state: null,
    repo: null,
    dryRun: false,
    json: false,
    watch: false,
    force: false,
    interval: DEFAULT_INTERVAL_SECONDS,
    cooldown: null,
    help: false,
  }
  const valueFlags = new Set(['--config-dir', '--registry', '--state', '--repo', '--interval', '--cooldown'])
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue }
    if (arg === '--dry-run') { parsed.dryRun = true; continue }
    if (arg === '--json') { parsed.json = true; continue }
    if (arg === '--watch') { parsed.watch = true; continue }
    if (arg === '--force') { parsed.force = true; continue }

    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1
    const name = equals === -1 ? arg : arg.slice(0, equals)
    if (!valueFlags.has(name)) {
      throw new Error(arg.startsWith('-') ? 'неизвестный ключ: ' + arg : 'лишний аргумент: ' + arg)
    }
    const value = equals === -1 ? argv[index + 1] : arg.slice(equals + 1)
    if (value === undefined || value === '') throw new Error('ключу ' + name + ' нужно значение')
    if (equals === -1) index += 1

    if (name === '--config-dir') parsed.configDir = value
    else if (name === '--registry') parsed.registry = value
    else if (name === '--state') parsed.state = value
    else if (name === '--repo') parsed.repo = value
    else {
      const number = Number(value)
      if (!Number.isInteger(number) || number < 1) throw new Error(name + ': нужно целое число больше нуля')
      if (name === '--interval') parsed.interval = number
      else parsed.cooldown = number
    }
  }
  return parsed
}

function printHelp() {
  console.log([
    'node opencode/poller.mjs [ключи]',
    '',
    'Один тик поллера: обходит репозитории отделов из projects.json.',
    '',
    'Вход:',
    '  --config-dir <путь>   каталог конфигурации OpenCode (по умолчанию ~/.config/opencode)',
    '  --registry <путь>     точный путь к projects.json (перекрывает --config-dir)',
    '  --state <путь>        файл состояния (по умолчанию рядом с poller.mjs)',
    '  --repo <owner/name>   только один репозиторий',
    '',
    'Поведение:',
    '  --dry-run             показать решения, ничего не создавая и не записывая',
    '  --json                машинный вывод: одна строка JSON',
    '  --watch               повторять тик',
    '  --force               не проверять рабочее окно (ручной прогон)',
    '  --interval <сек>      пауза в --watch (по умолчанию ' + DEFAULT_INTERVAL_SECONDS + ')',
    '  --cooldown <мин>      пауза по задаче после запуска (по умолчанию ' + DEFAULT_COOLDOWN_MIN + ')',
    '  --help                эта справка',
  ].join('\n'))
}

// ── реестр ──────────────────────────────────────────────────────────────────

export function loadRegistry(file) {
  let raw
  try {
    raw = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
  } catch (error) {
    throw new Error('реестр не прочитан: ' + file + ' — ' + errorText(error))
  }
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.projects)) {
    throw new Error('реестр не v2: нет массива projects[] — ' + file)
  }
  return raw
}

/** Рабочий каталог отдела: `workspace`, старый ключ — `directory`. */
function workspaceOf(dept) {
  if (!dept || typeof dept !== 'object') return ''
  const value = dept.workspace || dept.directory
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Ключ сравнения репозитория: без регистра, слэши к одному виду, без дублей
 * и хвостовых. Репозиторий — строка GitHub, каталог — путь, поэтому общая
 * нормализация и отдельный канонический ключ для каталога ниже.
 */
function normalizeKey(value) {
  return String(value).trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * Ключ рабочего каталога: канонический путь (`realpath`), если каталог есть,
 * иначе — лексическая нормализация. `D:\r`, `D:\r\.`, `D:\r\sub\..` и junction
 * на один каталог дают один ключ; иначе две сессии-диспетчера могли бы сесть
 * в одну папку.
 */
function workspaceKey(value) {
  const lexical = normalizeKey(value)
  try {
    return normalizeKey(fs.realpathSync.native(value))
  } catch {
    // Каталога может не быть (или он недоступен): откат на лексический ключ.
    return lexical
  }
}

function departmentLabel(dept) {
  return (dept && (dept.title || dept.kind)) || ''
}

/** Строка отдела для задания и текста остановки: `Отдел: <title> (<kind>)`. */
function departmentLine(dept) {
  const kind = dept && typeof dept.kind === 'string' && dept.kind !== '' ? dept.kind : '—'
  return 'Отдел: ' + (departmentLabel(dept) || kind) + ' (' + kind + ')'
}

/**
 * Отделы, которые поллер рассматривает: включённые и с непустым `repo`.
 *
 * Не рассматриваются вовсе: `enabled === false` и отдел без репозитория —
 * это не их работа, и в сводке они не шумят. Остальные попадают в список
 * с причиной в `note`, когда в работу не пойдут: нет `workspace`, вид отдела
 * повторяется в проекте (вид — часть ключа состояния), рабочий каталог уже
 * занят отделом, стоящим раньше в документе. Первым выигрывает тот, кто раньше
 * в документе: порядок проектов и отделов реестра стабилен.
 *
 * Репозиторий может обслуживаться несколькими отделами проекта, если у каждого
 * свой `workspace`: задачи делятся метками процесса, а worktree считается от
 * папки (`<workspace>-worktrees/issue-<N>`), поэтому одна папка на два отдела
 * по-прежнему запрещена. Порядок реестра больше не решает, кто владеет
 * репозиторием.
 */
export function pollerDepartments(registry) {
  const result = []
  const kinds = new Set()
  const workspaces = new Map()
  for (const project of (registry && registry.projects) || []) {
    for (const dept of (project && project.departments) || []) {
      if (!dept || typeof dept !== 'object') continue
      if (dept.enabled === false) continue
      const repo = typeof dept.repo === 'string' ? dept.repo.trim() : ''
      if (repo === '') continue

      const entry = { project, dept, note: '' }
      result.push(entry)

      const workspace = workspaceOf(dept)
      if (workspace === '') { entry.note = 'не задан workspace'; continue }
      const kindKey = String(project.id) + '\u0000' + String(dept.kind)
      if (kinds.has(kindKey)) { entry.note = 'вид отдела повторяется'; continue }
      kinds.add(kindKey)

      const workspaceKeyOf = workspaceKey(workspace)
      if (workspaces.has(workspaceKeyOf)) {
        const owner = workspaces.get(workspaceKeyOf)
        entry.note = 'рабочий каталог уже обслуживает отдел «' + departmentLabel(owner.dept)
          + '» проекта «' + owner.project.id + '»'
        continue
      }
      workspaces.set(workspaceKeyOf, entry)
    }
  }
  return result
}

// ── рабочее окно ────────────────────────────────────────────────────────────

function clockMinutes(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value == null ? '' : value).trim())
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) return null
  return hours * 60 + minutes
}

/**
 * Окно отдела: local time, `windows: [{ start, stop }]`. Окно через полночь
 * (`13:00`–`04:00`) работает как пересечение двух суток. Пустой список — без
 * ограничения; равные границы — весь день.
 */
export function inWindow(windows, now = new Date()) {
  if (!Array.isArray(windows) || windows.length === 0) return true
  const minutes = now.getHours() * 60 + now.getMinutes()
  return windows.some((window) => {
    const start = clockMinutes(window && window.start)
    const stop = clockMinutes(window && window.stop)
    if (start === null || stop === null) return false
    if (start === stop) return true
    return start < stop ? (minutes >= start && minutes < stop) : (minutes >= start || minutes < stop)
  })
}

// ── метки и выбор задачи ────────────────────────────────────────────────────

/**
 * Имена меток отдела: умолчания, поверх — `process.labels` (v1), поверх — `process.tags`.
 *
 * v4 хранит `tags` массивом имён, поэтому имя отображается само в себя: `when`/`unless`/
 * `put`/`drop` ступени — уже имена GitHub. v3/v2 (`tags: [{key, name}]`) по-прежнему
 * отображают ключ в имя, а имя — в себя, чтобы поллер читал старый документ стенда.
 */
export function labelsOf(process) {
  const labels = Object.assign({}, DEFAULT_LABELS)
  if (process && process.labels && typeof process.labels === 'object') {
    for (const [key, value] of Object.entries(process.labels)) {
      if (typeof value === 'string' && value.trim() !== '') {
        labels[key] = value
        labels[value] = value
      }
    }
  }
  if (process && Array.isArray(process.tags)) {
    for (const tag of process.tags) {
      if (typeof tag === 'string') {
        const name = tag.trim()
        if (name !== '') labels[name] = name
      } else if (tag && typeof tag.key === 'string' && typeof tag.name === 'string' && tag.name) {
        labels[tag.key] = tag.name
        labels[tag.name] = tag.name
      }
    }
  }
  return labels
}

function issueLabels(issue) {
  return (issue.labels || []).map((label) => (typeof label === 'string' ? label : label.name))
}

/** Имена меток по ключам документа процесса: неизвестный ключ просто пропускается. */
function labelNames(keys, labels) {
  const names = []
  for (const key of Array.isArray(keys) ? keys : []) {
    const name = labels[key]
    if (typeof name === 'string' && name !== '') names.push(name)
  }
  return names
}

/**
 * Ступени, закреплённые за OpenCode: включённые ступени-сессии с `agent: "opencode"`,
 * по возрастанию приоритета. Пустой список — этому отделу поллер не нужен.
 */
export function opencodeSteps(process) {
  const steps = process && Array.isArray(process.steps) ? process.steps : []
  return steps
    .filter((step) => step && typeof step === 'object')
    .filter((step) => step.enabled !== false)
    .filter((step) => String(step.agent || '').toLowerCase() === OPENCODE_AGENT)
    .filter((step) => (step.kind || 'session') === 'session')
    .filter((step) => Array.isArray(step.when) && step.when.length > 0)
    .sort((left, right) => (Number(left.priority) || 0) - (Number(right.priority) || 0))
}

/** Роль по меткам `area:*`: полный стек, если обе половины или явный area:fullstack. */
export function routeAgent(names, labels) {
  const has = (name) => Boolean(name) && names.includes(name)
  if (has(labels.areaFullstack) || (has(labels.areaBackend) && has(labels.areaFrontend))) return AGENTS.fullstack
  if (has(labels.areaBackend)) return AGENTS.backend
  if (has(labels.areaFrontend)) return AGENTS.frontend
  return null
}

/** Роль ступени: код роли, а резолверы `by-area`/`by-findings` решает маршрут. */
export function stepAgent(step, names, labels) {
  const role = step && typeof step.role === 'string' ? step.role : null
  if (role && role !== 'by-area' && role !== 'by-findings') return role
  return routeAgent(names, labels)
}

const AGENT_SKILL_RE = /^[a-z0-9][a-z0-9-]*$/

// Frontmatter агента: строки между первой `---` и следующей `---`.
function agentFrontmatter(text) {
  const lines = String(text == null ? '' : text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  if (lines.length === 0 || lines[0].trim() !== '---') return []
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') return lines.slice(1, index)
  }
  return []
}

function yamlValue(raw) {
  const value = String(raw == null ? '' : raw).trim()
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1)
  return value
}

/**
 * Скиллы, которые агент разрешает себе (`permissions: action: skill, effect: allow`).
 * Правило с `*` и запреты не считаются: они не называют конкретный скилл.
 */
export function agentSkillsOf(text) {
  const rules = []
  let current = null
  let inPermissions = false
  for (const line of agentFrontmatter(text)) {
    if (/^permissions:\s*$/.test(line)) { inPermissions = true; continue }
    // Следующий ключ верхнего уровня закрывает блок permissions.
    if (inPermissions && /^\S/.test(line)) { inPermissions = false; current = null }
    if (!inPermissions) continue
    const item = /^\s*-\s*(.*)$/.exec(line)
    if (item) {
      current = {}
      rules.push(current)
      const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(item[1].trim())
      if (pair) current[pair[1]] = yamlValue(pair[2])
      continue
    }
    if (!current) continue
    const pair = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (pair) current[pair[1]] = yamlValue(pair[2])
  }
  const ids = []
  for (const rule of rules) {
    if (rule.action !== 'skill' || rule.effect !== 'allow') continue
    const resource = rule.resource
    if (!resource || resource.includes('*') || !AGENT_SKILL_RE.test(resource)) continue
    if (!ids.includes(resource)) ids.push(resource)
  }
  return ids
}

/**
 * Описание агента и его скиллы с диска: `<config>/agents/<role>.md` и
 * `<config>/skills/<id>/SKILL.md`. `absent` — разрешённые, но не разложенные
 * локально скиллы (встроенные OpenCode сюда не попадают, и это не ошибка).
 */
export function loadAgentProfile(configDir, code) {
  const result = { code, file: null, skills: [], absent: [], error: null }
  if (!code || !AGENT_SKILL_RE.test(String(code))) {
    result.error = 'роль не слаг, описание агента не найти: ' + JSON.stringify(code)
    return result
  }
  const file = path.join(configDir, 'agents', String(code) + '.md')
  result.file = file
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    result.error = 'нет описания агента: ' + file
    return result
  }
  for (const id of agentSkillsOf(text)) {
    if (fs.existsSync(path.join(configDir, 'skills', id, 'SKILL.md'))) result.skills.push(id)
    else result.absent.push(id)
  }
  return result
}

/**
 * Ступень разработки: её запуск может быть возвратом с ревью или тестов.
 *
 * Ступень `continue` (продолжение взятой работы) и дизайн возвратом не считаются
 * никогда: у них роль не разработчика, а `continue` лишь продолжает уже начатое.
 */
export function isDevelopmentStep(step) {
  const role = step && typeof step.role === 'string' ? step.role : ''
  if (step && step.id === 'continue') return false
  return role === 'by-area' || role.startsWith('dev-') || role === 'by-findings'
}

/**
 * Вид следующего запуска разработки по истории комментариев:
 * `review` — после последнего шага стоит `verdict:fix`, `test` — `verdict:red`,
 * иначе обычная разработка. Запуск ревьюера и тестировщика возвратом не является.
 */
export function workOf(history) {
  if (!Array.isArray(history)) return 'dev'
  let lastStep = -1
  for (let index = history.length - 1; index >= 0; index -= 1) {
    if (history[index] && history[index].type === 'step') { lastStep = index; break }
  }
  if (lastStep === -1) return 'dev'
  for (let index = lastStep + 1; index < history.length; index += 1) {
    const event = history[index]
    if (!event || event.type !== 'verdict') continue
    if (event.value === 'fix') return 'review'
    if (event.value === 'red') return 'test'
    return 'dev'
  }
  return 'dev'
}

/** Число подтверждённых возвратов каждого вида после последней остановки. */
export function returnCounts(history) {
  const counts = { fix: 0, red: 0 }
  for (const event of Array.isArray(history) ? history : []) {
    if (event && event.type === 'verdict' && (event.value === 'fix' || event.value === 'red')) {
      counts[event.value] += 1
    }
  }
  return counts
}

/** Номер возврата для вида работы: `fix` считает ревью, `red` — тесты. */
export function returnNumber(history, type) {
  const counts = returnCounts(history)
  return type === 'review' ? counts.fix : (type === 'test' ? counts.red : 0)
}

/** Возврат останавливает задачу, только если его номер превысил лимит отдела. */
export function exceedsReworkLimit(history, type, max) {
  return returnNumber(history, type) > max
}

/**
 * Кандидат тика: первая открытая задача, которая подходит под ступень,
 * закреплённую за OpenCode. Ступени проверяются по приоритету документа:
 * `when` — все метки на месте, `unless` — ни одной. Занятые задачи пропускаются
 * своей же ступенью (`unless`), задача с `needs-mockup` — пока макета нет.
 * `active` — сколько задач отдела сейчас в работе (по метке progress и свежести).
 *
 * Без `steps` работают прежние две ступени (`LEGACY_STEPS`) — так поллер ведёт
 * себя, пока в реестре нет документа процесса.
 */
export function pickIssue(issues, labels, now = Date.now(), maxActive = DEFAULT_MAX_ACTIVE, staleHours = DEFAULT_STALE_HOURS, steps = LEGACY_STEPS) {
  const staleMilliseconds = staleHours * 3600000
  const plan = Array.isArray(steps) && steps.length > 0 ? steps : LEGACY_STEPS
  let active = 0
  const candidates = []

  for (const issue of issues) {
    const names = issueLabels(issue)
    const has = (name) => Boolean(name) && names.includes(name)
    if (has(labels.progress) && now - Date.parse(issue.updated_at) < staleMilliseconds) active += 1

    const step = plan.find((candidate) => {
      const incoming = labelNames(candidate.when, labels)
      if (incoming.length === 0 || !incoming.every(has)) return false
      if (labelNames(candidate.unless, labels).some(has)) return false
      // Макет ещё рисуется — в разработку такую задачу отдавать рано. `when` v4 —
      // имя метки, v3 — ключ `mockup`; проверяются оба.
      const when = candidate.when || []
      if (has(labels.mockup) && !when.includes('mockup') && !when.includes(labels.mockup)) {
        return false
      }
      return Boolean(stepAgent(candidate, names, labels))
    })
    if (!step) continue

    const agent = stepAgent(step, names, labels)
    if (!agent) continue
    candidates.push({ issue, agent, via: step.id, step })
  }

  return { active, candidate: candidates[0] || null, queued: candidates.length }
}

// Id ступени: буквы, цифры, `_ . : -`. `>`, `<`, `!`, пробелы и переводы строк
// не проходят, поэтому маркер шага нельзя «закрыть» раньше времени и подменить
// историю вердиктом или остановкой.
const STEP_ID_PATTERN = '[\\p{L}\\p{N}_.:-]{1,64}'
const STEP_ID_RE = new RegExp('^' + STEP_ID_PATTERN + '$', 'u')
const HISTORY_MARKER = new RegExp(
  '<!--\\s*opencode:(step:(' + STEP_ID_PATTERN + ')|run:(dev|review|test)|verdict:(fix|ship|green|red)|stop)\\s*-->',
  'gu',
)

/** Допустимый id ступени: кириллица и точка разрешены, спецсимволы маркера — нет. */
export function isValidStepId(id) {
  return typeof id === 'string' && STEP_ID_RE.test(id)
}

/**
 * События из комментариев после последней остановки, в порядке комментариев:
 * `step` — взял в работу (`opencode:step:<id>`; старый `opencode:run:*` читается
 * как `step`), `verdict` — подтверждённый вердикт роли (`fix|ship|green|red`),
 * `stop` — остановка поллера. `null` — комментарии не прочитаны.
 */
export function readHistory(bodies) {
  if (!Array.isArray(bodies)) return null
  let events = []
  for (const body of bodies) {
    HISTORY_MARKER.lastIndex = 0
    let match
    while ((match = HISTORY_MARKER.exec(String(body == null ? '' : body))) !== null) {
      if (match[2]) events.push({ type: 'step', id: match[2] })
      else if (match[3]) events.push({ type: 'step', id: match[3] })
      else if (match[4]) events.push({ type: 'verdict', value: match[4] })
      else events = [{ type: 'stop' }]
    }
  }
  return events
}

// Чьим комментариям верим: сотрудники репозитория и явный allowlist из
// `POLLER_TRUSTED_LOGINS` (логины через запятую). Остальные — посторонние.
const TRUSTED_ASSOCIATIONS = new Set(['owner', 'member', 'collaborator'])

/** Логины из `POLLER_TRUSTED_LOGINS`: через запятую, без регистра, без пустых. */
function trustedLogins(env = process.env) {
  const raw = env && env.POLLER_TRUSTED_LOGINS ? String(env.POLLER_TRUSTED_LOGINS) : ''
  return new Set(
    raw.split(',')
      .map((login) => login.trim().toLowerCase())
      .filter((login) => login !== ''),
  )
}

/**
 * Комментарии, маркеры которых поллер вправе читать. Автор комментария
 * доверенный, если GitHub считает его владельцем/участником/коллаборатором
 * репозитория либо его логин есть в `POLLER_TRUSTED_LOGINS`.
 */
export function trustedComments(comments, env = process.env) {
  const allow = trustedLogins(env)
  return (Array.isArray(comments) ? comments : []).filter((comment) => {
    if (!comment || typeof comment !== 'object') return false
    const association = String(comment.association || '').toLowerCase()
    if (TRUSTED_ASSOCIATIONS.has(association)) return true
    const login = String(comment.login || '').toLowerCase()
    return login !== '' && allow.has(login)
  })
}

/** Метка, которую остановка не снимает: маршрут и состояние макета. */
function protectedLabel(name, labels) {
  return name === labels.mockup || name === labels.mockupsReady
    || name === labels.areaBackend || name === labels.areaFrontend || name === labels.areaFullstack
    || name === 'needs-mockup' || name === 'mockups-ready'
    || name.startsWith('area:')
}

/** Ступень подходит по текущим именам меток: все `when` стоят, ни одной `unless`. */
function stepFits(step, present, labels) {
  const incoming = labelNames(step && step.when, labels)
  if (incoming.length === 0 || !incoming.every((name) => present.has(name))) return false
  return !labelNames(step && step.unless, labels).some((name) => present.has(name))
}

/**
 * Метки, которые остаются после остановки: только те, что привели бы к повторному
 * автозапуску (входящие `when` подходящих ступеней плюс `in-progress`), снимаются;
 * `area:*`, `needs-mockup` и `mockups-ready` сохраняются.
 */
export function stopLabels(currentLabels, labels = DEFAULT_LABELS, steps = []) {
  const present = new Set(Array.isArray(currentLabels) ? currentLabels : [])
  present.delete(labels.progress)
  const plan = Array.isArray(steps) ? steps : []
  for (let round = 0; round < 50; round += 1) {
    const matching = plan.filter((step) => stepFits(step, present, labels))
    if (matching.length === 0) break
    let changed = false
    for (const step of matching) {
      for (const name of labelNames(step.when, labels)) {
        if (protectedLabel(name, labels)) continue
        if (present.has(name)) { present.delete(name); changed = true }
      }
    }
    if (!changed) break
  }
  return [...present]
}

/**
 * Ступень, которую остановка не разоружает: после `stopLabels` все её `when`
 * всё ещё на месте (значит, все они защищены). `null` — остановка состоялась.
 */
export function stopResidualStep(currentLabels, labels, steps) {
  const remaining = new Set(stopLabels(currentLabels, labels, steps))
  return (Array.isArray(steps) ? steps : []).find((step) => stepFits(step, remaining, labels)) || null
}

/**
 * Защита от пустого остатка: если до остановки на issue стояли защищённые метки
 * (`area:*`, `needs-mockup`, `mockups-ready`), а после снятия не осталось ни одной,
 * это ошибка расчёта, а не норма. Возвращаем `apply: false` и предупреждение,
 * чтобы пустой набор `[]` не ушёл в GitHub и не превратил занятую задачу в «свободную».
 * Сейчас `stopLabels` защищённые метки не трогает, поэтому на штатных входах ветка
 * недостижима: это страховка на случай, если расчёт остатка когда-нибудь сломают.
 */
export function stopResidueGuard(currentLabels, remaining, labels = DEFAULT_LABELS) {
  const before = Array.isArray(currentLabels) ? currentLabels : []
  const resulted = Array.isArray(remaining) ? remaining : []
  const protectedBefore = before.filter((name) => protectedLabel(name, labels))
  if (resulted.length === 0 && protectedBefore.length > 0) {
    return {
      apply: false,
      warning: 'остановка дала пустой остаток, а до неё были защищённые метки: '
        + protectedBefore.join(', ') + ' — пустой набор не применяю',
    }
  }
  return { apply: true, warning: null }
}

// ── GitHub ──────────────────────────────────────────────────────────────────

function githubToken() {
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_PERSONAL_ACCESS_TOKEN']) {
    const value = process.env[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  const file = path.join(resolveConfigDir(null), 'github.env')
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue
      const equals = trimmed.indexOf('=')
      if (equals <= 0) continue
      const name = trimmed.slice(0, equals).trim()
      if (!/(^|_)TOKEN$/i.test(name) && name !== 'GITHUB_PERSONAL_ACCESS_TOKEN') continue
      let value = trimmed.slice(equals + 1).trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1)
      }
      if (value !== '') return value
    }
  } catch {
    // Файла нет — работаем без токена, GitHub ответит лимитом.
  }
  return null
}

async function githubJson(url, token, init) {
  const headers = Object.assign(
    { accept: 'application/vnd.github+json', 'user-agent': 'opencode-poller' },
    (init && init.headers) || {},
  )
  if (token) headers.authorization = 'Bearer ' + token
  const response = await fetch(url, Object.assign({}, init, { headers }))
  const text = await response.text()
  let body = null
  try { body = text ? JSON.parse(text) : null } catch { /* не JSON */ }
  return { ok: response.ok, status: response.status, body, text }
}

async function openIssues(repo, token) {
  const url = 'https://api.github.com/repos/' + repo + '/issues?state=open&sort=created&direction=asc&per_page=100'
  const result = await githubJson(url, token)
  if (!result.ok) throw new Error('HTTP ' + result.status + (result.body && result.body.message ? ': ' + result.body.message : ''))
  if (!Array.isArray(result.body)) throw new Error('неожиданный ответ GitHub')
  return result.body.filter((issue) => !issue.pull_request)
}

async function issueComments(repo, issue, token) {
  const url = 'https://api.github.com/repos/' + repo + '/issues/' + issue + '/comments?per_page=100'
  const result = await githubJson(url, token)
  if (!result.ok || !Array.isArray(result.body)) return null
  return result.body.map((comment) => ({
    body: comment.body || '',
    login: comment.user && comment.user.login ? String(comment.user.login) : '',
    association: comment.author_association ? String(comment.author_association) : '',
  }))
}

async function stopIssue(repo, issue, token, text, currentLabels, labels, steps) {
  if (!token) throw new Error('нет токена GitHub: снять метки и написать комментарий нельзя')
  const remaining = stopLabels(currentLabels, labels, steps)
  const guard = stopResidueGuard(currentLabels, remaining, labels)
  if (!guard.apply) {
    // Пустой остаток при защищённых метках — ошибка расчёта. Пустой набор `[]` в GitHub
    // не пишем (иначе занятая задача станет «свободной»), но человека всё равно зовём
    // комментарием-стопом: иначе про простой задачи видно только в логе.
    console.warn('poller: #' + issue.number + ' ' + guard.warning)
    const comment = await githubJson('https://api.github.com/repos/' + repo + '/issues/' + issue.number + '/comments', token, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body: text + '\n\n_метки не изменены: расчёт остатка дал пустой набор, нужна ручная проверка_' }),
    })
    if (!comment.ok) throw new Error('комментарий: HTTP ' + comment.status)
    return { applied: false, warning: guard.warning, remaining, commented: true }
  }
  const labelsResult = await githubJson('https://api.github.com/repos/' + repo + '/issues/' + issue.number + '/labels', token, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ labels: remaining }),
  })
  if (!labelsResult.ok) throw new Error('снятие меток: HTTP ' + labelsResult.status)
  const comment = await githubJson('https://api.github.com/repos/' + repo + '/issues/' + issue.number + '/comments', token, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ body: text }),
  })
  if (!comment.ok) throw new Error('комментарий: HTTP ' + comment.status)
  return { applied: true, warning: null, remaining }
}

// ── OpenCode ────────────────────────────────────────────────────────────────

function serviceClient() {
  const file = path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json')
  const raw = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
  if (!raw || !raw.url || !raw.password) throw new Error('service.json без url/password — ' + file)
  return {
    url: String(raw.url).replace(/\/+$/, ''),
    auth: 'Basic ' + Buffer.from('opencode:' + raw.password).toString('base64'),
  }
}

async function apiCall(service, method, pathname, body) {
  const response = await fetch(service.url + pathname, {
    method,
    headers: { authorization: service.auth, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(method + ' ' + pathname + ': HTTP ' + response.status + ' ' + text.slice(0, 200))
  if (text === '') return null
  try { return JSON.parse(text) } catch { return null }
}

function unwrap(json) {
  if (json && typeof json === 'object' && 'data' in json) return json.data
  return json
}

function sameDirectory(session, workspace) {
  const current = session.location && session.location.directory ? session.location.directory : session.directory
  if (!current) return false
  return workspaceKey(current) === workspaceKey(workspace)
}

function modelOf() {
  const model = process.env.PIPELINE_MODEL
  if (!model) return DEFAULT_MODEL
  const slash = model.indexOf('/')
  if (slash <= 0 || slash === model.length - 1) return DEFAULT_MODEL
  const result = { providerID: model.slice(0, slash), id: model.slice(slash + 1) }
  const variant = process.env.PIPELINE_MODEL_VARIANT
  if (variant) result.variant = variant
  return result
}

/**
 * Модель ступени из справочника верхнего уровня `projects.json` (`models`).
 *
 * Пустое/отсутствующее `step.model` — `{ model: null, error: null }`: поллер берёт
 * прежнюю модель по умолчанию через `modelOf()`. Непустое имя ищется точно в
 * `document.models`; запись обязана быть среды `opencode` (`runtime`), иначе — ошибка
 * без запуска сессии и без молчаливого отката на модель по умолчанию. Для OpenCode
 * запись превращается в `{providerID: provider, id: model, variant?}`.
 */
export function stepModelOf(step, models) {
  const name = step && typeof step.model === 'string' ? step.model.trim() : ''
  if (name === '') return { name: null, model: null, error: null }
  const stepId = step && step.id !== undefined && step.id !== null ? String(step.id) : ''
  const list = Array.isArray(models) ? models : []
  const entry = list.find((row) =>
    row && typeof row === 'object' && typeof row.name === 'string' && row.name.trim() === name)
  if (!entry) {
    return {
      name,
      model: null,
      error: 'Модель ступени ' + stepId + ' не найдена в справочнике: ' + name,
    }
  }
  if (entry.runtime !== 'opencode') {
    return {
      name,
      model: null,
      error: 'Модель ступени ' + stepId + ' не подходит среде opencode: ' + name,
    }
  }
  const providerID = typeof entry.provider === 'string' ? entry.provider.trim() : ''
  const modelID = typeof entry.model === 'string' ? entry.model.trim() : ''
  if (!providerID || !modelID) {
    return {
      name,
      model: null,
      error: 'Модель ступени ' + stepId + ' не найдена в справочнике: ' + name,
    }
  }
  const model = { providerID, id: modelID }
  const variant = typeof entry.variant === 'string' ? entry.variant.trim() : ''
  if (variant !== '') model.variant = variant
  return { name, model, error: null }
}

export function dispatcherTitle(project, dept) {
  const base = 'GitHub: ' + (project.title || project.id)
  // У development заголовок ровно прежний: иначе после выкатки появился бы
  // второй родительский диалог у уже работающих проектов.
  if (!dept || dept.kind === 'development') return base + ' — диспетчер'
  return base + ' — ' + departmentLabel(dept) + ' — диспетчер'
}

async function ensureDispatcher(service, project, dept) {
  const workspace = workspaceOf(dept)
  if (!workspace) throw new Error('у отдела нет workspace')
  if (!fs.existsSync(workspace)) throw new Error('каталог проекта не найден: ' + workspace)
  const title = dispatcherTitle(project, dept)
  const sessions = unwrap(await apiCall(service, 'GET', '/api/session'))
  const found = Array.isArray(sessions)
    ? sessions.find((session) => session.title === title && sameDirectory(session, workspace))
    : null
  if (found) return found

  const created = unwrap(await apiCall(service, 'POST', '/api/session', {
    title,
    location: { directory: workspace },
    model: modelOf(),
  }))
  if (!created || !created.id) throw new Error('сессия-диспетчер не создана')
  return created
}

async function dispatch(service, project, dept, candidate, text, profile, stepModel) {
  const parent = await ensureDispatcher(service, project, dept)
  const title = 'GitHub #' + candidate.issue.number + ' — ' + departmentLabel(dept)
    + ' — ' + String(candidate.issue.title || '').slice(0, 80)

  // Агент должен быть уже загружен OpenCode из `<config>/agents/<role>.md`:
  // иначе сессия молча стартует агентом по умолчанию, без роли и её границ.
  const agents = unwrap(await apiCall(service, 'GET', '/api/agent'))
  if (Array.isArray(agents) && !agents.some((agent) => agent && agent.id === candidate.agent)) {
    throw new Error('агент «' + candidate.agent + '» не загружен OpenCode — нет в <config>/agents/')
  }

  const child = unwrap(await apiCall(service, 'POST', '/api/session', {
    parentID: parent.id,
    agent: candidate.agent,
    title,
    model: stepModel || modelOf(),
  }))
  if (!child || !child.id) throw new Error('сессия задачи не создана')
  if (child.agent && child.agent !== candidate.agent) {
    throw new Error('сессия стартовала агентом «' + child.agent + '», а не «' + candidate.agent + '»')
  }

  // Скиллы агента, разложенные в `<config>/skills`, прикрепляем к первому
  // сообщению: они попадают в контекст сессии вместе с брифом.
  const prompt = { text }
  const skills = profile && Array.isArray(profile.skills) ? profile.skills : []
  if (skills.length > 0) prompt.skills = skills.map((id) => ({ id }))
  await apiCall(service, 'POST', '/api/session/' + child.id + '/prompt', prompt)
  return child.id
}

// ── тексты ──────────────────────────────────────────────────────────────────

function quote(value) {
  return '"' + value + '"'
}

/**
 * Название исхода, безопасное для задания: документы до фикса могли сохранить маркер
 * `<!-- opencode:… -->`, перевод строки, управляющие символы или кавычку. Гасим всё это
 * до `quote()`, чтобы агент не воспроизвёл в issue исполняемый маркер.
 */
function sanitizeOutcomeTitle(value) {
  return String(value)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!--|-->/g, '')
    .replace(/opencode:/gi, 'opencode :')
    .replace(/[\r\n\x00-\x1f\x7f]/g, ' ')
    .replace(/"/g, '\\"')
}

/** Что сделать с метками по одному исходу: «добавить …», «снять …» или «ничего не менять». */
function outcomeTransition(outcome, labels) {
  const names = (keys) => {
    const result = []
    for (const key of Array.isArray(keys) ? keys : []) {
      if (typeof key !== 'string' || key === '') continue
      const name = typeof labels[key] === 'string' && labels[key] !== '' ? labels[key] : key
      result.push(name)
    }
    return result
  }
  const put = names(outcome && outcome.put)
  const drop = names(outcome && outcome.drop)
  const parts = []
  if (put.length > 0) parts.push('добавить ' + put.map(quote).join(' и '))
  if (drop.length > 0) parts.push('снять ' + drop.map(quote).join(' и '))
  return parts.length > 0 ? parts.join(', ') : 'ничего не менять'
}

/** Исходы ступени с непустым названием: записи без названия не печатаются. */
function namedOutcomes(step) {
  const list = step && Array.isArray(step.outcomes) ? step.outcomes : []
  return list
    .filter((outcome) => outcome && typeof outcome === 'object')
    .map((outcome) => ({
      title: typeof outcome.title === 'string' ? outcome.title.trim() : '',
      put: outcome.put,
      drop: outcome.drop,
    }))
    .filter((outcome) => outcome.title !== '')
}

export function brief(project, dept, candidate, labels, type) {
  const issue = candidate.issue
  const workspace = workspaceOf(dept)
  const base = dept.base || 'main'
  const worktree = path.join(workspace + '-worktrees', 'issue-' + issue.number)
  const areas = dept.areas || {}
  const backend = Array.isArray(areas.backend) && areas.backend.length > 0 ? areas.backend.join(', ') : '—'
  const frontend = Array.isArray(areas.frontend) && areas.frontend.length > 0 ? areas.frontend.join(', ') : '—'
  const lines = []

  lines.push('Задача #' + issue.number + ' — ' + issue.title)
  lines.push('Проект: ' + project.id + ' | ' + dept.repo + (issue.html_url ? ' | ' + issue.html_url : ''))
  lines.push(departmentLine(dept))
  lines.push('Метки сейчас: ' + issueLabels(issue).join(', '))
  const profile = (candidate && candidate.profile) || null
  lines.push('Роль: ' + (candidate.agent || '—')
    + (profile && profile.skills.length > 0 ? ' · скиллы: ' + profile.skills.join(', ') : ''))
  lines.push('')

  if (type === 'test') {
    lines.push('ПРИЧИНА: тестировщик вернул задачу (' + labels.failed + '). Замечания и воспроизведение — в комментариях к issue и к PR. Закрой именно их, а не переделывай задачу заново.')
    lines.push('Возврат засчитан по вердикту тестировщика; лимит возвратов задан отделом, при превышении поллер остановит задачу.')
    lines.push('')
  } else if (type === 'review') {
    lines.push('ЭТО ДОРАБОТКА ПОСЛЕ КОД-РЕВЬЮ. Сделай минимальные правки по замечаниям ревьюера, без переписывания задачи.')
    lines.push('Возврат засчитан по вердикту ревьюера; лимит возвратов задан отделом, при превышении поллер остановит задачу.')
    lines.push('')
  }

  const step = (candidate && candidate.step) || null
  const stepId = step && step.id != null ? step.id : null
  if (stepId !== null && !isValidStepId(stepId)) {
    throw new Error('недопустимый id ступени: ' + JSON.stringify(stepId))
  }
  const markerId = stepId || 'step'
  const dropNames = labelNames(step && step.drop, labels)
  const drop = dropNames.map(quote).join(' и ')
  const reserve = dropNames.length > 0
    ? 'labels = ВСЕ текущие метки issue, МИНУС ' + drop + ', ПЛЮС ' + quote(labels.progress) + '.'
    : 'labels = ВСЕ текущие метки issue, ПЛЮС ' + quote(labels.progress) + '.'
  lines.push('ПЕРВЫМ ДЕЛОМ, до любого кода:')
  lines.push('1) Оставь в issue #' + issue.number + ' короткий комментарий, что берёшь задачу в работу. В КОНЦЕ комментария добавь ровно эту строку: <!-- opencode:step:' + markerId + ' -->')
  if (candidate.agent === 'code-review') {
    lines.push('   Вердикт — отдельной короткой строкой в issue #' + issue.number + ', одним комментарием с отчётом: <!-- opencode:verdict:fix --> (нужны правки) или <!-- opencode:verdict:ship --> (можно сливать). Поллер читает маркеры только из комментариев issue: маркер в теле PR возвратом не считается.')
  }
  if (candidate.agent === 'tester') {
    lines.push('   Вердикт — отдельной короткой строкой в issue #' + issue.number + ', в том же комментарии с отчётом: <!-- opencode:verdict:green --> (приёмка пройдена) или <!-- opencode:verdict:red --> (нужны правки). Поллер читает маркеры только из комментариев issue: маркер в теле PR возвратом не считается.')
  }
  lines.push('2) Прочитай issue #' + issue.number + ' целиком — тело и все комментарии.')
  lines.push('3) Проверь, есть ли по задаче уже PR (в теле "Closes #' + issue.number + '"). Если есть — работай в ветке этого PR, новую ветку не создавай, второй PR не открывай. Замечания ревью лежат в комментариях PR — закрой их.')
  lines.push('4) Застолби задачу за собой: github_issue_write, method=update, ' + reserve + ' Остальные метки не теряй (area:*, mockups-ready и прочие).')
  lines.push('')
  lines.push('ГДЕ РАБОТАТЬ')
  lines.push('- Клон: ' + workspace + ', база: origin/' + base + '.')
  lines.push('- Саму рабочую копию не трогай: в ней может быть чужая незакоммиченная работа и незавершённый мерж.')
  lines.push('- Заведи отдельный worktree под задачу:')
  lines.push('  git -C ' + quote(workspace) + ' fetch origin')
  lines.push('  новая задача:   git -C ' + quote(workspace) + ' worktree add ' + quote(worktree) + ' -b feature/' + issue.number + '-<слаг> origin/' + base)
  lines.push('  доработка:      git -C ' + quote(workspace) + ' worktree add ' + quote(worktree) + ' <ветка-PR>')
  lines.push('- Новая задача: ветка feature/' + issue.number + '-<слаг>, латиницей, до 4 слов. Пример: feature/255-operator-journal.')
  lines.push('- Доработка: имя ветки PR не меняй, коммить в неё — PR обновится сам.')
  lines.push('- Если worktree ' + quote(worktree) + ' уже существует — второй не создавай: используй его и переключи на нужную ветку (git -C ' + quote(worktree) + ' fetch origin; git -C ' + quote(worktree) + ' switch <ветка>).')
  lines.push('- Все правки, проверки и коммиты — только в этом worktree.')
  lines.push('')
  lines.push('ГРАНИЦЫ')
  lines.push('- Бэкенд: ' + backend + '.')
  lines.push('- Фронтенд: ' + frontend + '.')
  lines.push('- PR не сливать, в ' + base + ' не пушить, чужие ветки и worktree не трогать, чужой браузер не закрывать.')
  lines.push('- Чего нет в постановке — не выдумывать: вопрос в комментарии к issue.')
  lines.push('')
  lines.push('ГОТОВО, КОГДА')
  lines.push('- Изменения закоммичены, ветка запушена, PR обновлён (или открыт, если его ещё не было) — обычный, не черновик, в ' + base + ', с "Closes #' + issue.number + '" в теле.')
  lines.push('- Активных PR по задаче ровно один: второй не открывай.')
  const outcomes = namedOutcomes(step)
  if (outcomes.length > 0) {
    lines.push('- Затем метки: убрать ' + quote(labels.progress) + '; исходы работы: '
      + outcomes.map((outcome) => quote(sanitizeOutcomeTitle(outcome.title)) + ' → ' + outcomeTransition(outcome, labels)).join('; ')
      + '. Исход выбирает агент по своему вердикту; назови исход в комментарии к issue.')
  } else {
    lines.push('- Затем метки: убрать ' + quote(labels.progress) + ', добавить ' + quote(labels.review) + ' (остальные сохранить).')
  }
  lines.push('- В отчёт: изменённые файлы, точные команды проверок, что НЕ проверено.')
  lines.push('')
  lines.push('ЕСЛИ НЕ ПОЛУЧИЛОСЬ')
  lines.push('- Комментарий в issue с тем, что мешает; убери ' + quote(labels.progress)
    + (dropNames.length > 0 ? ' и НЕ возвращай ' + drop : '')
    + ' — иначе поллер возьмёт задачу снова. Метку вернёт человек.')
  return lines.join('\n')
}

function stopText(project, dept, issue, type, labels, step, number, max) {
  const kind = type === 'test' ? 'с тестирования' : 'с код-ревью'
  const incoming = labelNames(step && step.when, labels)
  const back = quote(incoming.find((name) => !protectedLabel(name, labels)) || labels.dev)
  return [
    'Задача #' + issue.number + ' — ' + issue.title,
    'Проект: ' + project.id + ' | ' + dept.repo + (issue.html_url ? ' | ' + issue.html_url : ''),
    departmentLine(dept),
    '',
    'СТОП: возврат ' + kind + ' №' + number + ' при лимите ' + max + '.',
    'Метки сняты, автоматически задача больше не берётся. Нужен человек: посмотрите PR и замечания, верните метку ' + back + ', чтобы запустить новый цикл.',
    '',
    '<!-- opencode:stop -->',
  ].join('\n')
}

// ── состояние ───────────────────────────────────────────────────────────────

export function readState(file, fallback) {
  for (const candidate of [file, fallback].filter(Boolean)) {
    try {
      const raw = JSON.parse(stripBom(fs.readFileSync(candidate, 'utf8')))
      if (!raw || typeof raw !== 'object' || typeof raw.last !== 'object' || raw.last === null) {
        return { version: STATE_VERSION, last: {} }
      }
      // Версия 1 (в том числе файл без ключа `version`) знала только development,
      // поэтому прежний ключ `проект:issue` дополняется видом отдела.
      const last = raw.version === STATE_VERSION ? raw.last : migrateStateKeys(raw.last)
      return { version: STATE_VERSION, last }
    } catch {
      // Файла ещё нет (или он битый) — пробуем следующее место.
    }
  }
  return { version: STATE_VERSION, last: {} }
}

/** Ключи состояния версии 1: `p:7` → `p:development:7`, прочие как есть. */
function migrateStateKeys(last) {
  const migrated = {}
  for (const [key, value] of Object.entries(last || {})) {
    const match = /^(.+):(\d+)$/.exec(key)
    migrated[match ? match[1] + ':development:' + match[2] : key] = value
  }
  return migrated
}

export function writeState(file, state) {
  const cutoff = Date.now() - 48 * 3600000
  const last = {}
  for (const [key, value] of Object.entries(state.last || {})) {
    if (value && typeof value.at === 'number' && value.at >= cutoff) last[key] = value
  }
  const document = { version: STATE_VERSION, last }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = file + '.tmp'
  fs.writeFileSync(temporary, JSON.stringify(document, null, 2) + '\n')
  fs.renameSync(temporary, file)
}

// ── тик ─────────────────────────────────────────────────────────────────────

function limitsOf(dept) {
  const limits = dept.limits && typeof dept.limits === 'object' ? dept.limits : {}
  const rework = dept.maxRework
  return {
    maxActive: Number.isInteger(dept.maxActive) ? dept.maxActive : (Number.isInteger(limits.maxActive) ? limits.maxActive : DEFAULT_MAX_ACTIVE),
    staleHours: Number.isFinite(Number(limits.staleHours)) ? Number(limits.staleHours) : DEFAULT_STALE_HOURS,
    cooldownMin: Number.isFinite(Number(limits.retryCooldownMin)) ? Number(limits.retryCooldownMin) : DEFAULT_COOLDOWN_MIN,
    maxRework: Number.isInteger(rework) && rework >= 0 ? rework : DEFAULT_MAX_REWORK,
  }
}

export async function tick(options) {
  const paths = resolvePaths(options)
  const registry = loadRegistry(paths.registry)
  const state = readState(paths.state, paths.legacyState)
  const token = githubToken()
  const now = Date.now()
  const summary = {
    at: new Date(now).toISOString(),
    registry: paths.registry,
    state: paths.state,
    dryRun: Boolean(options.dryRun),
    token: Boolean(token),
    projects: [],
    errors: 0,
  }
  const service = options.dryRun ? null : serviceClient()

  // Локальная на тик защита: метку `in-progress` ставит агент уже после запуска,
  // поэтому issue с метками двух отделов в одном тике иначе ушёл бы двум сессиям.
  // Ключ — `repo#issue`; в множество попадают только запуски, не остановки.
  const taken = new Map()

  for (const { project, dept, note } of pollerDepartments(registry)) {
    const item = {
      id: project.id,
      department: dept.kind,
      departmentTitle: dept.title || dept.kind,
      repo: dept.repo,
      status: 'skipped',
      note: '',
    }
    summary.projects.push(item)

    // Отдел, который не пойдёт в работу, уже назвал причину при отборе:
    // это не ошибка, `summary.errors` не растёт.
    if (note) { item.note = note; continue }

    if (options.repo && dept.repo !== options.repo) { item.note = 'другой репозиторий'; continue }

    // Берём только ступени, закреплённые за OpenCode: репозиторий, где он не
    // выбран ни в одной ступени, поллер не опрашивает вовсе.
    const steps = opencodeSteps(dept.process)
    if (steps.length === 0) {
      item.note = dept.process ? 'opencode не закреплён ни за одной ступенью' : 'процесс отдела не задан'
      continue
    }
    if (!options.force && !inWindow(dept.windows, new Date(now))) { item.note = 'вне рабочего окна'; continue }

    // Каталога нет или он не git-рабочая копия — это причина пропуска, а не
    // ошибка: `ensureDispatcher` упал бы на каждом тике и шумел бы в сводке.
    const workspace = workspaceOf(dept)
    if (!fs.existsSync(workspace) || !fs.existsSync(path.join(workspace, '.git'))) {
      item.note = 'рабочий каталог не найден или без .git: ' + workspace
      continue
    }

    const labels = labelsOf(dept.process)
    const limits = limitsOf(dept)
    const cooldown = options.cooldown || limits.cooldownMin

    let issues
    try {
      issues = await openIssues(dept.repo, token)
    } catch (error) {
      item.status = 'error'
      item.note = 'GitHub: ' + errorText(error)
      summary.errors += 1
      continue
    }

    const picked = pickIssue(issues, labels, now, limits.maxActive, limits.staleHours, steps)
    item.active = picked.active
    item.queued = picked.queued
    if (!picked.candidate) { item.status = 'idle'; item.note = 'готовых задач нет'; continue }
    if (picked.active >= limits.maxActive) { item.status = 'busy'; item.note = 'лимит занят'; continue }

    const takenKey = normalizeKey(dept.repo) + '#' + picked.candidate.issue.number
    if (taken.has(takenKey)) {
      item.issue = picked.candidate.issue.number
      item.status = 'skipped'
      item.note = 'задача уже взята отделом «' + taken.get(takenKey) + '» в этом тике'
      continue
    }

    // Роль ступени должна иметь описание агента в `<config>/agents`; скиллы,
    // которые она разрешает и которые уже разложены, прикрепим к промпту.
    const profile = loadAgentProfile(paths.configDir, picked.candidate.agent)
    picked.candidate.profile = profile
    item.agent = picked.candidate.agent
    item.agentSkills = profile.skills
    if (profile.error) {
      item.status = 'error'
      item.note = profile.error
      summary.errors += 1
      continue
    }

    const issue = picked.candidate.issue
    // Id ступени попадает в бриф и в маркер `<!-- opencode:step:<id> -->`:
    // недопустимый id не подставляем, а останавливаем тик с понятной ошибкой.
    const step = picked.candidate.step
    if (step && step.id != null && !isValidStepId(step.id)) {
      item.status = 'error'
      item.note = 'недопустимый id ступени: ' + JSON.stringify(step.id)
      summary.errors += 1
      continue
    }
    // Модель ступени выбирается по справочнику верхнего уровня `models`. Неизвестное
    // имя — ошибка без запуска сессии: молча откатываться на модель по умолчанию нельзя.
    const chosenModel = stepModelOf(step, registry.models)
    if (chosenModel.error) {
      item.status = 'error'
      item.note = chosenModel.error
      summary.errors += 1
      continue
    }
    const key = project.id + ':' + dept.kind + ':' + issue.number
    const previous = state.last[key]
    if (previous && typeof previous.at === 'number' && now - previous.at < cooldown * 60000) {
      item.status = 'cooldown'
      item.note = '#' + issue.number + ' в паузе после прошлого запуска'
      continue
    }

    const comments = await issueComments(dept.repo, issue.number, token)
    // Маркеры читаем только из комментариев доверенных авторов: посторонний
    // не может подделать вердикт, остановку или историю шагов.
    const history = comments === null ? null : readHistory(trustedComments(comments).map((comment) => comment.body))
    if (history === null) {
      item.status = 'error'
      item.note = 'комментарии #' + issue.number + ' не прочитаны'
      summary.errors += 1
      continue
    }

    // Возврат подтверждает вердикт роли (`fix` — ревью, `red` — тесты), а не факт
    // запуска. Ступень `continue` и дизайн возвратом не считаются никогда.
    const type = isDevelopmentStep(step) ? workOf(history) : 'dev'
    const returns = returnCounts(history)
    const number = returnNumber(history, type)
    item.issue = issue.number
    item.type = type
    item.step = picked.candidate.via
    item.agent = picked.candidate.agent
    item.returns = returns

    try {
      if (exceedsReworkLimit(history, type, limits.maxRework)) {
        // Остановка снимает только незащищённые `when`. Если после неё ступень
        // всё ещё подходит по остатку меток, остановка не разоружает её — честно
        // говорим об ошибке, а не притворяемся остановленными.
        const residual = stopResidualStep(issueLabels(issue), labels, steps)
        if (residual) {
          item.status = 'error'
          item.note = 'остановка не разоружает ступень ' + residual.id + ': все входящие метки защищены'
          summary.errors += 1
          continue
        }
        if (!options.dryRun) {
          const stop = await stopIssue(dept.repo, issue, token, stopText(project, dept, issue, type, labels, step, number, limits.maxRework), issueLabels(issue), labels, steps)
          if (stop && stop.applied === false) {
            // Отказ предохранителя не должен повторяться каждый тик: человек уже
            // позван комментарием-стопом, поэтому ставим паузу как после запуска.
            state.last[key] = { at: now, type }
            item.status = 'error'
            item.note = stop.warning
            summary.errors += 1
            continue
          }
        }
        state.last[key] = { at: now, type, stopped: true }
        item.status = options.dryRun ? 'would-stop' : 'stopped'
        item.note = 'возврат №' + number + ' при лимите ' + limits.maxRework
        continue
      }

      const text = brief(project, dept, picked.candidate, labels, type)
      // Намерение фиксируем до побочного эффекта: сбой dispatch (5xx, обрыв уже
      // после приёма запроса) не должен возвращать задачу второму отделу в этом
      // же тике. В `catch` метку не снимаем.
      taken.set(takenKey, item.departmentTitle)
      if (!options.dryRun) {
        const session = await dispatch(
          service, project, dept, picked.candidate, text, profile, chosenModel.model,
        )
        item.session = session
      }
      state.last[key] = { at: now, type }
      item.status = options.dryRun ? 'would-dispatch' : 'dispatched'
    } catch (error) {
      item.status = 'error'
      item.note = errorText(error)
      summary.errors += 1
    }
  }

  if (!options.dryRun) writeState(paths.state, state)
  return summary
}

function printSummary(summary, asJson) {
  if (asJson) {
    console.log(JSON.stringify(summary))
    return
  }
  const head = 'poller: ' + summary.projects.length + ' отдел(ов), ошибок ' + summary.errors
    + (summary.dryRun ? ' (предпросмотр)' : '') + (summary.token ? '' : ', без токена GitHub')
  console.log(head)
  for (const item of summary.projects) {
    const tail = [item.status, item.issue ? '#' + item.issue : '', item.type || '', item.note || '']
      .filter(Boolean)
      .join(' ')
    console.log('  ' + item.id.padEnd(18) + ' ' + String(item.department || '—').padEnd(16)
      + ' ' + item.repo.padEnd(42) + ' ' + tail)
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function runWatch(options, revision) {
  let stopping = false
  const stop = () => { stopping = true }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  const interval = options.interval * 1000
  while (!stopping) {
    const summary = await tick(options)
    summary.revision = revision && revision.ok ? revision.commit : null
    printSummary(summary, options.json)
    if (stopping) break
    const until = Date.now() + interval
    while (!stopping && Date.now() < until) {
      await delay(Math.min(1000, until - Date.now()))
    }
  }
  return 0
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error('poller: ' + errorText(error))
    console.error('справка: node opencode/poller.mjs --help')
    return 2
  }
  if (options.help) {
    printHelp()
    return 0
  }

  // Ревизию развёрнутой копии печатаем в старте: при `--json` она уходит в
  // сводку (`revision`), а не отдельной строкой, чтобы не ломать разбор вывода.
  const revision = deployedRevision()
  if (!options.json) console.log(revision.text)

  if (options.watch) return runWatch(options, revision)
  const summary = await tick(options)
  summary.revision = revision.ok ? revision.commit : null
  printSummary(summary, options.json)
  return summary.errors === 0 ? 0 : 1
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : ''
const self = fileURLToPath(import.meta.url)
export const isMain = invoked !== '' && invoked.toLowerCase() === self.toLowerCase()

if (isMain) {
  process.exitCode = await main()
}
