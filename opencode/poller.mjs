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
//   1. берёт каждый проект, у которого отдел `kind: development` включён и
//      содержит `repo`;
//   2. берёт ступени процесса отдела (`process.steps`), закреплённые за
//      OpenCode (`agent: "opencode"`, `enabled: true`). Если таких ступеней нет —
//      репозиторий не опрашивается: поллер работает только там, где его выбрали;
//   3. если сейчас не рабочее окно отдела (`windows`), проект пропускается;
//   4. GET /repos/{repo}/issues?state=open и выбирает кандидата по входящим
//      меткам закреплённых ступеней (`when`/`unless`, имена — из `process.tags`);
//   5. читает комментарии и считает возвраты по скрытым маркерам;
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
const DEFAULT_INTERVAL_SECONDS = 5 * 60
const STATE_VERSION = 1
const SELF_DIR = path.dirname(fileURLToPath(import.meta.url))

const AGENTS = { backend: 'dev-backend', frontend: 'dev-frontend', fullstack: 'dev-fullstack' }
const DEV_ROLES = new Set(Object.values(AGENTS))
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
    'Один тик поллера: обходит репозитории отделов development из projects.json.',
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

/** Пары «проект + его отдел development», которые вообще имеют право работать. */
export function developmentDepartments(registry) {
  const result = []
  for (const project of registry.projects || []) {
    for (const dept of project.departments || []) {
      if (dept.kind !== 'development') continue
      if (dept.enabled === false) continue
      if (typeof dept.repo !== 'string' || dept.repo.trim() === '') continue
      result.push({ project, dept })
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

/** Имена меток отдела: умолчания, поверх — process.labels, поверх — process.tags. */
export function labelsOf(process) {
  const labels = Object.assign({}, DEFAULT_LABELS)
  if (process && process.labels && typeof process.labels === 'object') {
    for (const [key, value] of Object.entries(process.labels)) {
      if (typeof value === 'string' && value.trim() !== '') labels[key] = value
    }
  }
  if (process && Array.isArray(process.tags)) {
    for (const tag of process.tags) {
      if (tag && typeof tag.key === 'string' && typeof tag.name === 'string' && tag.name) {
        labels[tag.key] = tag.name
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

/** Вид работы для задания и журнала: доработка с тестов, с ревью или обычная. */
export function stepType(step) {
  const when = step && Array.isArray(step.when) ? step.when : []
  if (when.includes('failed')) return 'test'
  if (when.includes('review')) return 'review'
  return 'dev'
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
      // Макет ещё рисуется — в разработку такую задачу отдавать рано.
      if (has(labels.mockup) && !(candidate.when || []).includes('mockup')) return false
      return Boolean(stepAgent(candidate, names, labels))
    })
    if (!step) continue

    const agent = stepAgent(step, names, labels)
    if (!agent) continue
    candidates.push({ issue, agent, via: step.id, step, type: stepType(step) })
  }

  return { active, candidate: candidates[0] || null, queued: candidates.length }
}

/** Счётчики возвратов по маркерам в комментариях; null — комментарии не прочитаны. */
export function readCounters(bodies) {
  if (!Array.isArray(bodies)) return null
  let stopAt = -1
  for (let index = 0; index < bodies.length; index += 1) {
    if (/opencode:stop/.test(bodies[index] || '')) stopAt = index
  }
  const counters = { dev: 0, review: 0, test: 0 }
  for (let index = stopAt + 1; index < bodies.length; index += 1) {
    const body = bodies[index] || ''
    let ours = false
    const run = /opencode:run:(dev|review|test)/g
    let match
    while ((match = run.exec(body)) !== null) {
      counters[match[1]] += 1
      ours = true
    }
    if (ours) continue
    // Комментарии, написанные до появления маркеров, тоже считаются.
    if (/тестировщик|вердикт\s+RED/i.test(body)) counters.test += 1
    else if (/возврат[а-яё]*\s*(?:№|#)\s*\d+/i.test(body) && /вернул|комментари[а-яё]*\s+PR|ревью/i.test(body)) counters.review += 1
  }
  return counters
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
  return result.body.map((comment) => comment.body || '')
}

async function stopIssue(repo, issue, token, text) {
  if (!token) throw new Error('нет токена GitHub: снять метки и написать комментарий нельзя')
  const labels = await githubJson('https://api.github.com/repos/' + repo + '/issues/' + issue.number + '/labels', token, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ labels: [] }),
  })
  if (!labels.ok) throw new Error('снятие меток: HTTP ' + labels.status)
  const comment = await githubJson('https://api.github.com/repos/' + repo + '/issues/' + issue.number + '/comments', token, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ body: text }),
  })
  if (!comment.ok) throw new Error('комментарий: HTTP ' + comment.status)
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
  const normalize = (value) => String(value).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  return normalize(current) === normalize(workspace)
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

async function ensureDispatcher(service, project, dept) {
  const workspace = dept.workspace || dept.directory
  if (!workspace) throw new Error('у отдела нет workspace')
  if (!fs.existsSync(workspace)) throw new Error('каталог проекта не найден: ' + workspace)
  const title = 'GitHub: ' + (project.title || project.id) + ' — диспетчер'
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

async function dispatch(service, project, dept, candidate, text, profile) {
  const parent = await ensureDispatcher(service, project, dept)
  const title = 'GitHub #' + candidate.issue.number + ' — ' + String(candidate.issue.title || '').slice(0, 80)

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
    model: modelOf(),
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

export function brief(project, dept, candidate, labels, type) {
  const issue = candidate.issue
  const workspace = dept.workspace || dept.directory
  const base = dept.base || 'main'
  const worktree = path.join(workspace + '-worktrees', 'issue-' + issue.number)
  const areas = dept.areas || {}
  const backend = Array.isArray(areas.backend) && areas.backend.length > 0 ? areas.backend.join(', ') : '—'
  const frontend = Array.isArray(areas.frontend) && areas.frontend.length > 0 ? areas.frontend.join(', ') : '—'
  const lines = []

  lines.push('Задача #' + issue.number + ' — ' + issue.title)
  lines.push('Проект: ' + project.id + ' | ' + dept.repo + (issue.html_url ? ' | ' + issue.html_url : ''))
  lines.push('Метки сейчас: ' + issueLabels(issue).join(', '))
  const profile = (candidate && candidate.profile) || null
  lines.push('Роль: ' + (candidate.agent || '—')
    + (profile && profile.skills.length > 0 ? ' · скиллы: ' + profile.skills.join(', ') : ''))
  lines.push('')

  if (type === 'test') {
    lines.push('ПРИЧИНА: тестировщик вернул задачу (' + labels.failed + '). Замечания и воспроизведение — в комментариях к issue и к PR. Закрой именно их, а не переделывай задачу заново.')
    lines.push('Это единственный разрешённый возврат с тестов: следующий вернёт задачу человеку.')
    lines.push('')
  } else if (type === 'review') {
    lines.push('ЭТО ДОРАБОТКА ПОСЛЕ КОД-РЕВЬЮ. Сделай минимальные правки по замечаниям ревьюера, без переписывания задачи.')
    lines.push('Это единственный разрешённый возврат с ревью: следующий вернёт задачу человеку.')
    lines.push('')
  }

  const step = (candidate && candidate.step) || null
  const role = (candidate && candidate.agent) || ''
  const dropNames = labelNames(step && step.drop, labels)
  const putNames = labelNames(step && step.put, labels)
  // Метки, которыми ступень забирает задачу: `put` из документа процесса,
  // а если он пуст — прежний `progress`.
  const takenNames = putNames.length > 0 ? putNames : [labels.progress]
  const drop = dropNames.map(quote).join(' и ')
  const reserve = 'labels = ВСЕ текущие метки issue'
    + (dropNames.length > 0 ? ', МИНУС ' + drop : '')
    + ', ПЛЮС ' + takenNames.map(quote).join(' и ') + '.'
  lines.push('ПЕРВЫМ ДЕЛОМ, до любого кода:')
  lines.push('1) Оставь в issue #' + issue.number + ' короткий комментарий, что берёшь задачу в работу. В КОНЦЕ комментария добавь ровно эту строку: <!-- opencode:run:' + type + ' -->')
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
  lines.push(role === 'devops-delivery'
    ? '- Слей PR merge-коммитом, ветку задачи убери; чужие ветки и worktree не трогай.'
    : '- PR не сливать, в ' + base + ' не пушить, чужие ветки и worktree не трогать, чужой браузер не закрывать.')
  lines.push('- Чего нет в постановке — не выдумывать: вопрос в комментарии к issue.')
  lines.push('')
  lines.push('ГОТОВО, КОГДА')
  if (DEV_ROLES.has(role)) {
    lines.push('- Изменения закоммичены, ветка запушена, PR обновлён (или открыт, если его ещё не было) — обычный, не черновик, в ' + base + ', с "Closes #' + issue.number + '" в теле.')
    lines.push('- Активных PR по задаче ровно один: второй не открывай.')
  } else if (role === 'tester') {
    lines.push('- Затронутые слои прогнаны, артефакты на месте, в сессии ровно одна строка вердикта.')
  } else if (role === 'code-review') {
    lines.push('- Первой строкой вердикт: SHIP, FIX: <n> или BLOCKED.')
  } else if (role === 'devops-delivery') {
    lines.push('- CI зелёный, PR слит merge-коммитом, ветка задачи убрана.')
  }
  lines.push('- ' + transitionText(role, takenNames, labels))
  if (DEV_ROLES.has(role)) lines.push('- В отчёт: изменённые файлы, точные команды проверок, что НЕ проверено.')
  lines.push('')
  lines.push('ЕСЛИ НЕ ПОЛУЧИЛОСЬ')
  lines.push('- Комментарий в issue с тем, что мешает; убери ' + takenNames.map(quote).join(' и ')
    + (dropNames.length > 0 ? ' и НЕ возвращай ' + drop : '')
    + ' — иначе поллер возьмёт задачу снова. Метку вернёт человек.')
  return lines.join('\n')
}

/**
 * Переход меток после работы ступени. Берётся из роли: у разработки — ревью,
 * у ревью — тест, у теста — `tested`/`test-failed`, у слияния — `merged`.
 * Снимаются метки, которыми ступень взяла задачу (`put`, иначе `progress`).
 */
export function transitionText(role, takenNames, labels) {
  const take = takenNames.map(quote).join(' и ')
  const add = (key) => quote(labels[key])
  if (role === 'tester') {
    return 'Метки: убрать ' + take + '; GREEN → добавить ' + add('ok')
      + ', RED → добавить ' + add('failed') + '. Вердикт — комментарием в issue.'
  }
  if (role === 'code-review') {
    return 'Метки: убрать ' + take + '; SHIP → добавить ' + add('test')
      + ', FIX → добавить ' + add('dev') + ' (остальные сохранить).'
  }
  if (role === 'devops-delivery') {
    return 'Метки: убрать ' + take + ', добавить ' + add('merged') + ' (остальные сохранить).'
  }
  if (role === 'design') {
    return 'Метки: убрать ' + take + ', добавить ' + add('mockupsReady') + ' (остальные сохранить).'
  }
  return 'Метки: убрать ' + take + ', добавить ' + add('review') + ' (остальные сохранить).'
}

function stopText(project, dept, issue, type, labels, step) {
  const kind = type === 'test' ? 'с тестирования' : 'с код-ревью'
  const incoming = labelNames(step && step.when, labels)
  const back = incoming.length > 0 ? incoming.map(quote).join(' или ') : quote(labels.dev)
  return [
    'Задача #' + issue.number + ' — ' + issue.title,
    'Проект: ' + project.id + ' | ' + dept.repo + (issue.html_url ? ' | ' + issue.html_url : ''),
    '',
    'СТОП: второй возврат ' + kind + '. Лимит — один возврат с ревью и один с тестов, он исчерпан.',
    'Метки сняты, автоматически задача больше не берётся. Нужен человек: посмотрите PR и замечания, верните метку ' + back + ', чтобы запустить новый цикл.',
    '',
    '<!-- opencode:stop -->',
  ].join('\n')
}

// ── состояние ───────────────────────────────────────────────────────────────

function readState(file, fallback) {
  for (const candidate of [file, fallback].filter(Boolean)) {
    try {
      const raw = JSON.parse(stripBom(fs.readFileSync(candidate, 'utf8')))
      if (!raw || typeof raw !== 'object' || typeof raw.last !== 'object' || raw.last === null) {
        return { version: STATE_VERSION, last: {} }
      }
      return { version: STATE_VERSION, last: raw.last }
    } catch {
      // Файла ещё нет (или он битый) — пробуем следующее место.
    }
  }
  return { version: STATE_VERSION, last: {} }
}

function writeState(file, state) {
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
  return {
    maxActive: Number.isInteger(dept.maxActive) ? dept.maxActive : (Number.isInteger(limits.maxActive) ? limits.maxActive : DEFAULT_MAX_ACTIVE),
    staleHours: Number.isFinite(Number(limits.staleHours)) ? Number(limits.staleHours) : DEFAULT_STALE_HOURS,
    cooldownMin: Number.isFinite(Number(limits.retryCooldownMin)) ? Number(limits.retryCooldownMin) : DEFAULT_COOLDOWN_MIN,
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

  for (const { project, dept } of developmentDepartments(registry)) {
    const item = { id: project.id, repo: dept.repo, status: 'skipped', note: '' }
    summary.projects.push(item)

    if (options.repo && dept.repo !== options.repo) { item.note = 'другой репозиторий'; continue }

    // Берём только ступени, закреплённые за OpenCode: репозиторий, где он не
    // выбран ни в одной ступени, поллер не опрашивает вовсе.
    const steps = opencodeSteps(dept.process)
    if (steps.length === 0) {
      item.note = dept.process ? 'opencode не закреплён ни за одной ступенью' : 'процесс отдела не задан'
      continue
    }
    if (!options.force && !inWindow(dept.windows, new Date(now))) { item.note = 'вне рабочего окна'; continue }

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
    const key = project.id + ':' + issue.number
    const previous = state.last[key]
    if (previous && typeof previous.at === 'number' && now - previous.at < cooldown * 60000) {
      item.status = 'cooldown'
      item.note = '#' + issue.number + ' в паузе после прошлого запуска'
      continue
    }

    const bodies = await issueComments(dept.repo, issue.number, token)
    const counters = readCounters(bodies)
    if (counters === null) {
      item.status = 'error'
      item.note = 'комментарии #' + issue.number + ' не прочитаны'
      summary.errors += 1
      continue
    }

    // Возврат с ревью/тестов задаёт сама ступень. Обычная ступень, по которой
    // уже были запуски, — это доработка: второй такой запуск человек и стопит.
    const previousRuns = counters.dev + counters.review + counters.test
    const type = picked.candidate.type === 'dev' && previousRuns > 0
      ? 'review'
      : (picked.candidate.type || 'dev')
    item.issue = issue.number
    item.type = type
    item.step = picked.candidate.via
    item.agent = picked.candidate.agent
    item.counters = counters

    try {
      if (counters[type] >= 1) {
        if (!options.dryRun) await stopIssue(dept.repo, issue, token, stopText(project, dept, issue, type, labels, picked.candidate.step))
        state.last[key] = { at: now, type, stopped: true }
        item.status = options.dryRun ? 'would-stop' : 'stopped'
        item.note = 'второй возврат: ' + type
        continue
      }

      const text = brief(project, dept, picked.candidate, labels, type)
      if (!options.dryRun) {
        const session = await dispatch(service, project, dept, picked.candidate, text, profile)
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
    console.log('  ' + item.id.padEnd(18) + ' ' + item.repo.padEnd(42) + ' ' + tail)
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function runWatch(options) {
  let stopping = false
  const stop = () => { stopping = true }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  const interval = options.interval * 1000
  while (!stopping) {
    const summary = await tick(options)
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

  if (options.watch) return runWatch(options)
  const summary = await tick(options)
  printSummary(summary, options.json)
  return summary.errors === 0 ? 0 : 1
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : ''
const self = fileURLToPath(import.meta.url)
export const isMain = invoked !== '' && invoked.toLowerCase() === self.toLowerCase()

if (isMain) {
  process.exitCode = await main()
}
