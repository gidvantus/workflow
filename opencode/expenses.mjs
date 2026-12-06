#!/usr/bin/env node
// Расход OpenCode по сменам: каждые пять минут собрать токены сессий по проектам и
// записать в журнал расходов веба (`POST /api/projects/{id}/expenses`) одну строку на
// проект и **закрытое окно смены** из настроек отдела (`projects.json`).
//
// Источник токенов — локальный сервер OpenCode:
//   GET /api/project                 — какие каталоги он считает проектами;
//   GET /api/session                 — все сессии с `projectID` и итогами;
//   GET /api/session/{id}/message    — ходы сессии с `tokens` и временем.
// Ход относится к тому окну смены, в которое попал его момент: окно может пересекать
// полночь, и один тик может закрыть сразу несколько смен.
//
// Привязка сессии к проекту веба:
//   1. `projectID` сессии → каталог проекта OpenCode (`/api/project`);
//   2. `git remote get-url origin` этого каталога → `repo_url` проекта веба;
//   3. проект веба — строка `GET /api/projects` с тем же репозиторием.
// Так работает и для сессий в worktree: OpenCode держит у них projectID корневого
// репозитория.
//
// Что записывается: одна строка журнала на проект и смену с четырьмя количествами
// (`in`, `out`, `cacheRead`, `cacheWrite`). `reasoning` прибавляется к `out`: это
// сгенерированные токены, и отдельной цены у них нет. Сумму считает сервер по
// ценам проекта — своего прайса процесс не знает.
//
// Защита от двойной записи и потери:
//   • состояние `<config>/workflow/opencode/expenses.json` версии 3 помнит момент
//     включения (`since`) и уже записанные смены (`postedShifts`);
//   • смена пишется один раз, после того как её окно закрылось; повторный тик её не
//     дублирует;
//   • состояние двигается только после успешного `POST`; сеть, `401` и `5xx` оставляют
//     смену на следующий тик;
//   • смены, начавшиеся до включения, не переписываются: старый дневной остаток уже
//     мог быть отправлен раньше;
//   • проект без окон в настройках остаётся дневным: одна запись за закрытые сутки.
//
// Каждая запись несёт `agent_code: "opencode"`: журнал подписывает её названием агента.
//
// Запуск:
//   node opencode/expenses.mjs                  # один тик: закрыть прошедшие смены
//   node opencode/expenses.mjs --dry-run        # показать, что записалось бы
//   node opencode/expenses.mjs --day 2026-11-30 # смены одного дня
//   node opencode/expenses.mjs --watch          # повторять каждые 5 минут
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveSettings } from './sync.mjs'

const STATE_VERSION = 2
const DEFAULT_MAX_DAYS = 7
const DEFAULT_INTERVAL_SECONDS = 5 * 60
const MESSAGE_LIMIT = 200
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const SELF_DIR = path.dirname(fileURLToPath(import.meta.url))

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
    state: options.state ? path.resolve(options.state) : path.join(SELF_DIR, 'expenses.json'),
    service: options.service ? path.resolve(options.service) : path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json'),
  }
}

// ── календарь ───────────────────────────────────────────────────────────────
// День — локальная дата машины: журнал веба хранит дату без пояса, а окна отдела
// тоже заданы локальным временем. `ГГГГ-ММ-ДД` сравнивается как строка.

export function dayKey(date) {
  const year = String(date.getFullYear()).padStart(4, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return year + '-' + month + '-' + day
}

export function isDay(value) {
  if (typeof value !== 'string' || !DAY_PATTERN.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const parsed = new Date(year, month - 1, day)
  return parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === day
}

/** Локальная полночь дня: `ГГГГ-ММ-ДД` → миллисекунды. */
export function dayStart(day) {
  const [year, month, date] = day.split('-').map(Number)
  return new Date(year, month - 1, date).getTime()
}

export function addDays(day, count) {
  const [year, month, date] = day.split('-').map(Number)
  return dayKey(new Date(year, month - 1, date + count))
}

/**
 * Дни, которые нужно обработать: `lastDay` — последний обработанный день, и он входит в
 * план, пока совпадает с сегодняшним или вчерашним. Сегодня перечитывается ради прироста,
 * вчера — ради остатка после полуночи; более старые дни начинаются со следующего за
 * `lastDay`. Без состояния берётся только сегодня: история до установки процесса не
 * должна задним числом удвоить журнал.
 *
 * `maxDays` ограничивает догон после долгого простоя; более старые дни называются в
 * `skipped`.
 */
export function pendingDays(lastDay, now = new Date(), maxDays = DEFAULT_MAX_DAYS) {
  const today = dayKey(now)
  const yesterday = addDays(today, -1)
  let from
  if (!lastDay) from = today
  else if (lastDay === today || lastDay === yesterday) from = lastDay
  else from = addDays(lastDay, 1)
  if (from > today) return { days: [], skipped: [] }
  const days = []
  for (let day = from; day <= today; day = addDays(day, 1)) days.push(day)
  if (days.length > maxDays) {
    return { days: days.slice(-maxDays), skipped: days.slice(0, days.length - maxDays) }
  }
  return { days, skipped: [] }
}

// ── токены ──────────────────────────────────────────────────────────────────

function count(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.trunc(value)
}

export function emptyTokens() {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
}

/** Прибавить `tokens` хода OpenCode к счётчику; форма вложенная (`cache.read`). */
export function addTokens(total, tokens) {
  if (!tokens || typeof tokens !== 'object') return total
  total.input += count(tokens.input)
  total.output += count(tokens.output)
  total.reasoning += count(tokens.reasoning)
  const cache = tokens.cache && typeof tokens.cache === 'object' ? tokens.cache : {}
  total.cacheRead += count(cache.read)
  total.cacheWrite += count(cache.write)
  return total
}

/** Количества в контракте журнала: `reasoning` — часть выхода. */
export function contractTokens(tokens) {
  return {
    in: count(tokens.input),
    out: count(tokens.output) + count(tokens.reasoning),
    cacheRead: count(tokens.cacheRead),
    cacheWrite: count(tokens.cacheWrite),
  }
}

export function hasTokens(tokens) {
  const payload = contractTokens(tokens)
  return payload.in + payload.out + payload.cacheRead + payload.cacheWrite > 0
}

// Код агента в теле записи (#111): по нему журнал подписывает источник «OpenCode».
const AGENT_CODE = 'opencode'

/** Есть ли в contract-форме (`in/out/cacheRead/cacheWrite`) хоть одно ненулевое количество. */
function hasContractTokens(tokens) {
  return count(tokens.in) + count(tokens.out) + count(tokens.cacheRead) + count(tokens.cacheWrite) > 0
}

/**
 * Прирост между текущим итогом дня и уже отправленным. Отрицательной дельты не бывает:
 * расхождение вниз — не повод списывать деньги с журнала, а снимок уже отправленного.
 */
export function deltaTokens(total, sent) {
  const prior = sent && typeof sent === 'object' ? sent : {}
  return {
    in: Math.max(0, count(total.in) - count(prior.in)),
    out: Math.max(0, count(total.out) - count(prior.out)),
    cacheRead: Math.max(0, count(total.cacheRead) - count(prior.cacheRead)),
    cacheWrite: Math.max(0, count(total.cacheWrite) - count(prior.cacheWrite)),
  }
}

/**
 * Разложить ходы по дням. Берутся только дни из `days`; ход без времени или без
 * токенов пропускается. Одна сессия может дать вклад в несколько суток.
 */
export function bucketMessages(messages, days) {
  const buckets = new Map(days.map((day) => [day, emptyTokens()]))
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== 'object' || !message.tokens) continue
    const created = message.time && message.time.created
    if (typeof created !== 'number') continue
    const bucket = buckets.get(dayKey(new Date(created)))
    if (!bucket) continue
    addTokens(bucket, message.tokens)
  }
  return buckets
}

// ── репозитории ─────────────────────────────────────────────────────────────

/**
 * Один вид ссылки на репозиторий: `https://github.com/o/r.git`,
 * `git@github.com:o/r.git` и `o/r` → `o/r`.
 */
export function normalizeRepo(value) {
  let text = String(value == null ? '' : value).trim()
  if (text === '') return ''
  text = text.replace(/^git@([^:]+):/i, '$1/')
  text = text.replace(/^ssh:\/\//i, '')
  text = text.replace(/^https?:\/\//i, '')
  text = text.replace(/\/+$/, '').replace(/\.git$/i, '')
  const parts = text.split('/').filter(Boolean)
  if (parts.length > 2) text = parts.slice(-2).join('/')
  else text = parts.join('/')
  return text.toLowerCase()
}

function repoOfDirectory(directory) {
  try {
    return execFileSync('git', ['-C', directory, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

function gitAvailable() {
  try {
    execFileSync('git', ['--version'], { timeout: 5000, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// ── состояние ───────────────────────────────────────────────────────────────

function emptyPosted() {
  return {}
}

/**
 * Состояние версии 2: последние **закрытые** сутки и уже отправленные итоги по дню и
 * проекту. Второе нужно внутридневной записи: тик отправляет только прирост, а не весь
 * итог заново. Старое состояние версии 1 (`lastDay`, без `posted`) читается как версия 2 с
 * пустым `posted`: повторная запись завершённых суток защищена тем же `lastDay`.
 */
function normalizePosted(raw) {
  const posted = emptyPosted()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return posted
  for (const [day, projects] of Object.entries(raw)) {
    if (!isDay(day) || !projects || typeof projects !== 'object' || Array.isArray(projects)) continue
    const row = {}
    for (const [projectId, tokens] of Object.entries(projects)) {
      if (!tokens || typeof tokens !== 'object') continue
      row[projectId] = {
        in: count(tokens.in),
        out: count(tokens.out),
        cacheRead: count(tokens.cacheRead),
        cacheWrite: count(tokens.cacheWrite),
      }
    }
    posted[day] = row
  }
  return posted
}

function readState(file) {
  try {
    const raw = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { version: STATE_VERSION, lastDay: null, posted: emptyPosted() }
    }
    return {
      version: STATE_VERSION,
      lastDay: typeof raw.lastDay === 'string' && isDay(raw.lastDay) ? raw.lastDay : null,
      posted: normalizePosted(raw.posted),
    }
  } catch {
    return { version: STATE_VERSION, lastDay: null, posted: emptyPosted() }
  }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const document = {
    version: STATE_VERSION,
    lastDay: state.lastDay || null,
    posted: state.posted || emptyPosted(),
  }
  const temporary = file + '.tmp'
  fs.writeFileSync(temporary, JSON.stringify(document, null, 2) + '\n')
  fs.renameSync(temporary, file)
}

// ── OpenCode ────────────────────────────────────────────────────────────────

function serviceClient(file) {
  const raw = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
  if (!raw || !raw.url || !raw.password) throw new Error('service.json без url/password — ' + file)
  return {
    url: String(raw.url).replace(/\/+$/, ''),
    auth: 'Basic ' + Buffer.from('opencode:' + raw.password).toString('base64'),
  }
}

function unwrapList(json) {
  if (Array.isArray(json)) return json
  if (json && Array.isArray(json.data)) return json.data
  return []
}

async function serviceJson(service, pathname, fetchImpl) {
  const response = await fetchImpl(service.url + pathname, { headers: { authorization: service.auth } })
  if (!response.ok) throw new Error('OpenCode GET ' + pathname + ': HTTP ' + response.status)
  return response.json()
}

/** Все страницы списка OpenCode: `limit` + `cursor` из ответа. */
export async function opencodePages(service, pathname, fetchImpl, limit = 100) {
  const items = []
  let cursor = null
  for (let page = 0; page < 1000; page += 1) {
    const separator = pathname.includes('?') ? '&' : '?'
    const url = pathname + separator + 'limit=' + limit
      + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')
    const json = await serviceJson(service, url, fetchImpl)
    items.push(...unwrapList(json))
    cursor = json && json.cursor && typeof json.cursor.next === 'string' ? json.cursor.next : null
    if (!cursor) break
  }
  return items
}

/** Ходы сессии не старше `sinceMs`; страницы идут от новых к старым. */
export async function messagesSince(service, sessionId, sinceMs, fetchImpl) {
  const kept = []
  let cursor = null
  for (let page = 0; page < 1000; page += 1) {
    const pathname = '/api/session/' + encodeURIComponent(sessionId) + '/message?limit=' + MESSAGE_LIMIT
      + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')
    const json = await serviceJson(service, pathname, fetchImpl)
    const data = unwrapList(json)
    let reachedOlder = false
    for (const message of data) {
      const created = message && message.time && message.time.created
      if (typeof created === 'number' && created < sinceMs) {
        reachedOlder = true
        continue
      }
      kept.push(message)
    }
    if (reachedOlder) break
    cursor = json && json.cursor && typeof json.cursor.next === 'string' ? json.cursor.next : null
    if (!cursor) break
  }
  return kept
}

async function loadOpencode(service, sinceMs, fetchImpl) {
  const projects = unwrapList(await serviceJson(service, '/api/project', fetchImpl))
  const sessions = await opencodePages(service, '/api/session', fetchImpl)
  return {
    projects,
    sessions,
    messagesOf: (session) => messagesSince(service, session.id, sinceMs, fetchImpl),
  }
}

// ── веб ─────────────────────────────────────────────────────────────────────

function apiOrigin(settings) {
  return new URL(settings.apiUrl).origin
}

async function webJson(url, token, fetchImpl) {
  const headers = { accept: 'application/json' }
  if (token) headers['X-Registry-Token'] = token
  const response = await fetchImpl(url, { headers })
  const text = await response.text()
  let body = null
  try { body = text ? JSON.parse(text) : null } catch { /* не JSON */ }
  return { status: response.status, body }
}

function webUrl(origin, pathname) {
  return origin.replace(/\/+$/, '') + pathname
}

// ── проекты ─────────────────────────────────────────────────────────────────

/**
 * Все четыре цены проекта нулевые: журнал такую запись отвергнет, и ходить в
 * API незачем. Поля приходят в `GET /api/projects` строками с шестью знаками.
 */
export function noPrices(project) {
  const fields = ['price_input', 'price_output', 'price_cache_read', 'price_cache_write']
  if (!project || typeof project !== 'object') return false
  let seen = false
  for (const field of fields) {
    if (!(field in project)) return false
    const value = Number(project[field])
    if (!Number.isFinite(value) || value !== 0) return false
    seen = true
  }
  return seen
}

/** Каталог проекта OpenCode для сессии: по `projectID`, затем по префиксу пути. */
export function opencodeProjectOf(session, projects) {
  const list = Array.isArray(projects) ? projects : []
  if (session && session.projectID) {
    const found = list.find((project) => project && project.id === session.projectID)
    if (found) return found
  }
  const directory = session && session.location && session.location.directory
  if (!directory) return null
  const normalize = (value) => String(value).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  const target = normalize(directory)
  let best = null
  for (const project of list) {
    if (!project || typeof project.canonical !== 'string') continue
    const canonical = normalize(project.canonical)
    if (target === canonical || target.startsWith(canonical + '\\')) {
      if (!best || canonical.length > normalize(best.canonical).length) best = project
    }
  }
  return best
}

// ── смены ───────────────────────────────────────────────────────────────────

const SHIFT_STATE_VERSION = 3
const DAY_MS = 24 * 60 * 60 * 1000
const WINDOW_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/
// Проект без окон в настройках остаётся дневным: одна запись за закрытые сутки.
const FALLBACK_WINDOW = { start: 0, stop: 0 }

function clockMinutes(value) {
  if (typeof value !== 'string') return null
  const match = WINDOW_PATTERN.exec(value.trim())
  return match ? Number(match[1]) * 60 + Number(match[2]) : null
}

function clockText(minutes) {
  const hour = String(Math.floor(minutes / 60)).padStart(2, '0')
  const minute = String(minutes % 60).padStart(2, '0')
  return hour + ':' + minute
}

function parseWindow(raw) {
  if (!raw || typeof raw !== 'object') return null
  const start = clockMinutes(raw.start)
  const stop = clockMinutes(raw.stop)
  if (start === null || stop === null) return null
  return { start, stop }
}

function uniqueWindows(windows) {
  const seen = new Set()
  const result = []
  for (const window of windows) {
    const key = window.start + ':' + window.stop
    if (seen.has(key)) continue
    seen.add(key)
    result.push(window)
  }
  return result
}

/**
 * Окна смен из `projects.json`: код проекта → пары «начало/конец» в минутах.
 *
 * `null` — файла нет или в нём вообще нет окон: тогда остаётся старый дневной
 * режим. Проект без своих окон получает суточное окно, чтобы его расход не
 * потерялся.
 */
export function loadShiftWindows(settings) {
  const file = settings && settings.file
  if (!file) return null
  let document
  try {
    document = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
  } catch {
    return null
  }
  if (!document || !Array.isArray(document.projects)) return null
  const byProject = new Map()
  let any = false
  for (const project of document.projects) {
    if (!project || typeof project !== 'object') continue
    const windows = []
    for (const department of Array.isArray(project.departments) ? project.departments : []) {
      if (!department || typeof department !== 'object' || department.enabled === false) continue
      for (const raw of Array.isArray(department.windows) ? department.windows : []) {
        const window = parseWindow(raw)
        if (window !== null) windows.push(window)
      }
    }
    const unique = uniqueWindows(windows)
    if (unique.length > 0) any = true
    for (const key of [project.id, project.code, project.title]) {
      if (key !== undefined && key !== null && String(key) !== '') {
        byProject.set(String(key), unique)
      }
    }
  }
  return any ? byProject : null
}

function windowsForProject(byProject, project) {
  if (!byProject || !project) return []
  for (const key of [project.code, project.id, project.name]) {
    if (key === undefined || key === null) continue
    const found = byProject.get(String(key))
    if (found !== undefined) return found
  }
  return []
}

/**
 * Закрытые окна смен в диапазоне `[fromMs, toMs]`, по возрастанию начала.
 *
 * Ночное окно (конец меньше начала) заканчивается на следующий день. Ключ —
 * локальная дата начала и время начала: он же отличает две смены одних суток.
 */
export function shiftOccurrences(windows, fromMs, toMs) {
  const list = Array.isArray(windows) && windows.length > 0 ? windows : [FALLBACK_WINDOW]
  const from = new Date(fromMs)
  let day = dayKey(new Date(from.getFullYear(), from.getMonth(), from.getDate() - 1))
  const last = dayKey(new Date(toMs))
  const found = new Map()
  for (let guard = 0; guard < 400 && day <= last; guard += 1) {
    const [year, month, date] = day.split('-').map(Number)
    for (const window of list) {
      const start = new Date(year, month - 1, date, Math.floor(window.start / 60), window.start % 60)
      const end = new Date(year, month - 1, date, Math.floor(window.stop / 60), window.stop % 60)
      if (window.stop <= window.start) end.setDate(end.getDate() + 1)
      // Окно, начавшееся до включения, но ещё не закрытое, берём хвостом: ходы до
      // `fromMs` отсеются, а остаток смены не потеряется при переходе.
      if (end.getTime() <= fromMs || end.getTime() > toMs) continue
      const key = day + 'T' + clockText(window.start)
      found.set(key, {
        key,
        start: start.getTime(),
        end: end.getTime(),
        // Как у смены DSH: день закрытия берётся по UTC, а не по локальной зоне.
        spentOn: end.toISOString().slice(0, 10),
      })
    }
    day = addDays(day, 1)
  }
  return [...found.values()].sort((left, right) => left.start - right.start)
}

/** Окно, в которое попал момент; при пересечении окон побеждает позднее начало. */
export function shiftOf(timestamp, occurrences) {
  let found = null
  for (const occurrence of occurrences) {
    if (timestamp >= occurrence.start && timestamp < occurrence.end) found = occurrence
  }
  return found
}

function readShiftState(file) {
  try {
    const raw = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { version: SHIFT_STATE_VERSION, since: null, postedShifts: {} }
    }
    const since = typeof raw.since === 'string' && Number.isFinite(Date.parse(raw.since))
      ? raw.since
      : null
    const postedShifts = raw.postedShifts && typeof raw.postedShifts === 'object'
      && !Array.isArray(raw.postedShifts)
      ? raw.postedShifts
      : {}
    return { version: SHIFT_STATE_VERSION, since, postedShifts }
  } catch {
    return { version: SHIFT_STATE_VERSION, since: null, postedShifts: {} }
  }
}

function writeShiftState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = file + '.tmp'
  fs.writeFileSync(temporary, JSON.stringify({
    version: SHIFT_STATE_VERSION,
    since: state.since || null,
    postedShifts: state.postedShifts || {},
  }, null, 2) + '\n')
  fs.renameSync(temporary, file)
}

// ── тик ─────────────────────────────────────────────────────────────────────

function defaultDeps(options, paths, settings) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const origin = apiOrigin(settings)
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
    postExpense: async (projectId, body) => {
      const response = await fetchImpl(webUrl(origin, '/api/projects/' + projectId + '/expenses'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { 'X-Registry-Token': token } : {}) },
        body: JSON.stringify(body),
      })
      const text = await response.text()
      let parsed = null
      try { parsed = text ? JSON.parse(text) : null } catch { /* не JSON */ }
      return { status: response.status, body: parsed }
    },
  }
}

function terminalStatus(status, detail) {
  if (status === 422 && /Цены проекта не заполнены/i.test(String(detail || ''))) return { status: 'skipped', reason: detail }
  if (status === 404) return { status: 'skipped', reason: 'проекта нет в вебе' }
  if (status >= 200 && status < 300) return null
  if (status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429) {
    return { status: 'skipped', reason: 'HTTP ' + status + (detail ? ': ' + detail : '') }
  }
  return null
}

/**
 * Один тик: собрать прошедшие сутки и дописать их в журнал.
 *
 * `options.deps` — подмена сети, OpenCode и git для тестов:
 * `{ loadWebProjects, loadOpencode, loadJournal, postExpense, repoOf }`.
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
    lastDayBefore: state.lastDay,
    lastDayAfter: state.lastDay,
    days: [],
    shifts: [],
    since: null,
    skippedDays: [],
    unmapped: [],
    note: '',
    error: null,
  }

  let deps
  try {
    deps = defaultDeps(options, paths, settings)
  } catch (error) {
    result.error = errorText(error)
    return result
  }
  for (const key of ['loadWebProjects', 'postExpense']) {
    if (options.deps && typeof options.deps[key] === 'function') deps[key] = options.deps[key]
  }
  const repoOf = options.deps && typeof options.deps.repoOf === 'function'
    ? options.deps.repoOf
    : repoOfDirectory

  const windowsByProject = loadShiftWindows(settings)
  if (windowsByProject !== null) {
    return tickByShifts({ options, now, paths, settings, deps, repoOf, windowsByProject, result })
  }

  let planned
  if (options.day) {
    if (!isDay(options.day)) {
      result.error = 'день указывается как ГГГГ-ММ-ДД'
      return result
    }
    planned = { days: [options.day], skipped: [] }
  } else {
    planned = pendingDays(state.lastDay, now, options.maxDays || DEFAULT_MAX_DAYS)
  }
  result.skippedDays = planned.skipped
  if (planned.days.length === 0) {
    result.note = 'новых суток нет'
    return result
  }

  let webProjects
  let opencode
  try {
    webProjects = await deps.loadWebProjects()
    if (!Array.isArray(webProjects) || webProjects.length === 0) {
      result.error = 'в вебе нет проектов — день не закрыт'
      return result
    }
    const opencodeDeps = options.deps || {}
    if (typeof opencodeDeps.loadOpencode === 'function') {
      opencode = await opencodeDeps.loadOpencode(dayStart(planned.days[0]))
    } else {
      const service = opencodeDeps.service || serviceClient(deps.serviceFile)
      opencode = await loadOpencode(service, dayStart(planned.days[0]), deps.fetchImpl)
    }
  } catch (error) {
    result.error = errorText(error)
    return result
  }

  const injectedRepo = options.deps && typeof options.deps.repoOf === 'function'
  if (!injectedRepo && (opencode.sessions || []).length > 0 && !gitAvailable()) {
    result.error = 'git не найден — привязать сессии к проектам нельзя, день не закрыт'
    return result
  }

  // Цель — проект веба: репозиторий из его `repo_url`. Один и тот же
  // репозиторий у двух строк — аномалия веба; берём первую.
  const targets = new Map()
  for (const project of webProjects) {
    const repo = normalizeRepo(project && project.repo_url)
    if (!repo || targets.has(repo)) continue
    targets.set(repo, { project })
  }

  const projects = Array.isArray(opencode.projects) ? opencode.projects : []
  const repoCache = new Map()
  const projectOf = (session) => {
    const project = opencodeProjectOf(session, projects)
    // Нет каталога в `/api/project` — пробуем сам каталог сессии: имя проекта
    // нужно только для кеша, а репозиторий читается из git.
    const canonical = project ? project.canonical
      : (session && session.location && session.location.directory) || null
    if (!canonical) return null
    const key = project ? project.id : String(canonical)
    if (!repoCache.has(key)) repoCache.set(key, normalizeRepo(repoOf(canonical)))
    return { project: project || { id: key, canonical }, repo: repoCache.get(key) }
  }

  const earliest = dayStart(planned.days[0])
  const latestEnd = dayStart(addDays(planned.days[planned.days.length - 1], 1))
  const usage = new Map(planned.days.map((day) => [day, new Map()]))
  const unmapped = new Map()

  for (const session of opencode.sessions || []) {
    const updated = session && session.time && typeof session.time.updated === 'number' ? session.time.updated : null
    if (updated !== null && updated < earliest) continue
    // Сессия, созданная уже после последних собираемых суток, в них попасть не может.
    const created = session && session.time && typeof session.time.created === 'number' ? session.time.created : null
    if (created !== null && created >= latestEnd) continue
    const resolved = projectOf(session)
    if (!resolved) {
      const place = (session && session.location && session.location.directory) || (session && session.projectID)
      if (place) unmapped.set(place, (unmapped.get(place) || 0) + 1)
      continue
    }
    const target = targets.get(resolved.repo)
    if (!target) {
      const place = (session && session.location && session.location.directory)
        || (resolved.project && resolved.project.canonical)
        || (session && session.projectID)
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
    const buckets = bucketMessages(messages, planned.days)
    for (const [day, tokens] of buckets) {
      if (!hasTokens(tokens)) continue
      const byProject = usage.get(day)
      const current = byProject.get(target.project.id)
      if (current) {
        current.tokens.input += tokens.input
        current.tokens.output += tokens.output
        current.tokens.reasoning += tokens.reasoning
        current.tokens.cacheRead += tokens.cacheRead
        current.tokens.cacheWrite += tokens.cacheWrite
      } else {
        byProject.set(target.project.id, { ...target, tokens: { ...tokens } })
      }
    }
  }

  result.unmapped = [...unmapped.entries()]
    .map(([directory, sessions]) => ({ directory, sessions }))
    .sort((left, right) => right.sessions - left.sessions)

  const today = dayKey(now)
  // Дни обрабатываются по порядку: `lastDay` сдвигается только на целиком закрытые
  // сутки, поэтому сбой вчерашнего не теряет сегодняшний.
  for (const day of planned.days) {
    const item = { day, projects: [], pending: 0 }
    const byProject = usage.get(day) || new Map()
    const already = state.posted[day] || {}
    for (const entry of byProject.values()) {
      const key = String(entry.project.id)
      const code = entry.project.code || key
      const total = contractTokens(entry.tokens)
      const delta = deltaTokens(total, already[key])
      const record = { code, projectId: entry.project.id, tokens: delta, total }

      // Уже отправленный итог — прирост нулевой: строку не заводим, тик молчит.
      if (!hasContractTokens(delta)) {
        item.projects.push({ ...record, status: 'unchanged' })
        continue
      }

      if (noPrices(entry.project)) {
        item.projects.push({ ...record, status: 'skipped', reason: 'цены проекта не заполнены' })
        continue
      }

      if (options.dryRun) {
        item.projects.push({ ...record, status: 'would-post' })
        continue
      }

      let response
      try {
        response = await deps.postExpense(entry.project.id, {
          spent_on: day,
          tokens: delta,
          agent_code: AGENT_CODE,
        })
      } catch (error) {
        item.projects.push({ ...record, status: 'error', reason: errorText(error) })
        item.pending += 1
        continue
      }
      const body = response && response.body ? response.body : {}
      const detail = body && body.detail ? body.detail : (body && body.message ? body.message : '')
      if (response.status >= 200 && response.status < 300) {
        // Фиксируется фактически отправленный итог (накопленный), а не дельта: следующий
        // тик вычтет его и отправит только новый прирост.
        state.posted[day] = state.posted[day] || {}
        state.posted[day][key] = total
        writeState(paths.state, state)
        item.projects.push({ ...record, status: 'sent', expenseId: body.id || null, amount: body.amount || null })
        continue
      }
      const terminal = terminalStatus(response.status, detail)
      if (terminal) {
        item.projects.push({ ...record, ...terminal })
      } else {
        item.projects.push({ ...record, status: 'error', reason: 'HTTP ' + response.status + (detail ? ': ' + detail : '') })
        item.pending += 1
      }
    }
    result.days.push(item)
    if (item.pending > 0) break
  }

  // Все дни прошли без сбоя — сегодня либо вчерашний остаток дописан. `lastDay` ставится
  // на сегодня: сегодняшний день остаётся в плане до полуночи и перечитывается ради
  // прироста, а `posted` за завершённые сутки больше не нужен и чистится.
  if (!options.dryRun && !options.day && !result.days.some((item) => item.pending > 0)) {
    for (const key of Object.keys(state.posted)) {
      if (key < today) delete state.posted[key]
    }
    state.lastDay = today
    writeState(paths.state, state)
    result.lastDayAfter = state.lastDay
  }

  if (result.days.some((item) => item.pending > 0)) result.error = 'часть проектов не записалась — день остался на следующий тик'
  return result
}

/**
 * Сменный режим: одна запись на проект и закрытое окно смены из `projects.json`.
 *
 * Состояние v3 помнит момент включения (`since`) и уже записанные смены. Смены,
 * начавшиеся до включения, не трогаются: иначе уже отправленный дневной остаток
 * записался бы второй раз. Токены вне окон не теряются молча — они считаются в
 * `outside`, но отдельной строки не получают: это не смена из настроек.
 */
async function tickByShifts({ options, now, paths, settings, deps, repoOf, windowsByProject, result }) {
  const state = readShiftState(paths.state)
  const maxDays = options.maxDays || DEFAULT_MAX_DAYS
  const nowMs = now.getTime()
  if (state.since === null) {
    state.since = options.dryRun
      ? new Date(nowMs - maxDays * DAY_MS).toISOString()
      : now.toISOString()
    if (!options.dryRun) writeShiftState(paths.state, state)
  }
  result.since = state.since
  result.lastDayAfter = state.since

  const sinceMs = options.day ? dayStart(options.day) : Date.parse(state.since)
  const fromMs = Math.max(Number.isFinite(sinceMs) ? sinceMs : nowMs, nowMs - maxDays * DAY_MS)

  let webProjects
  try {
    webProjects = await deps.loadWebProjects()
    if (!Array.isArray(webProjects) || webProjects.length === 0) {
      result.error = 'в вебе нет проектов — смены не закрыты'
      return result
    }
  } catch (error) {
    result.error = errorText(error)
    return result
  }

  const targets = new Map()
  for (const project of webProjects) {
    const repo = normalizeRepo(project && project.repo_url)
    if (!repo || targets.has(repo)) continue
    targets.set(repo, { project })
  }

  const occurrencesByProject = new Map()
  const allOccurrences = []
  for (const entry of targets.values()) {
    const windows = windowsForProject(windowsByProject, entry.project)
    const occurrences = shiftOccurrences(windows, fromMs, nowMs)
    if (occurrences.length === 0) continue
    occurrencesByProject.set(String(entry.project.id), occurrences)
    allOccurrences.push(...occurrences)
  }
  if (allOccurrences.length === 0) {
    result.note = 'закрытых смен нет'
    return result
  }
  allOccurrences.sort((left, right) => left.start - right.start)
  const earliest = allOccurrences[0].start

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
    result.error = 'git не найден — привязать сессии к проектам нельзя, смена не закрыта'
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
  let outside = 0

  for (const session of opencode.sessions || []) {
    const updated = session && session.time && typeof session.time.updated === 'number'
      ? session.time.updated
      : null
    if (updated !== null && updated < earliest) continue
    const created = session && session.time && typeof session.time.created === 'number'
      ? session.time.created
      : null
    if (created !== null && created >= nowMs) continue
    const resolved = projectOf(session)
    if (!resolved) {
      const place = (session && session.location && session.location.directory) || (session && session.projectID)
      if (place) unmapped.set(place, (unmapped.get(place) || 0) + 1)
      continue
    }
    const target = targets.get(resolved.repo)
    if (!target) {
      const place = (session && session.location && session.location.directory)
        || (resolved.project && resolved.project.canonical)
        || (session && session.projectID)
      if (place) unmapped.set(place, (unmapped.get(place) || 0) + 1)
      continue
    }
    const occurrences = occurrencesByProject.get(String(target.project.id))
    if (!occurrences) continue

    let messages
    try {
      messages = await opencode.messagesOf(session)
    } catch (error) {
      result.error = 'ходы сессии ' + session.id + ': ' + errorText(error)
      return result
    }
    for (const message of Array.isArray(messages) ? messages : []) {
      const moment = message && message.time && message.time.created
      if (typeof moment !== 'number' || moment < fromMs || moment >= nowMs) continue
      const occurrence = shiftOf(moment, occurrences)
      if (occurrence === null) {
        outside += 1
        continue
      }
      const key = occurrence.key + '|' + String(target.project.id)
      const current = usage.get(key)
      if (current) {
        addTokens(current.tokens, message.tokens)
      } else {
        usage.set(key, {
          occurrence,
          target,
          tokens: addTokens(emptyTokens(), message.tokens),
        })
      }
    }
  }

  result.unmapped = [...unmapped.entries()]
    .map(([directory, sessions]) => ({ directory, sessions }))
    .sort((left, right) => right.sessions - left.sessions)
  result.outside = outside

  const byShift = new Map()
  for (const entry of usage.values()) {
    const current = byShift.get(entry.occurrence.key) || {
      occurrence: entry.occurrence,
      projects: [],
    }
    current.projects.push(entry)
    byShift.set(entry.occurrence.key, current)
  }

  const ordered = [...byShift.values()].sort(
    (left, right) => left.occurrence.start - right.occurrence.start,
  )
  for (const group of ordered) {
    const item = { shift: group.occurrence.key, day: group.occurrence.spentOn, projects: [], pending: 0 }
    for (const entry of group.projects) {
      const projectId = entry.target.project.id
      const projectKey = String(projectId)
      const code = entry.target.project.code || projectKey
      const tokens = contractTokens(entry.tokens)
      const record = { code, projectId, tokens }

      if (!hasContractTokens(tokens)) {
        item.projects.push({ ...record, status: 'unchanged' })
        continue
      }
      if (state.postedShifts[group.occurrence.key]?.[projectKey]) {
        item.projects.push({ ...record, status: 'unchanged' })
        continue
      }
      if (noPrices(entry.target.project)) {
        item.projects.push({ ...record, status: 'skipped', reason: 'цены проекта не заполнены' })
        state.postedShifts[group.occurrence.key] = {
          ...(state.postedShifts[group.occurrence.key] || {}),
          [projectKey]: true,
        }
        if (!options.dryRun) writeShiftState(paths.state, state)
        continue
      }
      if (options.dryRun) {
        item.projects.push({ ...record, status: 'would-post' })
        continue
      }

      let response
      try {
        response = await deps.postExpense(projectId, {
          spent_on: group.occurrence.spentOn,
          tokens,
          agent_code: AGENT_CODE,
        })
      } catch (error) {
        item.projects.push({ ...record, status: 'error', reason: errorText(error) })
        item.pending += 1
        continue
      }
      const body = response && response.body ? response.body : {}
      const detail = body && body.detail ? body.detail : (body && body.message ? body.message : '')
      if (response.status >= 200 && response.status < 300) {
        state.postedShifts[group.occurrence.key] = {
          ...(state.postedShifts[group.occurrence.key] || {}),
          [projectKey]: true,
        }
        writeShiftState(paths.state, state)
        item.projects.push({ ...record, status: 'sent', expenseId: body.id || null, amount: body.amount || null })
        continue
      }
      const terminal = terminalStatus(response.status, detail)
      if (terminal) {
        state.postedShifts[group.occurrence.key] = {
          ...(state.postedShifts[group.occurrence.key] || {}),
          [projectKey]: true,
        }
        writeShiftState(paths.state, state)
        item.projects.push({ ...record, ...terminal })
      } else {
        item.projects.push({
          ...record,
          status: 'error',
          reason: 'HTTP ' + response.status + (detail ? ': ' + detail : ''),
        })
        item.pending += 1
      }
    }
    result.shifts.push(item)
  }

  // Старые отметки не нужны: смены за пределами догона уже не пересматриваются.
  const cutoff = dayKey(new Date(nowMs - maxDays * DAY_MS))
  let cleaned = false
  for (const key of Object.keys(state.postedShifts)) {
    if (key.slice(0, 10) < cutoff) {
      delete state.postedShifts[key]
      cleaned = true
    }
  }
  if (cleaned && !options.dryRun) writeShiftState(paths.state, state)

  if (result.shifts.some((item) => item.pending > 0)) {
    result.error = 'часть смен не записалась — остались на следующий тик'
  }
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
    maxDays: DEFAULT_MAX_DAYS,
    dryRun: false,
    json: false,
    watch: false,
    interval: DEFAULT_INTERVAL_SECONDS,
    help: false,
  }
  const valueFlags = new Set([
    '--config-dir', '--state', '--service', '--api-url', '--token',
    '--dsh-home', '--dsh-profile', '--day', '--max-days', '--interval',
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
      if (name === '--max-days') parsed.maxDays = number
      else parsed.interval = number
    }
  }
  return parsed
}

function printHelp() {
  console.log([
    'node opencode/expenses.mjs [ключи]',
    '',
    'Собирает расход OpenCode по сменам из настроек и дописывает в журнал',
    '',
    'Вход:',
    '  --config-dir <путь>   каталог конфигурации OpenCode (по умолчанию ~/.config/opencode)',
    '  --state <путь>        файл состояния (по умолчанию рядом с expenses.mjs)',
    '  --service <путь>      service.json локального сервера OpenCode',
    '  --api-url <url>       адрес веба (по умолчанию тот же, что у sync.mjs)',
    '  --token <token>       токен реестра (X-Registry-Token)',
    '  --dsh-home <путь>     каталог DSH для запасных настроек',
    '  --dsh-profile <имя>   профиль DSH (по умолчанию desktop)',
    '',
    'Поведение:',
    '  --day <ГГГГ-ММ-ДД>    обработать смены одного дня (даже если они уже в состоянии)',
    '  --max-days <n>        сколько суток догонять после простоя (по умолчанию ' + DEFAULT_MAX_DAYS + ')',
    '  --dry-run             показать прирост, ничего не отправляя',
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
  const items = Array.isArray(result.shifts) && result.shifts.length > 0
    ? result.shifts
    : result.days
  const itemKey = Array.isArray(result.shifts) && result.shifts.length > 0 ? 'shift' : 'day'
  if (result.error && items.length === 0) {
    console.log('expenses: не выполнено — ' + result.error)
    return
  }
  const state = result.since || result.lastDayAfter || 'нет'
  console.log('expenses: ' + (result.dryRun ? 'предпросмотр' : 'готово')
    + ' · состояние ' + state + (result.note ? ' · ' + result.note : ''))
  for (const item of items) {
    const title = item[itemKey] || item.day
    console.log('  ' + title + (item.day && item.day !== title ? ' → ' + item.day : '')
      + (item.pending > 0 ? ' — осталось на следующий тик' : ''))
    for (const project of item.projects) {
      const tokens = project.tokens
        ? ' in ' + project.tokens.in + ' out ' + project.tokens.out
          + ' cache ' + (project.tokens.cacheRead + project.tokens.cacheWrite)
        : ''
      const tail = [project.status, project.amount || '', project.reason || ''].filter(Boolean).join(' ')
      console.log('    ' + project.code.padEnd(18) + ' ' + tail + tokens)
    }
  }
  if (result.skippedDays.length > 0) console.log('  пропущены (--max-days): ' + result.skippedDays.join(', '))
  if (result.outside > 0) console.log('  ходов вне смен: ' + result.outside)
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
    console.error('expenses: ' + errorText(error))
    console.error('справка: node opencode/expenses.mjs --help')
    return 2
  }
  if (options.help) {
    printHelp()
    return 0
  }
  if (options.watch) return runWatch(options)
  const result = await tick(options)
  printResult(result, options.json)
  const items = Array.isArray(result.shifts) && result.shifts.length > 0 ? result.shifts : result.days
  return result.error && items.length === 0 ? 1 : (items.some((item) => item.pending > 0) ? 1 : 0)
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : ''
const self = fileURLToPath(import.meta.url)
export const isMain = invoked !== '' && invoked.toLowerCase() === self.toLowerCase()

if (isMain) {
  process.exitCode = await main()
}
