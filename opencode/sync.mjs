#!/usr/bin/env node
// Синхронизация реестра проектов отдела в OpenCode.
//
// Источник — та же ручка, что у DSH (`GET /api/registry`, документ v2), приёмник —
// `projects.json` в каталоге конфигурации OpenCode (по умолчанию
// `~/.config/opencode/projects.json`). Файл — кеш, а не второй источник правды:
// источник правды остаётся в базе веба, локальные ключи, которых веб не знает,
// сохраняются склейкой `overlay` из `registry.mjs`, запись атомарная, предыдущая
// версия остаётся в `projects.json.bak`.
//
// Правила те же, что у диспетчера DSH:
//   • ошибка сети, 401/404 и невалидный документ файл не трогают — OpenCode
//     продолжает на прошлом кеше, причина видна в выводе и коде возврата;
//   • локальный файл не разобран — поверх не пишем, иначе пропадут ключи,
//     которых в вебе нет;
//   • проекты или отделы из файла, которых в документе веба нет, — тоже отказ:
//     их ключам некуда лечь. Осознанно выбросить их — ключ `--prune`.
//
// Запуск:
//   node opencode/sync.mjs
//   node opencode/sync.mjs --config-dir C:\Users\me\.config\opencode
//   node opencode/sync.mjs --dry-run --json
//   node opencode/sync.mjs --watch --interval 300
//
// Адрес и токен берутся по старшинству: ключи (`--api-url`, `--token`), окружение
// (`WORKFLOW_API_URL`, `WORKFLOW_REGISTRY_TOKEN`), блок `registry` из настроек DSH
// (`<DSH_HOME>/profiles/<профиль>/dsh-dev-department/dev-department.json`), затем
// адрес по умолчанию `http://127.0.0.1:8092/api/registry`. Токен в вывод не
// попадает никогда — ни в человеческий, ни в `--json`.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import * as registry from '../plugins/registry.mjs'

const DEFAULT_API_URL = 'http://127.0.0.1:8092/api/registry'
const DEFAULT_INTERVAL_SECONDS = 5 * 60
const FETCH_TIMEOUT_MS = 10 * 1000

const VALUE_FLAGS = new Set(['--config-dir', '--file', '--api-url', '--token', '--dsh-home', '--dsh-profile', '--interval'])

function errorText(error) {
  return error && error.message ? error.message : String(error)
}

function stripBom(text) {
  const value = String(text)
  return value.charCodeAt(0) === 0xFEFF ? value.slice(1) : value
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return null
}

function parseArgs(argv) {
  const parsed = {
    configDir: null,
    file: null,
    apiUrl: null,
    token: null,
    dshHome: null,
    dshProfile: null,
    dryRun: false,
    prune: false,
    json: false,
    watch: false,
    interval: DEFAULT_INTERVAL_SECONDS,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue }
    if (arg === '--dry-run') { parsed.dryRun = true; continue }
    if (arg === '--prune') { parsed.prune = true; continue }
    if (arg === '--json') { parsed.json = true; continue }
    if (arg === '--watch') { parsed.watch = true; continue }

    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1
    const name = equals === -1 ? arg : arg.slice(0, equals)
    if (!VALUE_FLAGS.has(name)) {
      throw new Error(arg.startsWith('-') ? 'неизвестный ключ: ' + arg : 'лишний аргумент: ' + arg)
    }
    const value = equals === -1 ? argv[index + 1] : arg.slice(equals + 1)
    if (value === undefined || value === '') throw new Error('ключу ' + name + ' нужно значение')
    if (equals === -1) index += 1

    if (name === '--config-dir') parsed.configDir = value
    else if (name === '--file') parsed.file = value
    else if (name === '--api-url') parsed.apiUrl = value
    else if (name === '--token') parsed.token = value
    else if (name === '--dsh-home') parsed.dshHome = value
    else if (name === '--dsh-profile') parsed.dshProfile = value
    else {
      const interval = Number(value)
      if (!Number.isInteger(interval) || interval < 1) throw new Error('--interval: нужно целое число секунд от 1')
      parsed.interval = interval
    }
  }
  return parsed
}

function printHelp() {
  console.log([
    'node opencode/sync.mjs [ключи]',
    '',
    'Синхронизирует реестр проектов из веба в projects.json OpenCode.',
    '',
    'Приёмник:',
    '  --config-dir <путь>   каталог конфигурации OpenCode (по умолчанию ~/.config/opencode)',
    '  --file <путь>         точный путь кеша (перекрывает --config-dir)',
    '',
    'Источник:',
    '  --api-url <url>       адрес GET /api/registry',
    '  --token <token>       токен реестра (X-Registry-Token; лучше через окружение)',
    '  --dsh-home <путь>     каталог DSH для запасных настроек (по умолчанию ~/.dsh)',
    '  --dsh-profile <имя>   профиль DSH (по умолчанию desktop)',
    '',
    'Окружение: WORKFLOW_API_URL, WORKFLOW_REGISTRY_TOKEN, OPENCODE_CONFIG_DIR, DSH_HOME.',
    '',
    'Поведение:',
    '  --dry-run             показать результат, ничего не записывая',
    '  --prune               переписать кеш, даже если проекты/отделы из файла исчезли из веба',
    '  --json                машинный вывод: одна строка JSON',
    '  --watch               повторять синхронизацию',
    '  --interval <сек>      пауза в --watch (по умолчанию ' + DEFAULT_INTERVAL_SECONDS + ')',
    '  --help                эта справка',
  ].join('\n'))
}

function opencodeConfigDir(explicit) {
  if (explicit) return path.resolve(explicit)
  if (process.env.OPENCODE_CONFIG_DIR) return path.resolve(process.env.OPENCODE_CONFIG_DIR)
  return path.join(os.homedir(), '.config', 'opencode')
}

// Запасные настройки — тот же блок `registry`, что читает диспетчер DSH. Это не
// вторая конфигурация, а один адрес и один токен на машине: человек уже завёл их
// для DSH, и просить его завести копию для OpenCode незачем.
function readDshRegistry(options) {
  const dshHome = options.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const profile = options.dshProfile || 'desktop'
  const file = path.join(dshHome, 'profiles', profile, 'dsh-dev-department', 'dev-department.json')
  let raw
  try {
    raw = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || !raw.registry || typeof raw.registry !== 'object') return null
  const apiUrl = firstNonEmpty(raw.registry.apiUrl)
  const token = firstNonEmpty(raw.registry.token)
  if (!apiUrl) return null
  return { file, apiUrl, token }
}

export function resolveSettings(options) {
  const dsh = readDshRegistry(options)
  const apiUrl = firstNonEmpty(
    options.apiUrl,
    process.env.WORKFLOW_API_URL,
    dsh && dsh.apiUrl,
    DEFAULT_API_URL,
  )
  const token = firstNonEmpty(
    options.token,
    process.env.WORKFLOW_REGISTRY_TOKEN,
    dsh && dsh.token,
  )
  const apiSource = options.apiUrl ? 'ключ --api-url'
    : process.env.WORKFLOW_API_URL ? 'окружение WORKFLOW_API_URL'
      : dsh ? 'настройки DSH: ' + dsh.file
        : 'адрес по умолчанию'
  return {
    apiUrl,
    token,
    apiSource,
    file: options.file ? path.resolve(options.file) : path.join(opencodeConfigDir(options.configDir), 'projects.json'),
  }
}

function fetchJson(url, token) {
  return new Promise((resolve, reject) => {
    let target
    try {
      target = new URL(url)
    } catch {
      reject(new Error('адрес реестра не разобран: ' + url))
      return
    }
    const transport = target.protocol === 'https:' ? https : http
    const headers = { Accept: 'application/json' }
    if (token) headers['X-Registry-Token'] = token
    const request = transport.get(target, { headers }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode, body }))
    })
    request.setTimeout(FETCH_TIMEOUT_MS, () => request.destroy(new Error('таймаут ответа')))
    request.on('error', reject)
  })
}

function digest(document) {
  return crypto.createHash('sha1').update(JSON.stringify(document)).digest('hex').slice(0, 12)
}

function lostText(lost) {
  return lost.map((item) => {
    const keys = item.keys.slice(0, 5)
    if (item.keys.length > 5) keys.push('…')
    const named = keys.length > 0
      ? keys.join(', ')
      : (item.departments && item.departments.length > 0 ? 'отделы: ' + item.departments.join(', ') : '')
    return named ? item.id + ': ' + named : item.id
  }).join('; ')
}

function wouldChange(file, document) {
  const next = JSON.stringify(document, null, 2) + '\n'
  try {
    return fs.readFileSync(file, 'utf8') !== next
  } catch {
    return true
  }
}

// `/api/registry` отдаёт ещё и `agents` — реестр агентов DSH с heartbeat
// (`status.seen_at`), который меняется на каждом тике. Живое состояние в кеш не едет:
// у каждого агента снимается только `status`, а `code`, `title`, `runtime` и `enabled`
// остаются. Гость должен отличать «я выключен» от «я владелец ступени»; а без heartbeat
// в кеше файл не переписывается впустую. Остальные локальные ключи (`default`, …)
// по-прежнему сохраняет overlay.
function withoutVolatile(document) {
  if (!document || typeof document !== 'object') return document
  const copy = Object.assign({}, document)
  if (Array.isArray(copy.agents)) {
    copy.agents = copy.agents.map((agent) => {
      if (!agent || typeof agent !== 'object') return agent
      const { status, ...rest } = agent
      void status
      return rest
    })
  }
  return copy
}

/**
 * Один цикл: забрать документ, склеить с локальным кешем, записать при успехе.
 * Возвращает статус для печати. Никогда не бросает: любая причина отказа — это
 * `{ok: false, error, ...}` и нетронутый файл.
 */
async function syncOnce(options) {
  const settings = resolveSettings(options)
  const result = {
    ok: false,
    file: settings.file,
    apiUrl: settings.apiUrl,
    apiSource: settings.apiSource,
    attemptedAt: new Date().toISOString(),
    fetchedAt: null,
    changedAt: null,
    changed: false,
    dryRun: Boolean(options.dryRun),
    revision: null,
    projects: 0,
    localKeys: [],
    droppedProjects: [],
    lost: [],
    error: null,
  }

  let response
  try {
    response = await fetchJson(settings.apiUrl, settings.token)
  } catch (error) {
    result.error = 'реестр из веба: ' + errorText(error)
    return result
  }
  if (response.status !== 200) {
    result.error = response.status === 401
      ? 'реестр из веба: токен реестра не принят'
      : (response.status === 404
        ? 'реестр из веба: реестр ещё не собран'
        : 'реестр из веба: ' + settings.apiUrl + ' ответил кодом ' + response.status)
    return result
  }

  let raw
  try {
    raw = JSON.parse(registry.stripBom(response.body))
  } catch (error) {
    result.error = 'реестр из веба: ответ не JSON — ' + errorText(error)
    return result
  }
  const parsed = registry.parseRegistry(raw, 'реестр из веба')
  if (parsed.fatal) {
    result.error = parsed.fatal
    return result
  }

  // Локальный файл есть, но не разобран — писать поверх нельзя: в нём лежит то,
  // чего в вебе нет. Пусть лучше один цикл пройдёт без обновления.
  let local = null
  if (fs.existsSync(settings.file)) {
    try {
      local = withoutVolatile(registry.readRegistryFile(settings.file).document)
    } catch (error) {
      result.error = 'локальный кеш не разобран, файл не переписан — ' + errorText(error)
      return result
    }
  }

  const merged = registry.overlay(withoutVolatile(parsed.document), local)
  result.localKeys = merged.localKeys
  result.droppedProjects = merged.droppedProjects
  result.lost = merged.lost
  result.revision = digest(merged.document)
  result.projects = merged.document.projects.length
  result.fetchedAt = new Date().toISOString()

  if (merged.lost.length > 0 && !options.prune) {
    result.error = 'реестр из веба: не совпали проекты — ' + lostText(merged.lost)
      + '; кеш не переписан (выбросить их — --prune)'
    return result
  }

  if (options.dryRun) {
    result.ok = true
    result.changed = wouldChange(settings.file, merged.document)
    return result
  }

  try {
    const written = registry.writeRegistryFile(settings.file, merged.document)
    result.changed = written.changed
    result.ok = true
    if (written.changed) result.changedAt = result.fetchedAt
  } catch (error) {
    result.error = 'запись кеша: ' + errorText(error)
  }
  return result
}

function printResult(result, asJson, prefix = '') {
  if (asJson) {
    console.log(JSON.stringify(result))
    return
  }
  const lines = []
  if (result.ok) {
    lines.push('opencode: проекты синхронизированы' + (result.dryRun ? ' (предпросмотр, файл не изменён)' : ''))
    lines.push('  файл: ' + result.file)
    lines.push('  проектов: ' + result.projects)
    lines.push('  ревизия: ' + result.revision)
    lines.push('  изменён: ' + (result.changed ? 'да' : 'нет'))
    lines.push('  источник: ' + result.apiSource)
    if (result.localKeys.length > 0) lines.push('  локальные ключи: ' + result.localKeys.join(', '))
    if (result.lost.length > 0) lines.push('  нет в вебе (выброшены по --prune): ' + lostText(result.lost))
  } else {
    lines.push('opencode: кеш не переписан — ' + result.error)
    lines.push('  файл: ' + result.file)
    if (result.lost.length > 0) lines.push('  не совпали: ' + lostText(result.lost))
  }
  console.log(prefix + lines.join('\n' + prefix))
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function runWatch(options) {
  let stopping = false
  const stop = () => { stopping = true }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  const intervalMs = options.interval * 1000
  const stamp = () => '[' + new Date().toISOString() + '] '
  while (!stopping) {
    const result = await syncOnce(options)
    printResult(result, options.json, options.json ? '' : stamp())
    if (stopping) break
    // Ждём короткими шагами, чтобы Ctrl+C не ждал весь интервал.
    const waitUntil = Date.now() + intervalMs
    while (!stopping && Date.now() < waitUntil) {
      await delay(Math.min(1000, waitUntil - Date.now()))
    }
  }
  return 0
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error('opencode: ' + errorText(error))
    console.error('справка: node opencode/sync.mjs --help')
    return 2
  }
  if (options.help) {
    printHelp()
    return 0
  }

  if (options.watch) return runWatch(options)
  const result = await syncOnce(options)
  printResult(result, options.json)
  return result.ok ? 0 : 1
}

// Модуль импортируют `sync-skills.mjs` и тесты: `main()` исполняется только при
// запуске файла, а не при импорте.
const invoked = process.argv[1] ? path.resolve(process.argv[1]) : ''
const self = fileURLToPath(import.meta.url)
export const isMain = invoked !== '' && invoked.toLowerCase() === self.toLowerCase()

if (isMain) {
  process.exitCode = await main()
}
