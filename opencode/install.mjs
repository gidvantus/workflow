#!/usr/bin/env node
// Регистрирует запуск пайплайна в OpenCode.
//
// Код лежит в рабочей копии `<config>/workflow/` (его раскладывает
// `opencode/deploy.mjs`), поэтому команды автоматизаций указывают туда, а не в
// репозиторий. Один поллер обходит все включённые отделы development из
// `<config>/projects.json`; отдельная автоматизация обновляет сам реестр.
//
// Что делает:
//   1. снимает старые автоматизации пайплайна (`GitHub: *`, `Pipeline: *` и
//      shell-команды, которые зовут `opencode/sync.mjs` из репозитория);
//   2. создаёт `Pipeline: registry` — `sync.mjs` раз в 5 минут;
//   3. создаёт `Pipeline: skills` — `sync-skills.mjs` раз в 5 минут;
//   4. создаёт `Pipeline: poller` — `poller.mjs` раз в 5 минут;
//   5. создаёт `Pipeline: expenses` — `expenses.mjs` раз в 5 минут (пишет только
//      прошедшие сутки: обычный тик ничего не отправляет);
//   6. создаёт `Pipeline: usage-actions` — `usage-actions.mjs` раз в 5 минут (снимок
//      разбивки OpenCode по категориям действий за сегодня и вчера);
//   7. создаёт `Pipeline: models` — `models.mjs` раз в 5 минут (справочник моделей
//      локального OpenCode в веб, ручные записи не трогает).
//
// Запуск:
//   node opencode/install.mjs
//   node opencode/install.mjs --dry-run
//   node opencode/install.mjs --keep-legacy   # не снимать старые `GitHub: *`
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const EVERY = '5 minutes'
const DEFAULT_MODEL = { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'low' }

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

function parseArgs(argv) {
  const parsed = { configDir: null, service: null, dryRun: false, json: false, keepLegacy: false, help: false }
  const valueFlags = new Set(['--config-dir', '--service'])
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue }
    if (arg === '--dry-run') { parsed.dryRun = true; continue }
    if (arg === '--json') { parsed.json = true; continue }
    if (arg === '--keep-legacy') { parsed.keepLegacy = true; continue }

    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1
    const name = equals === -1 ? arg : arg.slice(0, equals)
    if (!valueFlags.has(name)) throw new Error(arg.startsWith('-') ? 'неизвестный ключ: ' + arg : 'лишний аргумент: ' + arg)
    const value = equals === -1 ? argv[index + 1] : arg.slice(equals + 1)
    if (value === undefined || value === '') throw new Error('ключу ' + name + ' нужно значение')
    if (equals === -1) index += 1
    if (name === '--config-dir') parsed.configDir = value
    else parsed.service = value
  }
  return parsed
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

function sameDirectory(session, directory) {
  const current = session.location && session.location.directory ? session.location.directory : session.directory
  if (!current) return false
  const normalize = (value) => String(value).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  return normalize(current) === normalize(directory)
}

/** Shell-автоматизации нужна сессия; каталог сессии — и есть cwd запуска. */
async function ensureSession(service, title, directory, result) {
  const sessions = unwrap(await apiCall(service, 'GET', '/api/session')) || []
  const found = Array.isArray(sessions) ? sessions.find((session) => session.title === title && sameDirectory(session, directory)) : null
  if (found) {
    result.sessions.push('переиспользована: ' + title)
    return found
  }
  const created = unwrap(await apiCall(service, 'POST', '/api/session', {
    title,
    location: { directory },
    model: modelOf(),
  }))
  if (!created || !created.id) throw new Error('сессия не создана: ' + title)
  result.sessions.push('создана: ' + title + ' (' + created.id + ')')
  return created
}

function commandOf(executable, script, extra) {
  // PowerShell не запускает строку, которая начинается с кавычки: путь с
  // пробелом надо звать через оператор вызова `&`.
  const parts = ['&', '"' + executable + '"', '"' + script + '"']
  if (extra && extra.length > 0) parts.push(...extra)
  return parts.join(' ')
}

function isLegacySync(automation, deployRoot) {
  const action = automation.action || {}
  if (action.type !== 'shell') return false
  const command = String(action.command || '')
  if (!/opencode[\\/]sync\.mjs/i.test(command)) return false
  return !command.toLowerCase().includes(deployRoot.toLowerCase())
}

function describe(automation) {
  const trigger = typeof automation.trigger === 'string' ? automation.trigger : JSON.stringify(automation.trigger || {})
  return automation.name + ' | ' + automation.status + ' | ' + trigger
}

function plan(configDir, options) {
  const deployRoot = path.join(configDir, 'workflow')
  const poller = path.join(deployRoot, 'opencode', 'poller.mjs')
  const expenses = path.join(deployRoot, 'opencode', 'expenses.mjs')
  const usageActions = path.join(deployRoot, 'opencode', 'usage-actions.mjs')
  const models = path.join(deployRoot, 'opencode', 'models.mjs')
  const sync = path.join(deployRoot, 'opencode', 'sync.mjs')
  const skills = path.join(deployRoot, 'opencode', 'sync-skills.mjs')
  const missing = [poller, expenses, usageActions, models, sync, skills].filter(
    (file) => !fs.existsSync(file),
  )
  if (missing.length > 0) {
    throw new Error('в рабочей копии нет ' + missing.join(', ') + ' — сначала node opencode/deploy.mjs')
  }

  return [
    {
      name: 'Pipeline: registry',
      sessionTitle: 'Pipeline: registry — сессия',
      directory: configDir,
      trigger: { type: 'every', every: EVERY },
      action: { type: 'shell', command: commandOf(process.execPath, sync, ['--config-dir', '"' + configDir + '"']) },
    },
    {
      name: 'Pipeline: skills',
      sessionTitle: 'Pipeline: skills — сессия',
      directory: configDir,
      trigger: { type: 'every', every: EVERY },
      action: { type: 'shell', command: commandOf(process.execPath, skills, ['--config-dir', '"' + configDir + '"']) },
    },
    {
      name: 'Pipeline: poller',
      sessionTitle: 'Pipeline: poller — сессия',
      directory: configDir,
      trigger: { type: 'every', every: EVERY },
      action: { type: 'shell', command: commandOf(process.execPath, poller) },
    },
    {
      name: 'Pipeline: expenses',
      sessionTitle: 'Pipeline: expenses — сессия',
      directory: configDir,
      trigger: { type: 'every', every: EVERY },
      action: { type: 'shell', command: commandOf(process.execPath, expenses) },
    },
    {
      name: 'Pipeline: usage-actions',
      sessionTitle: 'Pipeline: usage-actions — сессия',
      directory: configDir,
      trigger: { type: 'every', every: EVERY },
      action: { type: 'shell', command: commandOf(process.execPath, usageActions) },
    },
    {
      name: 'Pipeline: models',
      sessionTitle: 'Pipeline: models — сессия',
      directory: configDir,
      trigger: { type: 'every', every: EVERY },
      action: { type: 'shell', command: commandOf(process.execPath, models) },
    },
  ]
}

function print(result, asJson) {
  if (asJson) {
    console.log(JSON.stringify(result))
    return
  }
  console.log('install: ' + (result.dryRun ? 'предпросмотр' : 'готово') + ' — ' + result.configDir)
  for (const item of result.removed) console.log('  снято:      ' + item)
  for (const item of result.sessions) console.log('  сессия:     ' + item)
  for (const item of result.created) console.log('  создано:    ' + item)
  if (result.error) console.log('  ошибка:     ' + result.error)
  if (result.removed.length === 0 && result.created.length === 0 && result.sessions.length === 0 && !result.error) console.log('  изменений нет')
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error('install: ' + errorText(error))
    return 2
  }
  if (options.help) {
    console.log([
      'node opencode/install.mjs [ключи]',
      '',
      'Регистрирует `Pipeline: registry`, `Pipeline: skills`, `Pipeline: poller`, `Pipeline: expenses`, `Pipeline: usage-actions` и `Pipeline: models` в OpenCode.',
      '',
      '  --config-dir <путь>   каталог конфигурации OpenCode (по умолчанию ~/.config/opencode)',
      '  --service <путь>      service.json локального сервера OpenCode',
      '  --dry-run             показать план, ничего не меняя',
      '  --keep-legacy         не снимать старые `GitHub: *` автоматизации',
      '  --json                машинный вывод',
      '  --help                эта справка',
    ].join('\n'))
    return 0
  }

  const configDir = resolveConfigDir(options.configDir)
  const deployRoot = path.join(configDir, 'workflow')
  const result = { ok: true, dryRun: Boolean(options.dryRun), configDir, removed: [], sessions: [], created: [], error: null }

  let service
  let automations
  let wanted
  try {
    service = serviceClient(options.service)
    automations = unwrap(await apiCall(service, 'GET', '/api/experimental/automation')) || []
    wanted = plan(configDir, options)
  } catch (error) {
    result.ok = false
    result.error = errorText(error)
    if (options.json) console.log(JSON.stringify(result))
    else console.log('install: не выполнено — ' + result.error)
    return 1
  }

  const legacy = automations.filter((automation) => {
    const name = String(automation.name || '')
    if (name.startsWith('Pipeline: ')) return true
    if (!options.keepLegacy && name.startsWith('GitHub: ')) return true
    return !options.keepLegacy && isLegacySync(automation, deployRoot)
  })

  for (const automation of legacy) {
    if (options.dryRun) {
      result.removed.push(describe(automation))
      continue
    }
    try {
      await apiCall(service, 'DELETE', '/api/experimental/automation/' + automation.id)
      result.removed.push(describe(automation))
    } catch (error) {
      result.ok = false
      result.error = 'снятие ' + automation.name + ': ' + errorText(error)
    }
  }

  for (const entry of wanted) {
    if (options.dryRun) {
      result.sessions.push('нужна: ' + entry.sessionTitle)
      result.created.push(entry.name + ' | ' + entry.action.command)
      continue
    }
    try {
      const session = await ensureSession(service, entry.sessionTitle, configDir, result)
      const body = {
        sessionID: session.id,
        directory: entry.directory,
        name: entry.name,
        trigger: entry.trigger,
        action: entry.action,
      }
      const created = unwrap(await apiCall(service, 'POST', '/api/experimental/automation', body))
      result.created.push(entry.name + ' | ' + entry.trigger.every + ' | ' + (created && created.id ? created.id : 'создано'))
    } catch (error) {
      result.ok = false
      result.error = 'создание ' + entry.name + ': ' + errorText(error)
    }
  }

  print(result, options.json)
  return result.ok ? 0 : 1
}

process.exitCode = await main()
