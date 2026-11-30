// Стенд и контейнер агента на одну задачу (issue).
//
// Сегодня диспетчер отдела держит одну рабочую копию, один стенд и одну сессию
// на проект (`plugins/dev-department.mjs`). Двум задачам одного проекта этого
// мало: они делят compose-проект и порты, и прогон одной задевает контейнеры и
// том базы другой. Этот лаунчер выводит ресурсы задачи из общего реестра
// проектов: своё worktree рядом с клоном, свой стенд приложения на своих портах
// и свой контейнер агента. Реестр задач — `<root>/.tasks/registry.json`, слот
// задачи — целое 1..70, порты выводятся из слота, а не из номера issue.
//
// Что сюда сознательно не входит: диспетчер DSH, реестр проектов, роли, скиллы
// и MCP; лаунчер не запускает `docker compose -p` ни для какого проекта, кроме
// `workflow-<N>` и `workflow-agent-<N>` из своего же реестра.
//
// Запуск:
//   node plugins/tools/task-stand.mjs up   --issue N [--slug s] [--base main]
//   node plugins/tools/task-stand.mjs down --issue N [--purge-worktree]
//   node plugins/tools/task-stand.mjs list [--json]
//   node plugins/tools/task-stand.mjs gc
//   флаги: --root <каталог> --dry-run --json --recreate --stand-only
//
// Коды выхода: 0 успех; 2 ошибка аргументов или неизвестная задача; 3 реестр
// занят; 4 worktree занят чужой работой или грязный; 5 упал docker/compose;
// 6 слоты кончились.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { REPO_ROOT } from './plugin-paths.mjs'

export const EXIT = Object.freeze({ ok: 0, args: 2, lock: 3, worktree: 4, docker: 5, slots: 6 })
export const SLOT_MIN = 1
export const SLOT_MAX = 70
export const LOCK_STALE_MS = 120 * 1000
// Сколько второй `up` ждёт освобождения реестра, прежде чем отдать код 3.
// Две сессии двух задач стартуют одновременно — это штатный случай, а не сбой.
export const LOCK_WAIT_MS = 60 * 1000
export const LOCK_RETRY_MS = 250
export const CLOSED_LIMIT = 200
export const DEFAULT_AGENT_IMAGE = 'opencode/agent:2.4.1'

export const USAGE = `task-stand — свой worktree, стенд и контейнер агента на задачу.

  node plugins/tools/task-stand.mjs up   --issue <N> [--slug <слаг>] [--base <ветка>]
  node plugins/tools/task-stand.mjs down --issue <N> [--purge-worktree]
  node plugins/tools/task-stand.mjs list [--json]
  node plugins/tools/task-stand.mjs gc

Флаги:
  --issue <N>        номер задачи (для up/down обязателен, положительное целое)
  --slug <слаг>      слаг ветки, по умолчанию task
  --base <ветка>     база новой ветки, по умолчанию main
  --root <каталог>   корень клона, по умолчанию корень репозитория
  --dry-run          напечатать внешние команды и ничего не запускать
  --json             машинный вывод
  --recreate         пересоздать контейнеры стенда и агента
  --purge-worktree   снять worktree задачи (down)
  --stand-only       поднять стенд без контейнера агента`

// Ошибка с кодом выхода: main печатает сообщение и возвращает код.
export class StandError extends Error {
  constructor(message, exitCode) {
    super(message)
    this.name = 'StandError'
    this.exitCode = exitCode
  }
}

// ── порты и слоты ─────────────────────────────────────────────────────────

/** Порты задачи выводятся из слота, а не из номера issue. */
export function slotPorts(slot) {
  const frontendPort = 8300 + 10 * (slot - 1)
  return { frontendPort, apiPort: frontendPort + 1, agentPort: 14100 + slot }
}

/**
 * Наименьший свободный слот 1..70. Слот активной задачи не переиспользуется, а
 * слот, чьи порты заняты на хосте (подставной пробник в тестах), пропускается.
 * Возвращает `{ slot, frontendPort, apiPort, agentPort }` или `null`.
 */
export async function allocateSlot(registry, options = {}) {
  const isPortFree = options.isPortFree || isPortFreeDefault
  const active = (registry.tasks || []).filter((task) => task.status !== 'closed')
  const used = new Set(active.map((task) => task.slot))
  for (let slot = SLOT_MIN; slot <= SLOT_MAX; slot += 1) {
    if (used.has(slot)) continue
    const ports = slotPorts(slot)
    let free = true
    for (const port of [ports.frontendPort, ports.apiPort, ports.agentPort]) {
      if (!(await isPortFree(port))) {
        free = false
        break
      }
    }
    if (free) return { slot, ...ports }
  }
  return null
}

/** Порт свободен на 0.0.0.0? `EADDRINUSE` — занят, прочие ошибки считаем свободным. */
export function isPortFreeDefault(port) {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', (error) => {
      try {
        server.close()
      } catch {
        // уже не слушает — закрывать нечего
      }
      resolve(error && error.code !== 'EADDRINUSE')
    })
    server.once('listening', () => {
      server.close(() => resolve(true))
    })
    server.listen(port, '0.0.0.0')
  })
}

// ── реестр задач ──────────────────────────────────────────────────────────

export function tasksDir(root) {
  return path.join(root, '.tasks')
}
export function registryFile(root) {
  return path.join(tasksDir(root), 'registry.json')
}
export function lockFile(root) {
  return path.join(tasksDir(root), 'registry.lock')
}

export function emptyRegistry() {
  return { version: 1, tasks: [], closed: [] }
}

/** Чтение реестра; пустой каталог и пустой файл — пустой реестр, а не сбой. */
export function readRegistry(root) {
  const file = registryFile(root)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return emptyRegistry()
    throw error
  }
  if (text.trim() === '') return emptyRegistry()
  let doc
  try {
    doc = JSON.parse(text)
  } catch (error) {
    throw new StandError('реестр ' + file + ' не разобран как JSON: ' + error.message, EXIT.args)
  }
  const registry = emptyRegistry()
  if (Array.isArray(doc.tasks)) registry.tasks = doc.tasks
  if (Array.isArray(doc.closed)) registry.closed = doc.closed
  return registry
}

/**
 * Атомарная запись: временный файл рядом + `rename`. Так читатель не увидит
 * полузаписанный реестр, даже если процесс упадёт между байтами.
 */
export function writeRegistry(root, registry) {
  const dir = tasksDir(root)
  fs.mkdirSync(dir, { recursive: true })
  const file = registryFile(root)
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
  const body = JSON.stringify({
    version: 1,
    tasks: registry.tasks || [],
    closed: (registry.closed || []).slice(-CLOSED_LIMIT),
  }, null, 2) + '\n'
  fs.writeFileSync(tmp, body)
  fs.renameSync(tmp, file)
}

/**
 * Захват блокировки реестра. Файл лок старше 120 с считается брошенным (процесс
 * упал) и перехватывается с записью в stdout: иначе одна упавшая задача
 * заблокировала бы лаунчер навсегда. Живой лок не отдаётся сразу: второй `up`
 * ждёт освобождения до `LOCK_WAIT_MS` (параллельный старт двух задач — штатный
 * случай), и только исчерпав ожидание возвращает `null` (код 3).
 */
export async function acquireLock(root, options = {}) {
  const now = options.now || Date.now
  const log = options.log || (() => {})
  const waitMs = options.waitMs === undefined ? LOCK_WAIT_MS : options.waitMs
  const retryMs = options.retryMs === undefined ? LOCK_RETRY_MS : options.retryMs
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const file = lockFile(root)
  const token = String(process.pid) + '-' + Math.random().toString(36).slice(2)
  // Снимаем только свой лок: если лок уже перехватили (брошенный по возрасту),
  // удаление по одному факту существования снесло бы чужой.
  const release = () => {
    try {
      if (fs.readFileSync(file, 'utf8') === token) fs.unlinkSync(file)
    } catch {
      // уже нет — снимать нечего
    }
  }
  fs.mkdirSync(tasksDir(root), { recursive: true })
  const deadline = now() + waitMs
  let waited = false
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx')
      fs.writeSync(fd, token)
      fs.closeSync(fd)
      if (waited) log('реестр: лок освободился — продолжаю')
      return { file, token, release }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      let stat
      try {
        stat = fs.statSync(file)
      } catch {
        // лок сняли между попытками — забираем сразу
        continue
      }
      const age = now() - stat.mtimeMs
      if (age > LOCK_STALE_MS) {
        log('реестр: лок старше ' + Math.round(age / 1000) + ' с — перехватываю брошенный ' + file)
        try {
          fs.unlinkSync(file)
        } catch {
          // кто-то успел раньше — следующая попытка честно упрётся снова
        }
        continue
      }
      if (now() >= deadline) return null
      if (!waited) {
        log('реестр: лок занят другой задачей — жду до ' + Math.round(waitMs / 1000) + ' с')
        waited = true
      }
      await sleep(retryMs)
    }
  }
}

// ── worktree ──────────────────────────────────────────────────────────────

/** worktree задачи лежит рядом с клоном, а не внутри него. */
export function worktreePathFor(root, issue) {
  return path.join(path.dirname(root), path.basename(root) + '-tasks', 'issue-' + issue)
}
export function branchFor(issue, slug) {
  return 'feature/' + issue + '-' + slug
}

/** Разбор `git worktree list --porcelain` на записи о ветках вида feature/<N>-*. */
export function findWorktreeInPorcelain(text, issue) {
  const entries = []
  let current = null
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current)
      current = { path: line.slice('worktree '.length), branch: null }
    } else if (line.startsWith('branch ') && current) {
      current.branch = line.slice('branch '.length)
    } else if (line === '' && current) {
      entries.push(current)
      current = null
    }
  }
  if (current) entries.push(current)
  const prefix = 'refs/heads/feature/' + issue + '-'
  return entries.find((entry) => entry.branch && entry.branch.startsWith(prefix)) || null
}

function worktreeBusy(issue) {
  return new StandError('worktree issue ' + issue + ' занят незакоммиченной работой', EXIT.worktree)
}

function checkWorktreeClean(runner, worktree, issue) {
  const res = runner.command('git', ['-C', worktree, 'status', '--porcelain'])
  if (res.status !== 0 || String(res.stdout || '').trim() !== '') throw worktreeBusy(issue)
}

function branchExists(runner, root, ref) {
  return runner.command('git', ['-C', root, 'rev-parse', '--verify', '--quiet', ref]).status === 0
}

/**
 * Каталог worktree задачи. Порядок:
 *   (a) запись реестра с существующим каталогом — переиспользовать;
 *   (b) живое worktree на ветке feature/<N>-* — взять его;
 *   (c) ветка уже есть локально/в origin — `git worktree add` без `-b`;
 *   (d) иначе — `git worktree add -b feature/<N>-<слаг> <путь> origin/<base>`.
 * Грязный worktree — отказ с кодом 4: чужую работу лаунчер не трогает.
 *
 * В dry-run внешние команды не выполняются, поэтому проверки (b) и (c/d)
 * заменяются печатью «как если бы ветки не было»: смотрим только то, что можно
 * увидеть файловой системой.
 */
export function resolveWorktree(options) {
  const { root, issue, slug, base, registry, runner } = options
  const dryRun = Boolean(runner.dryRun)
  const existing = (registry.tasks || []).find((task) => task.issue === issue && task.status !== 'closed')
  const target = existing && existing.worktree ? existing.worktree : worktreePathFor(root, issue)
  const branch = existing && existing.branch ? existing.branch : branchFor(issue, slug)
  const rootResolved = path.resolve(root)
  // Сама рабочая копия — не worktree задачи: писать в неё `.env` и поднимать из
  // неё стенд значит затереть чужое состояние. Ветка задачи, выписанная в клоне,
  // — отказ, а не «нашли worktree».
  const inWorkingCopy = (candidate) => path.resolve(candidate) === rootResolved
  const refuseWorkingCopy = (usedBranch) => new StandError(
    'ветка ' + usedBranch + ' выписана в рабочей копии; запускайте из клона на main или передайте --root другого клона',
    EXIT.worktree,
  )

  // (a) запись реестра и живой каталог
  if (existing && existing.worktree && fs.existsSync(existing.worktree)) {
    if (inWorkingCopy(existing.worktree)) throw refuseWorkingCopy(existing.branch || branch)
    if (!dryRun) checkWorktreeClean(runner, existing.worktree, issue)
    return { path: existing.worktree, branch: existing.branch || branch, reused: true }
  }
  if (dryRun && existing && fs.existsSync(target)) {
    return { path: target, branch, reused: true }
  }

  // (b) чужое (или прежнее) worktree на нужной ветке
  if (!dryRun) {
    const list = runner.command('git', ['-C', root, 'worktree', 'list', '--porcelain'])
    const found = findWorktreeInPorcelain(list.stdout, issue)
    if (found) {
      const foundBranch = found.branch.replace(/^refs\/heads\//, '')
      if (inWorkingCopy(found.path)) throw refuseWorkingCopy(foundBranch)
      checkWorktreeClean(runner, found.path, issue)
      return { path: found.path, branch: foundBranch, reused: true }
    }
  }

  // (c/d) создание
  if (!dryRun && fs.existsSync(target)) {
    // Каталог есть, но в реестре его нет: считаем его worktree задачи и не
    // затираем. Грязь внутри — чужую работу не сбрасываем.
    if (inWorkingCopy(target)) throw refuseWorkingCopy(branch)
    checkWorktreeClean(runner, target, issue)
    return { path: target, branch, reused: true }
  }

  if (dryRun) {
    runner.command('git', ['-C', root, 'fetch', 'origin'])
    runner.command('git', ['-C', root, 'worktree', 'add', '-b', branch, target, 'origin/' + base])
    return { path: target, branch, reused: false }
  }

  const fetched = runner.command('git', ['-C', root, 'fetch', 'origin'])
  if (fetched.status !== 0) {
    throw new StandError(String(fetched.stderr || '').trim() || 'git fetch origin завершился с кодом ' + fetched.status, EXIT.worktree)
  }
  let add
  if (branchExists(runner, root, 'refs/heads/' + branch)) {
    add = runner.command('git', ['-C', root, 'worktree', 'add', target, branch])
  } else if (branchExists(runner, root, 'refs/remotes/origin/' + branch)) {
    // Имя без `origin/`: git сам заведёт локальную ветку от следящей. С
    // `origin/<ветка>` worktree встал бы в detached HEAD, и работа задачи шла бы
    // мимо ветки: коммиты и push не попадали бы в `feature/<N>-*`.
    add = runner.command('git', ['-C', root, 'worktree', 'add', target, branch])
  } else {
    add = runner.command('git', ['-C', root, 'worktree', 'add', '-b', branch, target, 'origin/' + base])
  }
  if (add.status !== 0) {
    throw new StandError(String(add.stderr || '').trim() || 'git worktree add завершился с кодом ' + add.status, EXIT.worktree)
  }
  return { path: target, branch, reused: false }
}

// ── файлы .env ────────────────────────────────────────────────────────────

const KEY_LINE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/

/**
 * `.env` стенда: копия примера с заменой ровно трёх ключей. Остальные строки
 * примера переносятся дословно. Ключи из рабочей копии (`<root>/app/.env`),
 * которых в примере нет, дописываются в конец: иначе стенд задачи потерял бы
 * настройки, которых не описал пример.
 */
export function renderEnv(exampleText, fields, workingEnvText = null) {
  const overrides = {
    COMPOSE_PROJECT_NAME: String(fields.project),
    FRONTEND_PORT: String(fields.frontendPort),
    API_PORT: String(fields.apiPort),
  }
  // `REGISTRY_TOKEN` есть в примере заглушкой, но на стенде задачи нужен тот же
  // токен, что в рабочей копии: иначе ручки `/api/registry` отвечают 401. Раз
  // ключ объявлен в примере, общий перенос «ключей, которых нет в примере» его не
  // подхватывает — кладём значение в overrides явно.
  if (workingEnvText !== null && workingEnvText !== undefined) {
    for (const raw of String(workingEnvText).split('\n')) {
      const match = KEY_LINE.exec(raw.replace(/\r$/, ''))
      if (match && match[1] === 'REGISTRY_TOKEN') {
        overrides.REGISTRY_TOKEN = match[2]
        break
      }
    }
  }
  const source = String(exampleText)
  const hadTrailingNewline = source.endsWith('\n')
  const rawLines = source.split('\n')
  if (hadTrailingNewline) rawLines.pop()
  const exampleKeys = new Set()
  const out = rawLines.map((line) => {
    const match = KEY_LINE.exec(line)
    if (!match) return line
    const key = match[1]
    exampleKeys.add(key)
    if (Object.prototype.hasOwnProperty.call(overrides, key)) return key + '=' + overrides[key]
    return line
  })

  if (workingEnvText !== null && workingEnvText !== undefined) {
    const extras = []
    for (const raw of String(workingEnvText).split('\n')) {
      const match = KEY_LINE.exec(raw.replace(/\r$/, ''))
      if (!match) continue
      const key = match[1]
      if (exampleKeys.has(key) || Object.prototype.hasOwnProperty.call(overrides, key)) continue
      if (extras.some((extra) => extra.key === key)) continue
      extras.push({ key, value: match[2] })
    }
    if (extras.length > 0) {
      if (out.length > 0 && out[out.length - 1].trim() !== '') out.push('')
      out.push('# Перенесено из рабочей копии app/.env')
      for (const extra of extras) out.push(extra.key + '=' + extra.value)
    }
  }

  return out.join('\n') + '\n'
}

/** `agent.env` задачи: ровно шесть ключей, пути и порты из реестра. */
export function renderAgentEnv(fields) {
  return [
    'WORKSPACE=' + fields.worktree,
    'OPENCODE_STATE=' + fields.stateDir,
    'AGENT_PORT=' + fields.agentPort,
    'AGENT_IMAGE=' + fields.agentImage,
    'API_URL=http://host.docker.internal:' + fields.apiPort,
    'FRONTEND_URL=http://host.docker.internal:' + fields.frontendPort,
  ].join('\n') + '\n'
}

// ── внешние команды ───────────────────────────────────────────────────────

export function formatCommand(cmd, args = [], cwd) {
  const quote = (value) => (/[\s"]/u.test(String(value)) ? '"' + String(value).replace(/"/g, '\\"') + '"' : String(value))
  let line = [cmd, ...args].map(quote).join(' ')
  if (cwd) line += '  (cwd: ' + cwd + ')'
  return line
}

/**
 * Обёртка над внешними командами. В dry-run команды не выполняются: строки
 * копятся в `lines`, а вызывающий печатает их. Файловые записи — тоже «команды»
 * (`write <файл>`), потому что dry-run обязан показать полный план.
 */
export class ExecRunner {
  constructor(deps, options = {}) {
    this.deps = deps
    this.dryRun = Boolean(options.dryRun)
    this.lines = []
  }

  command(cmd, args = [], options = {}) {
    const line = formatCommand(cmd, args, options.cwd)
    this.lines.push(line)
    if (this.dryRun) return { status: 0, stdout: '', stderr: '' }
    this.deps.log(line)
    return this.deps.exec(cmd, args, options)
  }

  write(file, content) {
    this.lines.push('write ' + file)
    if (this.dryRun) return
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
}

export function defaultExec(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    cwd: options.cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    timeout: options.timeout || 0,
  })
  return {
    status: result.status === null ? 1 : result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error || null,
  }
}

export function defaultDeps() {
  return {
    root: REPO_ROOT,
    exec: defaultExec,
    isPortFree: isPortFreeDefault,
    now: Date.now,
    log: (...args) => console.log(...args),
    err: (...args) => console.error(...args),
    agentImage: process.env.AGENT_IMAGE || DEFAULT_AGENT_IMAGE,
  }
}

// ── аргументы ─────────────────────────────────────────────────────────────

function argError(message) {
  return new StandError(message, EXIT.args)
}

export function parseArgs(argv) {
  const result = {
    command: null,
    issue: null,
    slug: 'task',
    base: 'main',
    root: null,
    dryRun: false,
    json: false,
    recreate: false,
    purgeWorktree: false,
    standOnly: false,
    help: false,
  }
  const args = [...argv]
  while (args.length > 0) {
    const arg = args.shift()
    if (arg === '-h') {
      result.help = true
      continue
    }
    if (!arg.startsWith('--')) {
      if (result.command === null) {
        result.command = arg
        continue
      }
      throw argError('лишний аргумент: ' + arg)
    }
    let name = arg
    let value
    const eq = arg.indexOf('=')
    if (eq !== -1) {
      name = arg.slice(0, eq)
      value = arg.slice(eq + 1)
    }
    const take = () => {
      if (value !== undefined) return value
      const next = args.shift()
      if (next === undefined) throw argError('флагу ' + name + ' нужно значение')
      return next
    }
    switch (name) {
      case '--help':
        result.help = true
        break
      case '--issue': {
        const raw = take()
        if (!/^\d+$/.test(raw) || Number(raw) <= 0) throw argError('--issue должен быть положительным целым, получено: ' + raw)
        result.issue = Number(raw)
        break
      }
      case '--slug': {
        const raw = take()
        if (raw.trim() === '') throw argError('--slug не может быть пустым')
        result.slug = raw.trim()
        break
      }
      case '--base': {
        const raw = take()
        if (raw.trim() === '') throw argError('--base не может быть пустым')
        result.base = raw.trim()
        break
      }
      case '--root':
        result.root = take()
        break
      case '--dry-run':
        result.dryRun = true
        break
      case '--json':
        result.json = true
        break
      case '--recreate':
        result.recreate = true
        break
      case '--purge-worktree':
        result.purgeWorktree = true
        break
      case '--stand-only':
        result.standOnly = true
        break
      default:
        throw argError('неизвестный флаг: ' + name)
    }
  }
  return result
}

// ── команды ───────────────────────────────────────────────────────────────

function readFileOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function requireIssue(parsed) {
  if (parsed.issue === null) throw argError('для команды ' + parsed.command + ' нужен --issue <N>')
  return parsed.issue
}

function runList(options) {
  const { root, json, log } = options
  const registry = readRegistry(root)
  if (json) {
    log(JSON.stringify({ version: 1, tasks: registry.tasks, closed: registry.closed }))
    return EXIT.ok
  }
  if (registry.tasks.length === 0) {
    log('Активных задач нет. Закрытых: ' + (registry.closed || []).length)
    return EXIT.ok
  }
  const header = ['issue', 'slot', 'frontend', 'api', 'agent', 'compose', 'branch', 'status']
  const rows = registry.tasks.map((task) => [
    String(task.issue),
    String(task.slot),
    String(task.frontendPort),
    String(task.apiPort),
    String(task.agentPort),
    String(task.composeProject || ''),
    String(task.branch || ''),
    String(task.status || 'active'),
  ])
  const widths = header.map((title, index) => Math.max(title.length, ...rows.map((row) => row[index].length)))
  const format = (row) => row.map((cell, index) => cell.padEnd(widths[index])).join('  ').trimEnd()
  log(format(header))
  for (const row of rows) log(format(row))
  if ((registry.closed || []).length > 0) log('Закрытых задач: ' + registry.closed.length)
  return EXIT.ok
}

async function runUp(options) {
  const { root, parsed, deps, log, dryRun } = options
  const issue = requireIssue(parsed)
  let lock = null
  if (!dryRun) {
    lock = await acquireLock(root, { now: deps.now, log, waitMs: deps.lockWaitMs, retryMs: deps.lockRetryMs, sleep: deps.sleep })
    if (!lock) throw new StandError('реестр .tasks/registry.lock занят другой задачей', EXIT.lock)
  }
  try {
    const registry = readRegistry(root)
    const runner = new ExecRunner(deps, { dryRun })
    let record = registry.tasks.find((task) => task.issue === issue && task.status !== 'closed')
    let slotInfo
    if (record) {
      slotInfo = { slot: record.slot, frontendPort: record.frontendPort, apiPort: record.apiPort, agentPort: record.agentPort }
    } else {
      slotInfo = await allocateSlot(registry, { isPortFree: deps.isPortFree })
      if (slotInfo === null) throw new StandError('свободных слотов нет (1..' + SLOT_MAX + ')', EXIT.slots)
    }

    const worktree = resolveWorktree({ root, issue, slug: parsed.slug, base: parsed.base, registry, runner })
    const appDir = path.join(worktree.path, 'app')

    // .env стенда: пример берём из worktree, если он там уже есть, иначе из клона.
    const exampleText = readFileOrNull(path.join(appDir, '.env.example'))
      ?? readFileOrNull(path.join(root, 'app', '.env.example'))
    if (exampleText === null) throw new StandError('не найден app/.env.example ни в worktree, ни в клоне', EXIT.args)
    const workingEnvText = readFileOrNull(path.join(root, 'app', '.env'))
    const envText = renderEnv(exampleText, {
      project: 'workflow-' + issue,
      frontendPort: slotInfo.frontendPort,
      apiPort: slotInfo.apiPort,
    }, workingEnvText)
    runner.write(path.join(appDir, '.env'), envText)

    const taskDir = path.join(tasksDir(root), String(issue))
    const stateDir = path.join(taskDir, 'opencode')
    const agentImage = deps.agentImage || DEFAULT_AGENT_IMAGE
    if (!parsed.standOnly) {
      const agentEnv = renderAgentEnv({
        worktree: worktree.path,
        stateDir,
        agentPort: slotInfo.agentPort,
        agentImage,
        apiPort: slotInfo.apiPort,
        frontendPort: slotInfo.frontendPort,
      })
      runner.write(path.join(taskDir, 'agent.env'), agentEnv)
    }

    // Запись реестра — до docker: если docker упадёт, повторный up найдёт свой
    // слот и worktree, а не выделит задаче второй.
    if (!dryRun) {
      const nowIso = new Date().toISOString()
      const next = record || { issue, createdAt: nowIso }
      Object.assign(next, {
        issue,
        slug: (record && record.slug) || parsed.slug,
        slot: slotInfo.slot,
        frontendPort: slotInfo.frontendPort,
        apiPort: slotInfo.apiPort,
        agentPort: slotInfo.agentPort,
        composeProject: 'workflow-' + issue,
        agentProject: 'workflow-agent-' + issue,
        worktree: worktree.path,
        branch: worktree.branch,
        status: 'active',
        updatedAt: nowIso,
      })
      if (record) {
        const index = registry.tasks.findIndex((task) => task.issue === issue)
        registry.tasks[index] = next
      } else {
        registry.tasks.push(next)
      }
      registry.closed = (registry.closed || []).filter((task) => task.issue !== issue).slice(-CLOSED_LIMIT)
      writeRegistry(root, registry)
    }

    // Запись реестра сделана — лок больше не защищает ничего. Держать его через
    // `docker compose up --build` (минуты) значит упереться в порог брошенности
    // 120 с и дать второму `up` перехватить живой лок.
    if (lock) {
      lock.release()
      lock = null
    }

    // Стенд приложения.
    const standArgs = ['compose', '-p', 'workflow-' + issue, '--env-file', '.env', '-f', 'docker-compose.yml', 'up', '-d', '--build']
    if (parsed.recreate) standArgs.push('--force-recreate')
    const stand = runner.command('docker', standArgs, { cwd: appDir })
    if (stand.status !== 0) {
      throw new StandError(String(stand.stderr || '').trim() || 'docker compose up завершился с кодом ' + stand.status, EXIT.docker)
    }

    // Контейнер агента: секреты лаунчер не читает и не копирует.
    if (!parsed.standOnly) {
      const secrets = path.join(tasksDir(root), 'agent.secrets.env')
      // В dry-run команду печатаем всегда: файл секретов мог быть заведён руками.
      if (!dryRun && !fs.existsSync(secrets)) {
        log('агент не поднят: нет ' + secrets + ' — секреты заводятся вручную один раз. Стенд поднят.')
      } else {
        const agentArgs = [
          'compose', '-p', 'workflow-agent-' + issue,
          '-f', path.join(root, 'plugins', 'tools', 'task-stand', 'agent.compose.yml'),
          '--env-file', path.join(taskDir, 'agent.env'),
          '--env-file', secrets,
          'up', '-d',
        ]
        if (parsed.recreate) agentArgs.push('--force-recreate')
        const agent = runner.command('docker', agentArgs, {})
        if (agent.status !== 0) {
          throw new StandError(String(agent.stderr || '').trim() || 'docker compose up агента завершился с кодом ' + agent.status, EXIT.docker)
        }
      }
    }

    if (dryRun) {
      for (const line of runner.lines) log(line)
      return EXIT.ok
    }
    if (parsed.json) {
      log(JSON.stringify({
        issue,
        slot: slotInfo.slot,
        frontendPort: slotInfo.frontendPort,
        apiPort: slotInfo.apiPort,
        agentPort: slotInfo.agentPort,
        composeProject: 'workflow-' + issue,
        worktree: worktree.path,
        branch: worktree.branch,
        agent: !parsed.standOnly,
      }))
    } else {
      log('задача #' + issue + ': слот ' + slotInfo.slot + ', порты ' + slotInfo.frontendPort + '/' +
        slotInfo.apiPort + '/' + slotInfo.agentPort + ', worktree ' + worktree.path)
    }
    return EXIT.ok
  } finally {
    if (lock) lock.release()
  }
}

function dockerFailure(result, what) {
  return new StandError(String(result.stderr || '').trim() || what + ' завершился с кодом ' + result.status, EXIT.docker)
}

function removeByLabel(runner, project) {
  // Пустой stdout при ненулевом статусе — не «ничего нет», а недоступный Docker.
  // Проглотить сбой значит отчитаться успехом при живых контейнерах и томе.
  const listed = runner.command('docker', ['ps', '-a', '--filter', 'label=com.docker.compose.project=' + project, '--format', '{{.ID}}'])
  if (listed.status !== 0) throw dockerFailure(listed, 'docker ps')
  const ids = String(listed.stdout || '').split('\n').map((value) => value.trim()).filter(Boolean)
  if (ids.length > 0) {
    const removed = runner.command('docker', ['rm', '-f', ...ids])
    if (removed.status !== 0) throw dockerFailure(removed, 'docker rm')
  }
  const volumes = runner.command('docker', ['volume', 'ls', '--filter', 'label=com.docker.compose.project=' + project, '--format', '{{.Name}}'])
  if (volumes.status !== 0) throw dockerFailure(volumes, 'docker volume ls')
  const names = String(volumes.stdout || '').split('\n').map((value) => value.trim()).filter(Boolean)
  if (names.length > 0) {
    const removed = runner.command('docker', ['volume', 'rm', ...names])
    if (removed.status !== 0) throw dockerFailure(removed, 'docker volume rm')
  }
}

/** Снятие worktree и `.tasks/<N>/` — общий путь для активной и уже закрытой записи. */
function purgeWorktreeFiles(runner, options) {
  const { root, issue, worktree, dryRun, log } = options
  if (fs.existsSync(worktree)) {
    const removed = runner.command('git', ['-C', root, 'worktree', 'remove', worktree])
    if (removed.status !== 0) {
      const forced = runner.command('git', ['-C', root, 'worktree', 'remove', '--force', worktree])
      if (forced.status !== 0) {
        throw new StandError(String(forced.stderr || '').trim() || 'git worktree remove завершился с кодом ' + forced.status, EXIT.worktree)
      }
    }
  }
  const taskDir = path.join(tasksDir(root), String(issue))
  if (dryRun) log('remove ' + taskDir)
  else fs.rmSync(taskDir, { recursive: true, force: true })
}

async function runDown(options) {
  const { root, parsed, deps, log, dryRun } = options
  const issue = requireIssue(parsed)
  let lock = null
  if (!dryRun) {
    lock = await acquireLock(root, { now: deps.now, log, waitMs: deps.lockWaitMs, retryMs: deps.lockRetryMs, sleep: deps.sleep })
    if (!lock) throw new StandError('реестр .tasks/registry.lock занят другой задачей', EXIT.lock)
  }
  try {
    const registry = readRegistry(root)
    const record = registry.tasks.find((task) => task.issue === issue && task.status !== 'closed')
    const closed = (registry.closed || []).find((task) => task.issue === issue)
    if (!record && !closed) {
      throw new StandError('неизвестная задача #' + issue + ': записи нет в ' + registryFile(root), EXIT.args)
    }
    if (!record && closed) {
      // По закрытой записи `down` идемпотентен, но `--purge-worktree` обязан
      // довести снятие до конца: без этого флаг работает только в правильном
      // порядке, а брошенные worktree копятся и из CLI их уже не снять.
      if (!parsed.purgeWorktree) {
        log('задача #' + issue + ' уже закрыта')
        return EXIT.ok
      }
      const runner = new ExecRunner(deps, { dryRun })
      const worktree = closed.worktree || worktreePathFor(root, issue)
      purgeWorktreeFiles(runner, { root, issue, worktree, dryRun, log })
      if (!dryRun) {
        registry.closed = (registry.closed || []).filter((task) => task.issue !== issue)
        writeRegistry(root, registry)
      }
      if (dryRun) {
        for (const line of runner.lines) log(line)
        return EXIT.ok
      }
      log('задача #' + issue + ' уже закрыта, worktree снят')
      return EXIT.ok
    }

    const runner = new ExecRunner(deps, { dryRun })
    const worktree = record.worktree || worktreePathFor(root, issue)
    const worktreeExists = fs.existsSync(worktree)
    const taskDir = path.join(tasksDir(root), String(issue))
    const agentCompose = path.join(root, 'plugins', 'tools', 'task-stand', 'agent.compose.yml')
    const agentEnv = path.join(taskDir, 'agent.env')
    const secrets = path.join(tasksDir(root), 'agent.secrets.env')

    if (dryRun) {
      runner.command('docker', ['compose', '-p', 'workflow-agent-' + issue, '-f', agentCompose, '--env-file', agentEnv, '--env-file', secrets, 'down'], {})
      runner.command('docker', ['compose', '-p', 'workflow-' + issue, '--env-file', '.env', '-f', 'docker-compose.yml', 'down', '-v'], { cwd: path.join(worktree, 'app') })
    } else if (worktreeExists) {
      // Штатный путь: compose-файлы на месте, снимаем свои проекты.
      if (fs.existsSync(agentCompose) && fs.existsSync(agentEnv)) {
        const args = ['compose', '-p', 'workflow-agent-' + issue, '-f', agentCompose, '--env-file', agentEnv]
        if (fs.existsSync(secrets)) args.push('--env-file', secrets)
        args.push('down')
        runner.command('docker', args, {})
      } else {
        removeByLabel(runner, 'workflow-agent-' + issue)
      }
      const appDir = path.join(worktree, 'app')
      if (fs.existsSync(path.join(appDir, '.env'))) {
        const stand = runner.command('docker', ['compose', '-p', 'workflow-' + issue, '--env-file', '.env', '-f', 'docker-compose.yml', 'down', '-v'], { cwd: appDir })
        if (stand.status !== 0) {
          throw new StandError(String(stand.stderr || '').trim() || 'docker compose down завершился с кодом ' + stand.status, EXIT.docker)
        }
      } else {
        removeByLabel(runner, 'workflow-' + issue)
      }
    } else {
      // worktree пропал — снимаем ресурсы по метке compose-проекта, без файлов.
      removeByLabel(runner, 'workflow-agent-' + issue)
      removeByLabel(runner, 'workflow-' + issue)
    }

    if (parsed.purgeWorktree) {
      purgeWorktreeFiles(runner, { root, issue, worktree, dryRun, log })
    } else if (!dryRun) {
      // agent.env больше не нужен; состояние opencode и worktree остаются.
      fs.rmSync(agentEnv, { force: true })
    }

    if (!dryRun) {
      registry.tasks = registry.tasks.filter((task) => task.issue !== issue)
      if (parsed.purgeWorktree) {
        registry.closed = (registry.closed || []).filter((task) => task.issue !== issue)
      } else {
        const closedRecord = { ...record, status: 'closed', closedAt: new Date().toISOString() }
        registry.closed = [...(registry.closed || []).filter((task) => task.issue !== issue), closedRecord].slice(-CLOSED_LIMIT)
      }
      writeRegistry(root, registry)
    }

    if (dryRun) {
      for (const line of runner.lines) log(line)
      return EXIT.ok
    }
    log('задача #' + issue + ' остановлена' + (parsed.purgeWorktree ? ', worktree снят' : ', worktree сохранён'))
    return EXIT.ok
  } finally {
    if (lock) lock.release()
  }
}

async function runGc(options) {
  const { root, parsed, deps, log, dryRun } = options
  let lock = null
  if (!dryRun) {
    lock = await acquireLock(root, { now: deps.now, log, waitMs: deps.lockWaitMs, retryMs: deps.lockRetryMs, sleep: deps.sleep })
    if (!lock) throw new StandError('реестр .tasks/registry.lock занят другой задачей', EXIT.lock)
  }
  try {
    const registry = readRegistry(root)
    const runner = new ExecRunner(deps, { dryRun })
    const removed = []
    for (const record of [...registry.tasks]) {
      if (record.status === 'closed') continue
      const worktree = record.worktree || worktreePathFor(root, record.issue)
      if (fs.existsSync(worktree)) continue // живой worktree не трогаем
      removeByLabel(runner, 'workflow-agent-' + record.issue)
      removeByLabel(runner, 'workflow-' + record.issue)
      removed.push(record.issue)
      registry.tasks = registry.tasks.filter((task) => task.issue !== record.issue)
      registry.closed = [...(registry.closed || []), { ...record, status: 'closed', closedAt: new Date().toISOString() }].slice(-CLOSED_LIMIT)
    }
    if (!dryRun && removed.length > 0) writeRegistry(root, registry)
    if (parsed.json) {
      log(JSON.stringify({ removed }))
    } else if (removed.length > 0) {
      log('gc: снято задач ' + removed.length + ' (' + removed.join(', ') + ')')
    } else {
      log('gc: нечего убирать')
    }
    if (dryRun) for (const line of runner.lines) log(line)
    return EXIT.ok
  } finally {
    if (lock) lock.release()
  }
}

// ── точка входа ───────────────────────────────────────────────────────────

export async function main(argv, deps = {}) {
  const cache = { ...defaultDeps(), ...deps }
  try {
    const parsed = parseArgs(argv)
    if (parsed.help) {
      cache.log(USAGE)
      return EXIT.ok
    }
    const root = path.resolve(parsed.root || cache.root || REPO_ROOT)
    const common = { root, parsed, deps: cache, log: cache.log, err: cache.err, dryRun: parsed.dryRun }
    switch (parsed.command) {
      case 'up':
        return await runUp(common)
      case 'down':
        return await runDown(common)
      case 'list':
        return runList({ root, json: parsed.json, log: cache.log })
      case 'gc':
        return await runGc(common)
      default:
        throw argError(parsed.command === null ? 'не названа команда: up, down, list или gc' : 'неизвестная команда: ' + parsed.command)
    }
  } catch (error) {
    if (error instanceof StandError) {
      cache.err(error.message)
      return error.exitCode
    }
    cache.err(error && error.message ? error.message : String(error))
    return 1
  }
}

const invokedDirectly = process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((error) => {
    console.error(error && error.message ? error.message : String(error))
    process.exit(1)
  })
}
