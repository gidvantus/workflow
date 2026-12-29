#!/usr/bin/env node
// «Куда идёт расход»: суточная разбивка шагов OpenCode по категориям действий.
//
// Каждые пять минут собрать шаги OpenCode за сегодня и вчера (по локальному дню
// `message.time.created`) и отправить снимок суток на веб:
//   POST /api/projects/{projectId}/usage-actions  с заголовком `X-Registry-Token`
//   { spent_on: 'ГГГГ-ММ-ДД', items: [{ agent, category, steps, tokens: { in, out,
//     cacheRead, cacheWrite } }],
//     shell_actions: [{ agent, action, steps, tokens: { in, out, cacheRead,
//     cacheWrite } }] }
// Веб заменяет сутки целиком в одной транзакции, поэтому повторный тик с тем же
// снимком не задваивает строки; сборщик помнит отпечаток последнего отправленного
// снимка дня и молчит, пока данные не изменились.
//
// `shell_actions` — детализация shell-шагов по виду действия (`read`, `write`,
// `utility`, `other`). Класс считается по первой содержательной команде первого
// shell/bash-вызова шага; полная строка команды никуда не пишется и не передаётся.
//
// Источник — тот же локальный сервер OpenCode, что у `expenses.mjs`:
//   GET /api/project                 — каталоги проектов;
//   GET /api/session                 — сессии с `projectID`;
//   GET /api/session/{id}/message    — ходы ассистента с `tokens` и временем.
// Привязка сессии к проекту веба — по `repo_url` через `git remote get-url origin`
// каталога, как в `expenses.mjs`; общие функции импортируются оттуда.
//
// Шаг — сообщение ассистента с `tokens` и временем. Категория — категория **первого**
// tool-вызова в `content`; шаг без tool-вызовов — `answer`. Токены шага целиком идут
// одной категории: `in = input`, `out = output + reasoning`, `cacheRead = cache.read`,
// `cacheWrite = cache.write`. Это оценка, а не точный факт: при нескольких инструментах
// в одном шаге спорный шаг относится к первому.
//
// Состояние `<config>/workflow/opencode/usage-actions.json` версии 2:
//   { version: 2, sent: { 'ГГГГ-ММ-ДД': { '<projectId>': '<отпечаток>' } } }
// Состояние другой версии читается как пустое: после обновления сборщика сегодняшние
// и вчерашние сутки отправятся один раз заново и допишут детализацию.
// Успех `2xx` записывает отпечаток; `401`, `408`, `429`, `5xx` и сеть — ошибка, повтор
// на следующем тике; прочие `4xx` — `skipped` с причиной, тик не валится. Старые дни
// (> 14) чистятся. `--dry-run` ничего не шлёт и состояние не пишет.
//
// Запуск:
//   node opencode/usage-actions.mjs                  # один тик: сегодня и вчера
//   node opencode/usage-actions.mjs --dry-run        # показать снимки без POST
//   node opencode/usage-actions.mjs --day 2026-12-28 # ровно один указанный день
//   node opencode/usage-actions.mjs --json
//   node opencode/usage-actions.mjs --watch          # повторять каждые 5 минут
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import {
  addDays,
  addTokens,
  contractTokens,
  dayKey,
  dayStart,
  emptyTokens,
  errorText,
  gitAvailable,
  isDay,
  loadOpencode,
  normalizeRepo,
  opencodeProjectOf,
  repoOfDirectory,
  resolveConfigDir,
  serviceClient,
  stripBom,
  webJson,
  webUrl,
} from './expenses.mjs'
import { resolveSettings } from './sync.mjs'

const STATE_VERSION = 2
const KEEP_SENT_DAYS = 14
const DEFAULT_INTERVAL_SECONDS = 5 * 60
const AGENT_MAX_LENGTH = 50

// Списки команд для классификации shell-действий. Регистр не важен, путь и `.exe`
// отбрасываются до сравнения. Это эвристика по первому содержательному сегменту.
const SHELL_READ_COMMANDS = new Set([
  'get-content', 'gc', 'cat', 'type', 'get-childitem', 'gci', 'dir', 'ls',
  'select-string', 'findstr', 'grep', 'rg', 'get-item', 'gi', 'test-path',
  'get-filehash', 'get-itemproperty', 'head', 'tail', 'less', 'more', 'wc',
  'stat', 'tree',
])
const SHELL_WRITE_COMMANDS = new Set([
  'set-content', 'sc', 'add-content', 'ac', 'out-file', 'new-item', 'ni',
  'mkdir', 'md', 'copy-item', 'cpi', 'copy', 'cp', 'move-item', 'mi', 'mv',
  'move', 'remove-item', 'ri', 'del', 'rm', 'rmdir', 'rename-item', 'rni',
  'ren', 'clear-content', 'clc', 'set-itemproperty', 'tee-object', 'tee',
  'export-csv', 'export-clixml', 'touch', 'ln',
])
const SHELL_SERVICE_COMMANDS = new Set([
  'cd', 'set-location', 'sl', 'pushd', 'push-location', 'popd', 'pop-location',
  'chcp', 'start-sleep', 'sleep',
])
const SHELL_KEYWORDS = new Set([
  'if', 'else', 'elseif', 'foreach', 'for', 'while', 'do', 'try', 'catch',
  'finally', 'switch', 'function', 'filter', 'param', 'return', 'exit', 'throw',
  'break', 'continue', 'begin', 'process', 'end', 'write-output', 'write-host',
  'echo',
])

function resolvePaths(options) {
  const configDir = resolveConfigDir(options.configDir)
  return {
    configDir,
    // Состояние по умолчанию — рядом с рабочей копией OpenCode: там же лежит
    // `expenses.json`, который пишет deploy.
    state: options.state
      ? path.resolve(options.state)
      : path.join(configDir, 'workflow', 'opencode', 'usage-actions.json'),
    service: options.service
      ? path.resolve(options.service)
      : path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json'),
  }
}

// ── категории и агент ───────────────────────────────────────────────────────

// Таблица «инструмент → категория». Всё, чего здесь нет (question, execute,
// todowrite и новые инструменты), попадает в `other`; шаг без инструментов — `answer`.
const TOOL_CATEGORIES = new Map([
  ['read', 'research'],
  ['grep', 'research'],
  ['glob', 'research'],
  ['list', 'research'],
  ['edit', 'edit'],
  ['write', 'edit'],
  ['patch', 'edit'],
  ['shell', 'shell'],
  ['bash', 'shell'],
  ['skill', 'skill'],
  ['webfetch', 'web'],
  ['websearch', 'web'],
  ['subagent', 'subagent'],
  ['task', 'subagent'],
])

/** Категория одного инструмента: GitHub — по префиксу имени, остальное — по таблице. */
export function toolCategory(name) {
  const tool = typeof name === 'string' ? name : ''
  if (tool.startsWith('github_') || tool.startsWith('mcp__github__')) return 'github'
  return TOOL_CATEGORIES.get(tool) || 'other'
}

/** Категория шага: первый tool-вызов в `content` по порядку, без вызовов — `answer`. */
export function stepCategory(message) {
  const content = message && Array.isArray(message.content) ? message.content : []
  for (const part of content) {
    if (part && typeof part === 'object' && part.type === 'tool') {
      return toolCategory(part.name)
    }
  }
  return 'answer'
}

/** Разбить строку команды на сегменты верхнего уровня вне кавычек. */
function splitShellSegments(command) {
  const segments = []
  let current = ''
  let quote = null
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (quote !== null) {
      current += char
      if (char === '`' && quote === '"' && index + 1 < command.length) {
        current += command[index + 1]
        index += 1
        continue
      }
      if (char === quote) {
        if (command[index + 1] === quote) {
          current += command[index + 1]
          index += 1
          continue
        }
        quote = null
      }
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      current += char
      continue
    }
    if (char === ';') {
      segments.push(current)
      current = ''
      continue
    }
    if (char === '\n' || char === '\r') {
      if (char === '\r' && command[index + 1] === '\n') index += 1
      segments.push(current)
      current = ''
      continue
    }
    if (
      (char === '&' && command[index + 1] === '&')
      || (char === '|' && command[index + 1] === '|')
    ) {
      segments.push(current)
      current = ''
      index += 1
      continue
    }
    current += char
  }
  segments.push(current)
  return segments
}

/** Первое слово сегмента до пробела или `|`; путь и `.exe` отбрасываются. */
function shellCommandWord(segment) {
  let work = segment.trim()
  let hadCallOperator = false
  while (work.startsWith('&')) {
    hadCallOperator = true
    work = work.slice(1).trimStart()
  }
  if (!work) return { word: '', token: '', hadCallOperator }
  let token = ''
  if (work.startsWith("'") || work.startsWith('"')) {
    const quote = work[0]
    const end = work.indexOf(quote, 1)
    if (end === -1) {
      token = work.slice(1)
    } else {
      token = work.slice(1, end)
    }
    if (!hadCallOperator) return { word: '', token: '', hadCallOperator, quoted: true }
  } else {
    const match = /^[^\s|]+/.exec(work)
    token = match ? match[0] : work
  }
  token = token.trim()
  if ((token.startsWith("'") && token.endsWith("'")) || (token.startsWith('"') && token.endsWith('"'))) {
    token = token.slice(1, -1)
  }
  const base = token.split(/[\\/]/).pop() || ''
  const word = base.replace(/\.exe$/i, '').toLowerCase()
  return { word, token, hadCallOperator }
}

/** Литерал или выражение справа от присваивания — не команда. */
function shellAssignmentValueIsNotCommand(right) {
  if (right === '') return true
  const first = right[0]
  if ("$@[](){}'\"`".includes(first)) return true
  if (/[0-9]/.test(first)) return true
  if ((first === '-' || first === '+') && /[0-9]/.test(right[1] || '')) return true
  return false
}

/**
 * Вид shell-действия по строке команды: `read`, `write`, `utility` или `other`.
 *
 * Классифицируется первый содержательный сегмент верхнего уровня: служебные команды
 * (`cd`, `Start-Sleep`…) и присваивания-значения пропускаются, а присваивание с
 * командой справа (`$t = Get-ChildItem …`) классифицируется по этой команде. Полная
 * строка команды никуда не сохраняется и не передаётся — наружу уходит только класс.
 */
export function shellAction(command) {
  if (typeof command !== 'string') return 'other'
  const text = command.trim()
  if (text === '') return 'other'
  for (const rawSegment of splitShellSegments(text)) {
    let segment = rawSegment.trim()
    if (segment === '') continue
    const assignment = /^(?:\[[^\]]+\]\s*)?\$[A-Za-z_][A-Za-z0-9_:]*\s*=(?!=)\s*/.exec(segment)
    if (assignment) {
      const right = segment.slice(assignment[0].length).trim()
      if (shellAssignmentValueIsNotCommand(right)) continue
      segment = right
    }
    let work = segment.trim()
    let hadCallOperator = false
    while (work.startsWith('&')) {
      hadCallOperator = true
      work = work.slice(1).trimStart()
    }
    if (work === '') continue
    const first = work[0]
    if ("$@([{".includes(first)) return 'other'
    if ((first === "'" || first === '"') && !hadCallOperator) return 'other'
    if (/[0-9]/.test(first)) return 'other'
    const { word, token, quoted } = shellCommandWord(segment)
    if (quoted) return 'other'
    if (word === '') return 'other'
    if (/^[$@(\[{"'0-9]/.test(token)) return 'other'
    if (SHELL_SERVICE_COMMANDS.has(word)) continue
    if (SHELL_READ_COMMANDS.has(word)) return 'read'
    if (SHELL_WRITE_COMMANDS.has(word)) return 'write'
    if (SHELL_KEYWORDS.has(word)) return 'other'
    return 'utility'
  }
  return 'other'
}

/** Первый shell/bash-вызов шага и его класс действия; без команды — `other`. */
function shellActionOfStep(message) {
  const content = message && Array.isArray(message.content) ? message.content : []
  for (const part of content) {
    if (!part || typeof part !== 'object' || part.type !== 'tool') continue
    if (part.name !== 'shell' && part.name !== 'bash') continue
    const input = part.state && typeof part.state === 'object' ? part.state.input : null
    const command = input && typeof input === 'object' ? input.command : undefined
    return shellAction(command)
  }
  return 'other'
}

/** Слаг агента сообщения: нижний регистр, недопустимые символы → `-`, пусто → `unknown`. */
export function agentSlug(raw) {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (!text) return 'unknown'
  const slug = text
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug ? slug.slice(0, AGENT_MAX_LENGTH) : 'unknown'
}

/** Токены сообщения в контрактной форме (`in`, `out`, `cacheRead`, `cacheWrite`). */
export function messageTokens(raw) {
  return contractTokens(addTokens(emptyTokens(), raw))
}

function volumeOf(tokens) {
  return tokens.in + tokens.out + tokens.cacheRead + tokens.cacheWrite
}

/** Сравнение строк по ASCII: порядок строк снимка не зависит от локали машины. */
function byText(left, right) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

// ── состояние ───────────────────────────────────────────────────────────────

function normalizeSent(raw) {
  const sent = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return sent
  for (const [day, projects] of Object.entries(raw)) {
    if (!isDay(day) || !projects || typeof projects !== 'object' || Array.isArray(projects)) continue
    const row = {}
    for (const [projectId, fingerprint] of Object.entries(projects)) {
      if (typeof fingerprint !== 'string' || fingerprint === '') continue
      row[projectId] = fingerprint
    }
    sent[day] = row
  }
  return sent
}

function readState(file) {
  try {
    const raw = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { version: STATE_VERSION, sent: {} }
    }
    // Состояние другой версии несовместимо: отпечатки сбрасываются, сутки
    // переотправятся один раз с новой формой снимка.
    const sent = raw.version === STATE_VERSION ? normalizeSent(raw.sent) : {}
    return { version: STATE_VERSION, sent }
  } catch {
    return { version: STATE_VERSION, sent: {} }
  }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const document = { version: STATE_VERSION, sent: state.sent || {} }
  const temporary = file + '.tmp'
  fs.writeFileSync(temporary, JSON.stringify(document, null, 2) + '\n')
  fs.renameSync(temporary, file)
}

function pruneSent(state, today) {
  const cutoff = addDays(today, -KEEP_SENT_DAYS)
  let changed = false
  for (const day of Object.keys(state.sent)) {
    if (day < cutoff) {
      delete state.sent[day]
      changed = true
    }
  }
  return changed
}

/** Отпечаток снимка: одинаковый набор строк — одинаковый хеш, порядок строк стабилен. */
export function fingerprintOf(payload) {
  return crypto.createHash('sha1').update(JSON.stringify(payload)).digest('hex')
}

// ── веб ─────────────────────────────────────────────────────────────────────

function defaultDeps(options, paths, settings) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const origin = new URL(settings.apiUrl).origin
  const token = settings.token || null
  return {
    fetchImpl,
    serviceFile: paths.service,
    loadWebProjects: async () => {
      const response = await webJson(webUrl(origin, '/api/projects'), token, fetchImpl)
      if (response.status !== 200 || !Array.isArray(response.body)) {
        throw new Error('проекты веба: HTTP ' + response.status)
      }
      return response.body
    },
    postUsageActions: async (projectId, body) => {
      const response = await fetchImpl(webUrl(origin, '/api/projects/' + projectId + '/usage-actions'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { 'X-Registry-Token': token } : {}),
        },
        body: JSON.stringify(body),
      })
      const text = await response.text()
      let parsed = null
      try { parsed = text ? JSON.parse(text) : null } catch { /* не JSON */ }
      return { status: response.status, body: parsed }
    },
  }
}

// ── тик ─────────────────────────────────────────────────────────────────────

function unmappedPlace(session, resolved) {
  return (session && session.location && session.location.directory)
    || (resolved && resolved.project && resolved.project.canonical)
    || (session && session.projectID)
    || null
}

/**
 * Один тик: собрать шаги OpenCode за сегодня и вчера и отправить изменившиеся снимки.
 *
 * `options.deps` — подмена сети, OpenCode и git для тестов:
 * `{ loadWebProjects, loadOpencode, postUsageActions, repoOf, service }`.
 */
export async function tick(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date()
  const paths = resolvePaths(options)
  const settings = options.settings || resolveSettings(options)
  const state = readState(paths.state)
  const result = {
    at: now.toISOString(),
    dryRun: Boolean(options.dryRun),
    state: paths.state,
    days: [],
    unmapped: [],
    note: '',
    error: null,
  }

  if (options.day && !isDay(options.day)) {
    result.error = 'день указывается как ГГГГ-ММ-ДД'
    return result
  }
  const today = dayKey(now)
  const plannedDays = options.day ? [options.day] : [addDays(today, -1), today]

  let deps
  try {
    deps = defaultDeps(options, paths, settings)
  } catch (error) {
    result.error = errorText(error)
    return result
  }
  for (const key of ['loadWebProjects', 'postUsageActions']) {
    if (options.deps && typeof options.deps[key] === 'function') deps[key] = options.deps[key]
  }
  const repoOf = options.deps && typeof options.deps.repoOf === 'function'
    ? options.deps.repoOf
    : repoOfDirectory

  let webProjects
  try {
    webProjects = await deps.loadWebProjects()
    if (!Array.isArray(webProjects) || webProjects.length === 0) {
      result.error = 'в вебе нет проектов — разбивка не отправлена'
      return result
    }
  } catch (error) {
    result.error = errorText(error)
    return result
  }

  // Цель — проект веба по `repo_url`; один и тот же репозиторий у двух строк —
  // аномалия веба, берём первую, как `expenses.mjs`.
  const targets = new Map()
  for (const project of webProjects) {
    const repo = normalizeRepo(project && project.repo_url)
    if (!repo || targets.has(repo)) continue
    targets.set(repo, { project })
  }

  const plannedSet = new Set(plannedDays)
  const earliest = dayStart(plannedDays[0])
  const latestEnd = dayStart(addDays(plannedDays[plannedDays.length - 1], 1))

  let opencode
  try {
    const opencodeDeps = options.deps || {}
    if (typeof opencodeDeps.loadOpencode === 'function') {
      opencode = await opencodeDeps.loadOpencode(earliest)
    } else {
      const service = opencodeDeps.service || serviceClient(deps.serviceFile)
      opencode = await loadOpencode(service, earliest, deps.fetchImpl)
    }
  } catch (error) {
    result.error = errorText(error)
    return result
  }

  const injectedRepo = options.deps && typeof options.deps.repoOf === 'function'
  if (!injectedRepo && (opencode.sessions || []).length > 0 && !gitAvailable()) {
    result.error = 'git не найден — привязать сессии к проектам нельзя, разбивка не отправлена'
    return result
  }

  const projects = Array.isArray(opencode.projects) ? opencode.projects : []
  const repoCache = new Map()
  const projectOf = (session) => {
    const project = opencodeProjectOf(session, projects)
    const canonical = project ? project.canonical
      : (session && session.location && session.location.directory) || null
    if (!canonical) return null
    const key = project ? project.id : String(canonical)
    if (!repoCache.has(key)) repoCache.set(key, normalizeRepo(repoOf(canonical)))
    return { project: project || { id: key, canonical }, repo: repoCache.get(key) }
  }

  const usage = new Map()
  const unmapped = new Map()
  const bucketOf = (day, project) => {
    let byProject = usage.get(day)
    if (!byProject) {
      byProject = new Map()
      usage.set(day, byProject)
    }
    let entry = byProject.get(project.id)
    if (!entry) {
      entry = { project, cells: new Map(), shellCells: new Map() }
      byProject.set(project.id, entry)
    }
    return entry
  }

  for (const session of opencode.sessions || []) {
    const updated = session && session.time && typeof session.time.updated === 'number'
      ? session.time.updated
      : null
    if (updated !== null && updated < earliest) continue
    const created = session && session.time && typeof session.time.created === 'number'
      ? session.time.created
      : null
    if (created !== null && created >= latestEnd) continue
    const resolved = projectOf(session)
    if (!resolved) {
      const place = unmappedPlace(session, resolved)
      if (place) unmapped.set(place, (unmapped.get(place) || 0) + 1)
      continue
    }
    const target = targets.get(resolved.repo)
    if (!target) {
      const place = unmappedPlace(session, resolved)
      if (place) unmapped.set(place, (unmapped.get(place) || 0) + 1)
      continue
    }

    let messages
    try {
      messages = await opencode.messagesOf(session)
    } catch (error) {
      result.error = 'ходы сессии ' + session.id + ': ' + errorText(error)
      return result
    }
    for (const message of Array.isArray(messages) ? messages : []) {
      if (!message || typeof message !== 'object') continue
      if (message.type !== 'assistant') continue
      if (!message.tokens || typeof message.tokens !== 'object') continue
      const moment = message.time && message.time.created
      if (typeof moment !== 'number') continue
      const day = dayKey(new Date(moment))
      if (!plannedSet.has(day)) continue
      const tokens = messageTokens(message.tokens)
      // Шаг с нулевым объёмом не входит ни в `steps`, ни в токены: обе таблицы
      // (`items` и `shell_actions`) считают шаги одинаково, и инвариант сумм держится.
      if (volumeOf(tokens) === 0) continue
      const agent = agentSlug(message.agent)
      const category = stepCategory(message)
      const entry = bucketOf(day, target.project)
      const key = agent + '|' + category
      const cell = entry.cells.get(key)
      if (cell) {
        cell.steps += 1
        cell.tokens.in += tokens.in
        cell.tokens.out += tokens.out
        cell.tokens.cacheRead += tokens.cacheRead
        cell.tokens.cacheWrite += tokens.cacheWrite
      } else {
        entry.cells.set(key, { agent, category, steps: 1, tokens: { ...tokens } })
      }
      if (category === 'shell') {
        const action = shellActionOfStep(message)
        const shellKey = agent + '|' + action
        const shellCell = entry.shellCells.get(shellKey)
        if (shellCell) {
          shellCell.steps += 1
          shellCell.tokens.in += tokens.in
          shellCell.tokens.out += tokens.out
          shellCell.tokens.cacheRead += tokens.cacheRead
          shellCell.tokens.cacheWrite += tokens.cacheWrite
        } else {
          entry.shellCells.set(shellKey, { agent, action, steps: 1, tokens: { ...tokens } })
        }
      }
    }
  }

  result.unmapped = [...unmapped.entries()]
    .map(([directory, sessions]) => ({ directory, sessions }))
    .sort((left, right) => right.sessions - left.sessions)

  let pending = 0
  for (const day of plannedDays) {
    const item = { day, projects: [] }
    const byProject = usage.get(day) || new Map()
    const ordered = [...byProject.values()].sort(
      (left, right) => Number(left.project.id) - Number(right.project.id),
    )
    for (const entry of ordered) {
      const project = entry.project
      const projectId = project.id
      // Нулевые шаги отсеяны ещё при сборе; фильтр оставлен защитой от нулевых ячеек,
      // которые POST всё равно не примет: нужно хотя бы одно ненулевое количество токенов.
      const items = [...entry.cells.values()]
        .filter((cell) => volumeOf(cell.tokens) > 0)
        .map((cell) => ({
          agent: cell.agent,
          category: cell.category,
          steps: cell.steps,
          tokens: cell.tokens,
        }))
        .sort((left, right) => byText(left.agent, right.agent)
          || byText(left.category, right.category))
      const shellActions = [...entry.shellCells.values()]
        .filter((cell) => volumeOf(cell.tokens) > 0)
        .map((cell) => ({
          agent: cell.agent,
          action: cell.action,
          steps: cell.steps,
          tokens: cell.tokens,
        }))
        .sort((left, right) => byText(left.agent, right.agent)
          || byText(left.action, right.action))
      const snapshot = { spent_on: day, items, shell_actions: shellActions }
      const fingerprint = fingerprintOf({ items, shell_actions: shellActions })
      const record = {
        code: project.code || String(projectId),
        projectId,
        status: '',
        fingerprint,
        snapshot,
      }
      const already = state.sent[day] && state.sent[day][String(projectId)]
      if (already === fingerprint) {
        record.status = 'unchanged'
        item.projects.push(record)
        continue
      }
      if (options.dryRun) {
        record.status = 'would-post'
        item.projects.push(record)
        continue
      }

      let response
      try {
        response = await deps.postUsageActions(projectId, snapshot)
      } catch (error) {
        record.status = 'error'
        record.reason = errorText(error)
        item.projects.push(record)
        pending += 1
        continue
      }
      const status = response && typeof response.status === 'number' ? response.status : 0
      const body = response && response.body ? response.body : {}
      const detail = body && body.detail ? body.detail : (body && body.message ? body.message : '')
      if (status >= 200 && status < 300) {
        state.sent[day] = state.sent[day] || {}
        state.sent[day][String(projectId)] = fingerprint
        writeState(paths.state, state)
        record.status = 'sent'
        item.projects.push(record)
        continue
      }
      if (status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429) {
        // Окончательный отказ контракта (`422`, `404`): повтор того же снимка ничего
        // не изменит, поэтому тик не валится и отпечаток не пишется.
        record.status = 'skipped'
        record.reason = 'HTTP ' + status + (detail ? ': ' + detail : '')
        item.projects.push(record)
        continue
      }
      record.status = 'error'
      record.reason = 'HTTP ' + status + (detail ? ': ' + detail : '')
      item.projects.push(record)
      pending += 1
    }
    result.days.push(item)
  }

  if (!options.dryRun && pruneSent(state, today)) {
    writeState(paths.state, state)
  }
  const projectRecords = result.days.flatMap((item) => item.projects)
  if (projectRecords.length === 0) result.note = 'данных за сутки нет'
  else if (projectRecords.every((record) => record.status === 'unchanged')) {
    result.note = 'снимки не изменились'
  }
  if (pending > 0) result.error = 'часть снимков не записалась — остались на следующий тик'
  return result
}

// ── CLI ─────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const parsed = {
    configDir: null,
    state: null,
    service: null,
    apiUrl: null,
    token: null,
    dshHome: null,
    dshProfile: null,
    day: null,
    dryRun: false,
    json: false,
    watch: false,
    interval: DEFAULT_INTERVAL_SECONDS,
    help: false,
  }
  const valueFlags = new Set([
    '--config-dir', '--state', '--service', '--api-url', '--token',
    '--dsh-home', '--dsh-profile', '--day', '--interval',
  ])
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue }
    if (arg === '--dry-run') { parsed.dryRun = true; continue }
    if (arg === '--json') { parsed.json = true; continue }
    if (arg === '--watch') { parsed.watch = true; continue }

    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1
    const name = equals === -1 ? arg : arg.slice(0, equals)
    if (!valueFlags.has(name)) {
      throw new Error(arg.startsWith('-') ? 'неизвестный ключ: ' + arg : 'лишний аргумент: ' + arg)
    }
    const value = equals === -1 ? argv[index + 1] : arg.slice(equals + 1)
    if (value === undefined || value === '') throw new Error('ключу ' + name + ' нужно значение')
    if (equals === -1) index += 1

    if (name === '--config-dir') parsed.configDir = value
    else if (name === '--state') parsed.state = value
    else if (name === '--service') parsed.service = value
    else if (name === '--api-url') parsed.apiUrl = value
    else if (name === '--token') parsed.token = value
    else if (name === '--dsh-home') parsed.dshHome = value
    else if (name === '--dsh-profile') parsed.dshProfile = value
    else if (name === '--day') {
      if (!isDay(value)) throw new Error('--day: дата указывается как ГГГГ-ММ-ДД')
      parsed.day = value
    } else {
      const number = Number(value)
      if (!Number.isInteger(number) || number < 1) throw new Error(name + ': нужно целое число больше нуля')
      parsed.interval = number
    }
  }
  return parsed
}

function printHelp() {
  console.log([
    'node opencode/usage-actions.mjs [ключи]',
    '',
    'Собирает разбивку шагов OpenCode по категориям действий и шлёт снимки суток',
    '',
    'Вход:',
    '  --config-dir <путь>   каталог конфигурации OpenCode (по умолчанию ~/.config/opencode)',
    '  --state <путь>        файл состояния (по умолчанию <config>/workflow/opencode/usage-actions.json)',
    '  --service <путь>      service.json локального сервера OpenCode',
    '  --api-url <url>       адрес веба (по умолчанию тот же, что у sync.mjs)',
    '  --token <token>       токен реестра (X-Registry-Token)',
    '  --dsh-home <путь>     каталог DSH для запасных настроек',
    '  --dsh-profile <имя>   профиль DSH (по умолчанию desktop)',
    '',
    'Поведение:',
    '  --day <ГГГГ-ММ-ДД>    обработать ровно один указанный день',
    '  --dry-run             показать снимки, ничего не отправляя',
    '  --json                машинный вывод: одна строка JSON',
    '  --watch               повторять тик',
    '  --interval <сек>      пауза в --watch (по умолчанию ' + DEFAULT_INTERVAL_SECONDS + ')',
    '  --help                эта справка',
  ].join('\n'))
}

function printResult(result, asJson) {
  if (asJson) {
    console.log(JSON.stringify(result))
    return
  }
  const records = result.days.flatMap((item) => item.projects)
  if (result.error && records.length === 0) {
    console.log('usage-actions: не выполнено — ' + result.error)
    return
  }
  console.log('usage-actions: ' + (result.dryRun ? 'предпросмотр' : 'готово')
    + (result.note ? ' · ' + result.note : ''))
  for (const day of result.days) {
    console.log('  ' + day.day + (day.projects.length === 0 ? ' — данных нет' : ''))
    for (const project of day.projects) {
      const snapshot = project.snapshot || { items: [] }
      const steps = snapshot.items.reduce((sum, item) => sum + item.steps, 0)
      const tokens = snapshot.items.reduce(
        (sum, item) => sum + item.tokens.in + item.tokens.out + item.tokens.cacheRead + item.tokens.cacheWrite,
        0,
      )
      const tail = [project.status, project.reason || ''].filter(Boolean).join(' ')
      console.log('    ' + project.code.padEnd(18) + ' ' + tail
        + ' · строк ' + snapshot.items.length + ', шагов ' + steps + ', токенов ' + tokens)
      if (result.dryRun) console.log('      ' + JSON.stringify(snapshot))
    }
  }
  if (result.unmapped.length > 0) {
    for (const item of result.unmapped.slice(0, 5)) {
      console.log('  вне реестра: ' + item.directory + ' (' + item.sessions + ')')
    }
  }
  if (result.error) console.log('  ошибка: ' + result.error)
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
    const result = await tick(options)
    printResult(result, options.json)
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
    console.error('usage-actions: ' + errorText(error))
    console.error('справка: node opencode/usage-actions.mjs --help')
    return 2
  }
  if (options.help) {
    printHelp()
    return 0
  }
  if (options.watch) return runWatch(options)
  const result = await tick(options)
  printResult(result, options.json)
  const records = result.days.flatMap((item) => item.projects)
  if (result.error && records.length === 0) return 1
  return records.some((record) => record.status === 'error') ? 1 : 0
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : ''
const self = fileURLToPath(import.meta.url)
export const isMain = invoked !== '' && invoked.toLowerCase() === self.toLowerCase()

if (isMain) {
  process.exitCode = await main()
}
