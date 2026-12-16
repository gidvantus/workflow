#!/usr/bin/env node
// Синхронизация справочника моделей из локального OpenCode в веб.
//
// Источник — локальный сервер OpenCode (`GET /api/model`, Basic-авторизация из
// `service.json`). Приёмник — веб, машинная ручка `PUT <origin>/api/models/sync` с
// заголовком `X-Registry-Token`: адрес и токен берутся тем же `resolveSettings` из
// `sync.mjs` (ключи, окружение, настройки DSH). Синк заменяет только записи
// `source=sync`; ручные записи веба не трогаются и имена, занятые ими, сервер
// возвращает в `skipped`.
//
// Отбор моделей: только `enabled !== false` и `type === 'chat'`. Имя записи —
// `opencode/<providerID>/<modelID>`; среда — `opencode`, провайдер и модель —
// из OpenCode, подпись — название модели или имя; вариант всегда `null`.
//
// Запуск:
//   node opencode/models.mjs
//   node opencode/models.mjs --dry-run --json
//   node opencode/models.mjs --config-dir C:\Users\me\.config\opencode
//   node opencode/models.mjs --service C:\path\service.json --api-url http://127.0.0.1:8092/api/registry --token t
//
// Коды возврата: 0 — успех (включая предпросмотр), 1 — отказ сети/сервера, 2 — кривые ключи.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { resolveSettings } from './sync.mjs'

const FETCH_TIMEOUT_MS = 10000
const VALUE_FLAGS = new Set(['--config-dir', '--service', '--api-url', '--token'])

function errorText(error) {
  return error && error.message ? error.message : String(error)
}

function stripBom(text) {
  const value = String(text)
  return value.charCodeAt(0) === 0xFEFF ? value.slice(1) : value
}

function parseArgs(argv) {
  const parsed = {
    configDir: null,
    service: null,
    apiUrl: null,
    token: null,
    dryRun: false,
    json: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue }
    if (arg === '--dry-run') { parsed.dryRun = true; continue }
    if (arg === '--json') { parsed.json = true; continue }

    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1
    const name = equals === -1 ? arg : arg.slice(0, equals)
    if (!VALUE_FLAGS.has(name)) {
      throw new Error(arg.startsWith('-') ? 'неизвестный ключ: ' + arg : 'лишний аргумент: ' + arg)
    }
    const value = equals === -1 ? argv[index + 1] : arg.slice(equals + 1)
    if (value === undefined || value === '') throw new Error('ключу ' + name + ' нужно значение')
    if (equals === -1) index += 1

    if (name === '--config-dir') parsed.configDir = value
    else if (name === '--service') parsed.service = value
    else if (name === '--api-url') parsed.apiUrl = value
    else parsed.token = value
  }
  return parsed
}

function printHelp() {
  console.log([
    'node opencode/models.mjs [ключи]',
    '',
    'Синхронизирует справочник моделей из локального OpenCode в веб.',
    '',
    'Ключи:',
    '  --config-dir <путь>   каталог конфигурации OpenCode (по умолчанию ~/.config/opencode)',
    '  --service <путь>      service.json локального сервера OpenCode',
    '  --api-url <url>       адрес API веба (по умолчанию http://127.0.0.1:8092/api/registry)',
    '  --token <token>       токен реестра (X-Registry-Token; лучше через окружение)',
    '  --dry-run             показать, что ушло бы в веб, ничего не отправляя',
    '  --json                машинный вывод: одна строка JSON',
    '  --help                эта справка',
    '',
    'Окружение: WORKFLOW_API_URL, WORKFLOW_REGISTRY_TOKEN, OPENCODE_CONFIG_DIR, DSH_HOME.',
  ].join('\n'))
}

function serviceClient(explicit) {
  const file = explicit
    ? path.resolve(explicit)
    : path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json')
  const raw = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
  if (!raw || !raw.url || !raw.password) throw new Error('service.json без url/password — ' + file)
  return {
    url: String(raw.url).replace(/\/+$/, ''),
    auth: 'Basic ' + Buffer.from('opencode:' + raw.password).toString('base64'),
  }
}

async function requestJson(url, init) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  const text = await response.text()
  let body = null
  try { body = text ? JSON.parse(text) : null } catch { body = null }
  return { status: response.status, ok: response.ok, text, body }
}

function unwrap(json) {
  if (json && typeof json === 'object' && 'data' in json) return json.data
  return json
}

/** Одна запись синка из модели OpenCode или `null`, если модель не подходит. */
export function toSyncModel(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (raw.enabled === false) return null
  if (raw.type !== 'chat') return null
  const providerID = typeof raw.providerID === 'string' ? raw.providerID.trim() : ''
  const rawId = raw.modelID !== undefined ? raw.modelID : raw.id
  const modelID = typeof rawId === 'string' ? rawId.trim() : ''
  if (!providerID || !modelID) return null
  const name = 'opencode/' + providerID + '/' + modelID
  const title = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : name
  return {
    name,
    runtime: 'opencode',
    provider: providerID,
    model: modelID,
    variant: null,
    title,
  }
}

/** Снимок справочника из ответа `GET /api/model`: отобрать годные и убрать повторы имён. */
export function modelsFromApi(payload) {
  const list = unwrap(payload)
  if (!Array.isArray(list)) throw new Error('GET /api/model: ответ не массив моделей')
  const models = []
  const seen = new Set()
  for (const raw of list) {
    const model = toSyncModel(raw)
    if (!model || seen.has(model.name)) continue
    seen.add(model.name)
    models.push(model)
  }
  return models
}

function syncUrlOf(apiUrl) {
  let target
  try {
    target = new URL(apiUrl)
  } catch {
    throw new Error('адрес API не разобран: ' + apiUrl)
  }
  return target.origin + '/api/models/sync'
}

async function runSync(options) {
  const settings = resolveSettings({
    configDir: options.configDir,
    apiUrl: options.apiUrl,
    token: options.token,
  })
  const result = {
    ok: false,
    dryRun: Boolean(options.dryRun),
    syncUrl: null,
    service: null,
    fetched: 0,
    synced: 0,
    skipped: [],
    models: [],
    error: null,
  }

  try {
    result.syncUrl = syncUrlOf(settings.apiUrl)
  } catch (error) {
    result.error = errorText(error)
    return result
  }

  let models
  try {
    const service = serviceClient(options.service)
    result.service = service.url
    const response = await requestJson(service.url + '/api/model', {
      method: 'GET',
      headers: { authorization: service.auth, accept: 'application/json' },
    })
    if (!response.ok) {
      result.error = 'GET /api/model: HTTP ' + response.status + ' ' + response.text.slice(0, 200)
      return result
    }
    models = modelsFromApi(response.body)
  } catch (error) {
    result.error = 'локальный OpenCode: ' + errorText(error)
    return result
  }

  result.fetched = models.length
  result.models = models
  if (options.dryRun) {
    result.ok = true
    return result
  }

  try {
    const headers = { 'content-type': 'application/json', accept: 'application/json' }
    if (settings.token) headers['X-Registry-Token'] = settings.token
    const response = await requestJson(result.syncUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ runtime: 'opencode', models }),
    })
    if (!response.ok) {
      const detail = response.body && typeof response.body.detail === 'string'
        ? response.body.detail
        : response.text.slice(0, 200)
      result.error = 'PUT /api/models/sync: HTTP ' + response.status + ' ' + detail
      return result
    }
    result.synced = response.body && Number.isInteger(response.body.synced) ? response.body.synced : 0
    result.skipped = response.body && Array.isArray(response.body.skipped) ? response.body.skipped : []
    result.ok = true
  } catch (error) {
    result.error = 'веб: ' + errorText(error)
  }
  return result
}

function printResult(result, asJson) {
  if (asJson) {
    console.log(JSON.stringify(result))
    return
  }
  if (!result.ok) {
    console.log('models: справочник не синхронизирован — ' + result.error)
    return
  }
  if (result.dryRun) {
    console.log('models: предпросмотр (ничего не отправлено) — моделей ' + result.models.length)
    console.log('  приёмник: ' + result.syncUrl)
    for (const model of result.models) console.log('  ' + model.name + ' — ' + model.title)
    return
  }
  console.log('models: справочник синхронизирован — ' + result.synced)
  if (result.skipped.length > 0) console.log('  пропущены (ручные): ' + result.skipped.join(', '))
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error('models: ' + errorText(error))
    console.error('справка: node opencode/models.mjs --help')
    return 2
  }
  if (options.help) {
    printHelp()
    return 0
  }
  const result = await runSync(options)
  printResult(result, options.json)
  return result.ok ? 0 : 1
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : ''
const self = fileURLToPath(import.meta.url)
export const isMain = invoked !== '' && invoked.toLowerCase() === self.toLowerCase()

if (isMain) {
  process.exitCode = await main()
}
