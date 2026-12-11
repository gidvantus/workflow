#!/usr/bin/env node
// Синхронизация скиллов ролей из веб-API в глобальный каталог OpenCode.
//
// Адрес и токен те же, что у синхронизации проектов (`sync.mjs`): ключи, окружение,
// блок `registry` настроек DSH, затем адрес по умолчанию. Источник — `GET /api/presets`
// и `GET /api/presets/{code}`; приёмник — `<config>/skills/<code>/SKILL.md`.
//
// Рабочую копию не правим: скиллы лежат прямо в конфигурации OpenCode, потому что
// глобальный источник скиллов (`~/.config/opencode/skills`) читает сам OpenCode.
//
// Запуск:
//   node opencode/sync-skills.mjs
//   node opencode/sync-skills.mjs --dry-run --json
//   node opencode/sync-skills.mjs --config-dir D:\opencode-config
//   node opencode/sync-skills.mjs --watch --interval 300
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { resolveSettings } from './sync.mjs'
import { presetsApiBase, syncSkills } from './skills.mjs'

const DEFAULT_INTERVAL_SECONDS = 5 * 60

function errorText(error) {
  return error && error.message ? error.message : String(error)
}

function resolveConfigDir(explicit) {
  if (explicit) return path.resolve(explicit)
  if (process.env.OPENCODE_CONFIG_DIR) return path.resolve(process.env.OPENCODE_CONFIG_DIR)
  return path.join(os.homedir(), '.config', 'opencode')
}

function parseArgs(argv) {
  const parsed = {
    configDir: null,
    apiUrl: null,
    token: null,
    dshHome: null,
    dshProfile: null,
    target: null,
    agents: null,
    manifest: null,
    dryRun: false,
    force: false,
    noPresets: false,
    json: false,
    watch: false,
    interval: DEFAULT_INTERVAL_SECONDS,
    help: false,
  }
  const valueFlags = new Set(['--config-dir', '--api-url', '--token', '--dsh-home', '--dsh-profile', '--target', '--agents', '--manifest', '--interval'])
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue }
    if (arg === '--dry-run') { parsed.dryRun = true; continue }
    if (arg === '--force') { parsed.force = true; continue }
    if (arg === '--no-presets') { parsed.noPresets = true; continue }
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
    else if (name === '--api-url') parsed.apiUrl = value
    else if (name === '--token') parsed.token = value
    else if (name === '--dsh-home') parsed.dshHome = value
    else if (name === '--dsh-profile') parsed.dshProfile = value
    else if (name === '--target') parsed.target = value
    else if (name === '--agents') parsed.agents = value
    else if (name === '--manifest') parsed.manifest = value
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
    'node opencode/sync-skills.mjs [ключи]',
    '',
    'Синхронизирует скиллы ролей из веб-API в глобальный каталог OpenCode.',
    '',
    'Приёмник:',
    '  --config-dir <путь>   каталог конфигурации OpenCode (по умолчанию ~/.config/opencode)',
    '  --target <путь>       каталог скиллов (по умолчанию <config>/skills)',
    '  --agents <путь>       каталог агентов (по умолчанию <config>/agents)',
    '  --no-presets          не обновлять описания агентов',
    '  --manifest <путь>     файл учёта разложенных скиллов (по умолчанию <target>/.opencode-skills.json)',
    '',
    'Источник:',
    '  --api-url <url>       адрес GET /api/registry или база API (по умолчанию из настроек DSH)',
    '  --token <token>       токен реестра (X-Registry-Token; лучше через окружение)',
    '  --dsh-home <путь>     каталог DSH для запасных настроек (по умолчанию ~/.dsh)',
    '  --dsh-profile <имя>   профиль DSH (по умолчанию desktop)',
    '',
    'Окружение: WORKFLOW_API_URL, WORKFLOW_REGISTRY_TOKEN, OPENCODE_CONFIG_DIR, DSH_HOME.',
    '',
    'Поведение:',
    '  --dry-run             показать решения, ничего не записывая',
    '  --force               перечитать документы ролей, даже если ревизия та же',
    '  --json                машинный вывод: одна строка JSON',
    '  --watch               повторять синхронизацию',
    '  --interval <сек>      пауза в --watch (по умолчанию ' + DEFAULT_INTERVAL_SECONDS + ')',
    '  --help                эта справка',
  ].join('\n'))
}

function settingsOf(options) {
  const settings = resolveSettings(options)
  return {
    apiUrl: settings.apiUrl,
    token: settings.token,
    apiSource: settings.apiSource,
    configDir: resolveConfigDir(options.configDir),
  }
}

async function syncOnce(options) {
  const settings = settingsOf(options)
  const target = options.target
    ? path.resolve(options.target)
    : path.join(settings.configDir, 'skills')
  const agentsTarget = options.noPresets
    ? null
    : (options.agents ? path.resolve(options.agents) : path.join(settings.configDir, 'agents'))
  const result = await syncSkills({
    apiUrl: settings.apiUrl,
    token: settings.token,
    target,
    agentsTarget,
    manifest: options.manifest ? path.resolve(options.manifest) : null,
    dryRun: Boolean(options.dryRun),
    force: Boolean(options.force),
  })
  return {
    apiUrl: presetsApiBase(settings.apiUrl),
    apiSource: settings.apiSource,
    attemptedAt: new Date().toISOString(),
    ...result,
  }
}

function printResult(result, asJson, prefix = '') {
  if (asJson) {
    console.log(JSON.stringify(result))
    return
  }
  const lines = []
  if (result.ok) {
    lines.push('opencode: скиллы синхронизированы' + (result.dryRun ? ' (предпросмотр, файлы не изменены)' : ''))
    lines.push('  каталог: ' + result.target)
    lines.push('  ревизия: ' + (result.revision || '—'))
    lines.push('  скиллов: ' + result.skills.length + ' (новых ' + result.written
      + ', обновлено ' + result.updated + ', без изменений ' + result.unchanged + ')')
    if (result.skipped) lines.push('  в вебе нет ролей — каталог не тронут')
    if (result.removed.length > 0) lines.push('  удалено: ' + result.removed.join(', '))
    if (result.kept.length > 0) lines.push('  оставлено (правка руками): ' + result.kept.join(', '))
    if (result.agents && result.agents.target) {
      lines.push('  агенты: создано ' + result.agents.created + ', обновлено ' + result.agents.updated
        + ', без изменений ' + result.agents.unchanged)
      if (result.agents.missing.length > 0) lines.push('  нет файла агента: ' + result.agents.missing.join(', '))
      if (result.agents.skipped.length > 0) lines.push('  не агент (нет frontmatter): ' + result.agents.skipped.join(', '))
    }
    if (result.conflicts.length > 0) {
      lines.push('  расхождения ролей (взят первый): ' + result.conflicts
        .map((item) => item.code + ' — ' + item.roles.join(', ')).join('; '))
    }
    lines.push('  источник: ' + result.apiSource)
  } else {
    lines.push('opencode: скиллы не обновлены — ' + result.error)
    lines.push('  каталог: ' + result.target)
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
    console.error('справка: node opencode/sync-skills.mjs --help')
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

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : ''
const self = fileURLToPath(import.meta.url)
export const isMain = invoked !== '' && invoked.toLowerCase() === self.toLowerCase()

if (isMain) {
  process.exitCode = await main()
}
