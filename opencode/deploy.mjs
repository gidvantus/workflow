#!/usr/bin/env node
// Раскладывает код пайплайна из репозитория в рабочую копию OpenCode.
//
// Источник — этот репозиторий (`Workflow`): `opencode/`, `plugins/registry.mjs`
// и `plugins/presets.mjs`.
// Приёмник — `<config>/workflow/` с той же раскладкой, чтобы относительные
// импорты (`../plugins/registry.mjs`) работали без правок:
//
//   <config>/workflow/opencode/poller.mjs
//   <config>/workflow/opencode/expenses.mjs
//   <config>/workflow/opencode/sync.mjs
//   <config>/workflow/opencode/sync-skills.mjs
//   <config>/workflow/opencode/skills.mjs
//   <config>/workflow/plugins/registry.mjs
//   <config>/workflow/plugins/presets.mjs
//   <config>/plugins/attach-image/index.js
//   <config>/plugins/attach-image/attach-image-core.mjs
//   <config>/plugins/telegram-bridge/index.js
//   <config>/plugins/telegram-bridge/telegram-core.mjs
//   <config>/workflow/deploy.json      — манифест: источник, коммит, хеши файлов
//
// Рабочую копию руками не правят: правка в ней теряется при следующем deploy.
//
// Запуск:
//   node opencode/deploy.mjs
//   node opencode/deploy.mjs --config-dir D:\opencode-config
//   node opencode/deploy.mjs --dry-run --json
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')

const FILES = [
  ['opencode/poller.mjs', 'opencode/poller.mjs'],
  ['opencode/expenses.mjs', 'opencode/expenses.mjs'],
  ['opencode/sync.mjs', 'opencode/sync.mjs'],
  ['opencode/sync-skills.mjs', 'opencode/sync-skills.mjs'],
  ['opencode/skills.mjs', 'opencode/skills.mjs'],
  ['plugins/registry.mjs', 'plugins/registry.mjs'],
  ['plugins/presets.mjs', 'plugins/presets.mjs'],
]

// Глобальные плагины OpenCode: сервер сам находит immediate-каталоги в
// `<config>/plugins/`, поэтому этот файл кладётся не в рабочую копию workflow,
// а прямо в конфиг. Конфиг править не нужно.
const GLOBAL_FILES = [
  ['opencode/plugins/attach-image/index.js', 'plugins/attach-image/index.js'],
  ['opencode/plugins/attach-image/attach-image-core.mjs', 'plugins/attach-image/attach-image-core.mjs'],
  ['opencode/plugins/telegram-bridge/index.js', 'plugins/telegram-bridge/index.js'],
  ['opencode/plugins/telegram-bridge/telegram-core.mjs', 'plugins/telegram-bridge/telegram-core.mjs'],
]

function errorText(error) {
  return error && error.message ? error.message : String(error)
}

function resolveConfigDir(explicit) {
  if (explicit) return path.resolve(explicit)
  if (process.env.OPENCODE_CONFIG_DIR) return path.resolve(process.env.OPENCODE_CONFIG_DIR)
  return path.join(os.homedir(), '.config', 'opencode')
}

function parseArgs(argv) {
  const parsed = { configDir: null, dryRun: false, json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue }
    if (arg === '--dry-run') { parsed.dryRun = true; continue }
    if (arg === '--json') { parsed.json = true; continue }
    if (arg === '--config-dir' || arg.startsWith('--config-dir=')) {
      const equals = arg.indexOf('=')
      const value = equals === -1 ? argv[index + 1] : arg.slice(equals + 1)
      if (value === undefined || value === '') throw new Error('ключу --config-dir нужно значение')
      if (equals === -1) index += 1
      parsed.configDir = value
      continue
    }
    throw new Error(arg.startsWith('-') ? 'неизвестный ключ: ' + arg : 'лишний аргумент: ' + arg)
  }
  return parsed
}

function digest(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function gitCommit() {
  try {
    return execFileSync('git', ['-C', REPO, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

function sameFile(file, content) {
  try {
    return fs.readFileSync(file).equals(content)
  } catch {
    return false
  }
}

function deploy(options) {
  const configDir = resolveConfigDir(options.configDir)
  const target = path.join(configDir, 'workflow')
  const result = {
    ok: true,
    dryRun: Boolean(options.dryRun),
    source: REPO,
    target,
    commit: gitCommit(),
    files: [],
    error: null,
  }

  // `root` — каталог, от которого считается приёмник: рабочая копия workflow
  // или сам конфиг для глобальных плагинов.
  const entries = [
    ...FILES.map(([from, to]) => ({ from, to, root: target })),
    ...GLOBAL_FILES.map(([from, to]) => ({ from, to, root: configDir })),
  ]

  for (const entry of entries) {
    const source = path.join(REPO, entry.from)
    const destination = path.join(entry.root, entry.to)
    let content
    try {
      content = fs.readFileSync(source)
    } catch (error) {
      result.ok = false
      result.error = 'нет исходника ' + source + ' — ' + errorText(error)
      return result
    }
    result.files.push({
      path: entry.to,
      global: entry.root === configDir,
      sha256: digest(content),
      changed: !sameFile(destination, content),
    })
  }

  if (options.dryRun) {
    result.wouldWrite = result.files.filter((file) => file.changed).map((file) => file.path)
    return result
  }

  try {
    for (const entry of entries) {
      const source = path.join(REPO, entry.from)
      const destination = path.join(entry.root, entry.to)
      const content = fs.readFileSync(source)
      if (sameFile(destination, content)) continue
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      const temporary = destination + '.tmp'
      fs.writeFileSync(temporary, content)
      fs.renameSync(temporary, destination)
    }

    const manifest = {
      source: REPO,
      commit: result.commit,
      deployedAt: new Date().toISOString(),
      files: result.files.map((file) => ({ path: file.path, global: Boolean(file.global), sha256: file.sha256 })),
    }
    fs.mkdirSync(target, { recursive: true })
    const manifestFile = path.join(target, 'deploy.json')
    const manifestText = JSON.stringify(manifest, null, 2) + '\n'
    let current = null
    try { current = fs.readFileSync(manifestFile, 'utf8') } catch { /* файла ещё нет */ }
    if (current !== manifestText) fs.writeFileSync(manifestFile, manifestText)
  } catch (error) {
    result.ok = false
    result.error = 'запись: ' + errorText(error)
  }
  return result
}

function print(result, asJson) {
  if (asJson) {
    console.log(JSON.stringify(result))
    return
  }
  if (!result.ok) {
    console.log('deploy: не выполнено — ' + result.error)
    return
  }
  console.log('deploy: ' + (result.dryRun ? 'предпросмотр' : 'рабочая копия обновлена'))
  console.log('  источник: ' + result.source + (result.commit ? ' @ ' + result.commit : ''))
  console.log('  приёмник: ' + result.target)
  for (const file of result.files) {
    const mark = result.dryRun ? (file.changed ? 'обновил бы' : 'без изменений') : (file.changed ? 'обновлён' : 'без изменений')
    const label = (file.global ? '[config] ' : '') + file.path
    console.log('  ' + label.padEnd(36) + ' ' + mark + '  ' + file.sha256.slice(0, 12))
  }
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error('deploy: ' + errorText(error))
    return 2
  }
  if (options.help) {
    console.log([
      'node opencode/deploy.mjs [ключи]',
      '',
      'Раскладывает opencode/ и plugins/registry.mjs в <config>/workflow/,',
      'а плагин attach_image — в <config>/plugins/attach-image/.',
      '',
      '  --config-dir <путь>   каталог конфигурации OpenCode (по умолчанию ~/.config/opencode)',
      '  --dry-run             показать, что изменилось бы',
      '  --json                машинный вывод',
      '  --help                эта справка',
    ].join('\n'))
    return 0
  }
  const result = deploy(options)
  print(result, options.json)
  return result.ok ? 0 : 1
}

process.exitCode = await main()
