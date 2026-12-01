// Проверка лаунчера задач `plugins/tools/task-stand.mjs`. Живёт в песочном
// каталоге внутри $TEMP: настоящий docker, git и реестр задач не трогаются.
// Внешние команды подменяются через `deps.exec` и подставной `runner`.
// Запуск: node plugins/tools/tests/task-stand.test.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import * as mod from '../task-stand.mjs'

let failures = 0
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log((ok ? 'ok    ' : 'ФЕЙЛ  ') + name + ' → ' + JSON.stringify(actual) + (ok ? '' : ' (ожидалось ' + JSON.stringify(expected) + ')'))
}
function checkText(name, haystack, needle) {
  const ok = String(haystack).includes(needle)
  if (!ok) failures += 1
  console.log((ok ? 'ok    ' : 'ФЕЙЛ  ') + name + ' → ' + (ok ? 'есть «' + needle + '»' : 'НЕТ «' + needle + '», текст: ' + String(haystack).slice(0, 500)))
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'task-stand-'))
const root = path.join(sandbox, 'repo')
const appDir = path.join(root, 'app')
fs.mkdirSync(appDir, { recursive: true })
const exampleText = [
  '# пример стенда',
  'POSTGRES_USER=workflow',
  'POSTGRES_PASSWORD=workflow',
  'COMPOSE_PROJECT_NAME=workflow-agent',
  'FRONTEND_PORT=8095',
  'API_PORT=8096',
  'REGISTRY_TOKEN=change-me',
  '',
].join('\n')
fs.writeFileSync(path.join(appDir, '.env.example'), exampleText)

const quiet = { log: () => {}, err: () => {} }
function makeExec(handler) {
  const calls = []
  const exec = (cmd, args, options = {}) => {
    calls.push({ cmd, args, options })
    const result = handler ? handler(cmd, args, options) : undefined
    return result || { status: 0, stdout: '', stderr: '' }
  }
  exec.calls = calls
  return exec
}
function scriptedRunner(handler) {
  const calls = []
  return {
    dryRun: false,
    calls,
    command(cmd, args = [], options = {}) {
      calls.push({ cmd, args, options })
      return handler(cmd, args, options) || { status: 0, stdout: '', stderr: '' }
    },
  }
}

console.log('=== рабочий каталог: ' + sandbox + ' ===')

// ── 1. разбор аргументов ───────────────────────────────────────────────────
{
  const parsed = mod.parseArgs(['up', '--issue', '1'])
  check('аргументы: команда и умолчания', [parsed.command, parsed.issue, parsed.slug, parsed.base], ['up', 1, 'task', 'main'])
  const full = mod.parseArgs(['down', '--issue=42', '--slug', 'x', '--base', 'dev', '--root', 'r', '--dry-run', '--json', '--recreate', '--purge-worktree', '--stand-only'])
  check('аргументы: все флаги', [full.command, full.issue, full.slug, full.base, full.root, full.dryRun, full.json, full.recreate, full.purgeWorktree, full.standOnly], ['down', 42, 'x', 'dev', 'r', true, true, true, true, true])
  let badIssue = null
  try { mod.parseArgs(['up', '--issue', '0']) } catch (error) { badIssue = error }
  check('аргументы: issue 0 — код 2', badIssue && badIssue.exitCode, 2)
  let badFlag = null
  try { mod.parseArgs(['up', '--issue', '1', '--nope']) } catch (error) { badFlag = error }
  check('аргументы: неизвестный флаг — код 2', badFlag && badFlag.exitCode, 2)
  check('аргументы: --help печатает справку', mod.parseArgs(['--help']).help, true)
  check('аргументы: -h печатает справку', mod.parseArgs(['-h']).help, true)
}

// ── 2. схема слотов и портов ───────────────────────────────────────────────
check('порты: слот 1', mod.slotPorts(1), { frontendPort: 8300, apiPort: 8301, agentPort: 14101 })
check('порты: слот 70', mod.slotPorts(70), { frontendPort: 8990, apiPort: 8991, agentPort: 14170 })
{
  const free = async () => true
  const first = await mod.allocateSlot({ tasks: [] }, { isPortFree: free })
  check('слот: первый свободный', [first.slot, first.frontendPort, first.apiPort, first.agentPort], [1, 8300, 8301, 14101])
  const reused = await mod.allocateSlot({ tasks: [{ slot: 1, status: 'active' }] }, { isPortFree: free })
  check('слот: занятый слот пропускается', reused.slot, 2)
  const busy = await mod.allocateSlot({ tasks: [] }, { isPortFree: async (port) => port !== 8300 })
  check('слот: занятый порт пропускается', [busy.slot, busy.frontendPort], [2, 8310])
  const all = Array.from({ length: mod.SLOT_MAX }, (_, index) => ({ slot: index + 1, status: 'active' }))
  check('слот: диапазон исчерпан — null (код 6)', await mod.allocateSlot({ tasks: all }, { isPortFree: free }), null)
}

// ── 3. реестр и блокировка ─────────────────────────────────────────────────
{
  mod.writeRegistry(root, { tasks: [{ issue: 1, slot: 1 }], closed: [] })
  check('реестр: прочитан', mod.readRegistry(root).tasks[0].issue, 1)
  check('реестр: атомарная запись без .tmp', fs.readdirSync(mod.tasksDir(root)).filter((file) => file.includes('.tmp-')), [])

  const lock = await mod.acquireLock(root, { now: Date.now, log: () => {} })
  check('лок: взят', Boolean(lock), true)
  check('лок: второй не взят после ожидания', await mod.acquireLock(root, { now: Date.now, log: () => {}, waitMs: 0 }), null)
  lock.release()
  check('лок: снят', fs.existsSync(mod.lockFile(root)), false)

  // Параллельный старт двух задач: живой лок не отдаётся сразу, а ждёт
  // освобождения — иначе второй `up` падал бы с кодом 3 на ровном месте.
  fs.writeFileSync(mod.lockFile(root), 'held-by-another-task')
  let releasedByHolder = false
  const waitLogs = []
  const waitedLock = await mod.acquireLock(root, {
    now: Date.now,
    log: (line) => waitLogs.push(line),
    waitMs: 5000,
    retryMs: 1,
    sleep: async () => {
      if (releasedByHolder) return
      releasedByHolder = true
      fs.rmSync(mod.lockFile(root), { force: true })
    },
  })
  check('лок: дождался освобождения', Boolean(waitedLock), true)
  check('лок: ожидание записано в stdout', waitLogs.some((line) => line.includes('жду')), true)
  if (waitedLock) waitedLock.release()

  fs.writeFileSync(mod.lockFile(root), '1')
  const old = new Date(Date.now() - mod.LOCK_STALE_MS - 10000)
  fs.utimesSync(mod.lockFile(root), old, old)
  const logs = []
  const relock = await mod.acquireLock(root, { now: Date.now, log: (line) => logs.push(line) })
  check('лок: брошенный старше 120 с перехвачен', Boolean(relock), true)
  check('лок: перехват записан в stdout', logs.length > 0, true)
  relock.release()
}

// ── 4. worktree ────────────────────────────────────────────────────────────
{
  const porcelain = 'worktree C:/x\nHEAD abc\nbranch refs/heads/feature/42-foo\n\nworktree C:/y\nHEAD def\nbranch refs/heads/main\n\n'
  check('porcelain: находит ветку задачи', mod.findWorktreeInPorcelain(porcelain, 42).path, 'C:/x')
  check('porcelain: не путает 4 и 42', mod.findWorktreeInPorcelain('worktree C:/z\nbranch refs/heads/feature/4-x\n', 42), null)

  const local = scriptedRunner((cmd, args) => {
    const line = cmd + ' ' + args.join(' ')
    if (line.includes('worktree list')) return { status: 0, stdout: '', stderr: '' }
    if (line.includes('rev-parse') && line.includes('refs/heads/feature/7-task')) return { status: 0, stdout: 'h', stderr: '' }
    if (line.includes('rev-parse')) return { status: 1, stdout: '', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  })
  mod.resolveWorktree({ root, issue: 7, slug: 'task', base: 'main', registry: { tasks: [] }, runner: local })
  check('worktree: локальная ветка — add без -b', local.calls.some((call) => call.args.join(' ').includes('worktree add') && !call.args.includes('-b')), true)

  const fresh = scriptedRunner((cmd, args) => {
    const line = cmd + ' ' + args.join(' ')
    if (line.includes('worktree list')) return { status: 0, stdout: '', stderr: '' }
    if (line.includes('rev-parse')) return { status: 1, stdout: '', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  })
  mod.resolveWorktree({ root, issue: 8, slug: 'task', base: 'main', registry: { tasks: [] }, runner: fresh })
  check('worktree: ветки нет — -b от origin/main', fresh.calls.some((call) => call.args.includes('-b') && call.args.includes('origin/main')), true)

  // Ветка есть только в origin: worktree обязан встать на локальную ветку, а не
  // в detached HEAD (`worktree add <путь> origin/feature/...`), иначе коммиты
  // задачи и push идут мимо `feature/<N>-*`.
  const remoteOnly = scriptedRunner((cmd, args) => {
    const line = cmd + ' ' + args.join(' ')
    if (line.includes('worktree list')) return { status: 0, stdout: '', stderr: '' }
    if (line.includes('rev-parse') && line.includes('refs/remotes/origin/feature/14-task')) return { status: 0, stdout: 'h', stderr: '' }
    if (line.includes('rev-parse')) return { status: 1, stdout: '', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  })
  mod.resolveWorktree({ root, issue: 14, slug: 'task', base: 'main', registry: { tasks: [] }, runner: remoteOnly })
  const remoteAdd = remoteOnly.calls.find((call) => call.args.includes('worktree') && call.args.includes('add'))
  check('worktree: ветка только в origin — add без -b', Boolean(remoteAdd) && !remoteAdd.args.includes('-b'), true)
  check('worktree: ветка только в origin — локальное имя ветки', remoteAdd && remoteAdd.args[remoteAdd.args.length - 1], 'feature/14-task')
  check('worktree: ветка только в origin — не detached', remoteAdd && remoteAdd.args.includes('origin/feature/14-task'), false)

  const dirtyDir = path.join(sandbox, 'repo-tasks', 'issue-9')
  fs.mkdirSync(dirtyDir, { recursive: true })
  const dirtyRunner = scriptedRunner((cmd, args) => {
    if (args[0] === '-C' && args[1] === dirtyDir && args.includes('status')) return { status: 0, stdout: ' M file.txt\n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  })
  let dirtyError = null
  try {
    mod.resolveWorktree({ root, issue: 9, slug: 'task', base: 'main', registry: { tasks: [{ issue: 9, status: 'active', worktree: dirtyDir, branch: 'feature/9-task' }] }, runner: dirtyRunner })
  } catch (error) {
    dirtyError = error
  }
  check('worktree: грязный — код 4', dirtyError && dirtyError.exitCode, 4)
  checkText('worktree: грязный — текст отказа', dirtyError && dirtyError.message, 'worktree issue 9 занят незакоммиченной работой')

  // Рабочая копия на ветке задачи — не worktree задачи: иначе `.env` клона
  // затирается и поднимается чужой стенд.
  const clonePorcelain = 'worktree ' + root + '\nHEAD abc\nbranch refs/heads/feature/13-task\n\n'
  const cloneRunner = scriptedRunner((cmd, args) => {
    if (args.includes('worktree') && args.includes('list')) return { status: 0, stdout: clonePorcelain, stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  })
  let cloneError = null
  try {
    mod.resolveWorktree({ root, issue: 13, slug: 'task', base: 'main', registry: { tasks: [] }, runner: cloneRunner })
  } catch (error) {
    cloneError = error
  }
  check('worktree: ветка в рабочей копии — код 4', cloneError && cloneError.exitCode, 4)
  checkText('worktree: ветка в рабочей копии — текст отказа', cloneError && cloneError.message, 'выписана в рабочей копии')
}

// ── 5. .env стенда и agent.env ─────────────────────────────────────────────
{
  const out = mod.renderEnv(exampleText, { project: 'workflow-7', frontendPort: 8360, apiPort: 8361 })
  checkText('env: имя проекта', out, 'COMPOSE_PROJECT_NAME=workflow-7')
  checkText('env: frontend', out, 'FRONTEND_PORT=8360')
  checkText('env: api', out, 'API_PORT=8361')
  checkText('env: прочие ключи дословно', out, 'POSTGRES_USER=workflow')
  checkText('env: пример не изменён', fs.readFileSync(path.join(appDir, '.env.example'), 'utf8'), 'COMPOSE_PROJECT_NAME=workflow-agent')

  const carried = mod.renderEnv(exampleText, { project: 'workflow-8', frontendPort: 8370, apiPort: 8371 }, 'EXTRA_KEY=secret\nCOMPOSE_PROJECT_NAME=ignored\n')
  checkText('env: ключ из рабочей копии перенесён', carried, 'EXTRA_KEY=secret')
  checkText('env: чужое имя проекта не перетёрло', carried, 'COMPOSE_PROJECT_NAME=workflow-8')
  check('env: ключ из рабочей копии не задублирован', carried.split('\n').filter((line) => line.startsWith('EXTRA_KEY=')).length, 1)

  // REGISTRY_TOKEN объявлен в примере заглушкой: реальное значение из рабочей
  // копии должно перекрыть заглушку, иначе /api/registry отвечает 401.
  const withToken = mod.renderEnv(exampleText, { project: 'workflow-9', frontendPort: 8380, apiPort: 8381 }, 'REGISTRY_TOKEN=real-token-12345\n')
  checkText('env: REGISTRY_TOKEN из рабочей копии перекрывает заглушку', withToken, 'REGISTRY_TOKEN=real-token-12345')
  check('env: REGISTRY_TOKEN не задублирован', withToken.split('\n').filter((line) => line.startsWith('REGISTRY_TOKEN=')).length, 1)

  const agentEnv = mod.renderAgentEnv({ worktree: 'C:/wt', stateDir: 'C:/st', agentPort: 14101, agentImage: 'img:1', apiPort: 8301, frontendPort: 8300 })
  check('agent.env: ровно шесть ключей', agentEnv.trim().split('\n').length, 6)
  checkText('agent.env: API_URL на host.docker.internal', agentEnv, 'API_URL=http://host.docker.internal:8301')
  checkText('agent.env: FRONTEND_URL на host.docker.internal', agentEnv, 'FRONTEND_URL=http://host.docker.internal:8300')
}

// ── 6. down: неизвестная задача ────────────────────────────────────────────
fs.rmSync(mod.registryFile(root), { force: true })
fs.rmSync(mod.lockFile(root), { force: true })
{
  const exec = makeExec()
  const code = await mod.main(['down', '--issue', '999999'], { root, exec, now: Date.now, ...quiet })
  check('down: неизвестная задача — код 2', code, 2)
  check('down: неизвестная задача не зовёт docker', exec.calls.some((call) => call.cmd === 'docker'), false)
}

// ── 7. down и повторный down ───────────────────────────────────────────────
{
  const missing = path.join(sandbox, 'missing-5')
  mod.writeRegistry(root, {
    tasks: [{ issue: 5, slot: 5, status: 'active', worktree: missing, branch: 'feature/5-task', frontendPort: 8340, apiPort: 8341, agentPort: 14105, composeProject: 'workflow-5', agentProject: 'workflow-agent-5' }],
    closed: [],
  })
  const exec = makeExec((cmd, args) => {
    const line = args.join(' ')
    if (line.includes('ps -a') && line.includes('workflow-5')) return { status: 0, stdout: 'cid-5\n', stderr: '' }
    if (line.includes('volume ls') && line.includes('workflow-5')) return { status: 0, stdout: 'vol-5\n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  })
  const first = await mod.main(['down', '--issue', '5'], { root, exec, now: Date.now, ...quiet })
  check('down: активная задача снята', first, 0)
  check('down: контейнер снят по метке', exec.calls.some((call) => call.args.includes('rm') && call.args.includes('cid-5')), true)
  check('down: том снят по метке', exec.calls.some((call) => call.args.includes('volume') && call.args.includes('vol-5')), true)
  const registry = mod.readRegistry(root)
  check('down: запись закрыта', registry.closed.some((task) => task.issue === 5), true)
  check('down: активных не осталось', registry.tasks.some((task) => task.issue === 5), false)
  const second = await mod.main(['down', '--issue', '5'], { root, exec, now: Date.now, ...quiet })
  check('down: повторный не падает', second, 0)
}

// ── 8. gc ──────────────────────────────────────────────────────────────────
{
  const liveDir = path.join(sandbox, 'repo-tasks', 'issue-11')
  fs.mkdirSync(liveDir, { recursive: true })
  mod.writeRegistry(root, {
    tasks: [
      { issue: 11, slot: 11, status: 'active', worktree: liveDir, branch: 'feature/11-task' },
      { issue: 12, slot: 12, status: 'active', worktree: path.join(sandbox, 'missing-12'), branch: 'feature/12-task' },
    ],
    closed: [],
  })
  const exec = makeExec((cmd, args) => {
    const line = args.join(' ')
    if (line.includes('ps -a') && line.includes('workflow-12')) return { status: 0, stdout: 'cid-12\n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  })
  const code = await mod.main(['gc'], { root, exec, now: Date.now, ...quiet })
  check('gc: код 0', code, 0)
  check('gc: живой worktree не тронут', exec.calls.some((call) => call.args.join(' ').includes('workflow-11')), false)
  check('gc: пропавшую задачу снял', exec.calls.some((call) => call.args.includes('rm') && call.args.includes('cid-12')), true)
  const registry = mod.readRegistry(root)
  check('gc: пропавшая запись закрыта', registry.closed.some((task) => task.issue === 12), true)
  check('gc: живая осталась', registry.tasks.some((task) => task.issue === 11), true)
}

// ── 9. up: dry-run ─────────────────────────────────────────────────────────
{
  fs.rmSync(mod.registryFile(root), { force: true })
  fs.rmSync(mod.lockFile(root), { force: true })
  const lines = []
  const exec = makeExec(() => { throw new Error('dry-run не должен запускать внешние команды') })
  const code = await mod.main(['up', '--issue', '1', '--dry-run'], { root, exec, isPortFree: async () => true, now: Date.now, log: (line) => lines.push(String(line)), err: (line) => lines.push('ERR ' + line) })
  const text = lines.join('\n')
  check('dry-run: код 0', code, 0)
  checkText('dry-run: git worktree add', text, 'worktree')
  check('dry-run: строка git worktree add', /git .*worktree add/.test(text), true)
  check('dry-run: запись .env', /write .*\.env/.test(text), true)
  checkText('dry-run: стенд', text, 'docker compose -p workflow-1')
  checkText('dry-run: агент', text, 'docker compose -p workflow-agent-1')
  check('dry-run: внешние команды не запускались', exec.calls.length, 0)
  check('dry-run: реестр не записан', fs.existsSync(mod.registryFile(root)), false)
}

// ── 10. up: живой прогон на поддельном docker ─────────────────────────────
{
  const target = path.join(sandbox, 'repo-tasks', 'issue-1')
  fs.rmSync(target, { recursive: true, force: true })
  fs.rmSync(path.join(mod.tasksDir(root), 'agent.secrets.env'), { force: true })
  const logs = []
  const exec = makeExec()
  const code = await mod.main(['up', '--issue', '1'], { root, exec, isPortFree: async () => true, now: Date.now, log: (line) => logs.push(String(line)), err: (line) => logs.push('ERR ' + line) })
  check('up: код 0', code, 0)
  check('up: .env записан', fs.existsSync(path.join(target, 'app', '.env')), true)
  checkText('up: .env имя проекта', fs.readFileSync(path.join(target, 'app', '.env'), 'utf8'), 'COMPOSE_PROJECT_NAME=workflow-1')
  const agentEnvFile = path.join(mod.tasksDir(root), '1', 'agent.env')
  check('up: agent.env записан', fs.existsSync(agentEnvFile), true)
  const agentText = fs.readFileSync(agentEnvFile, 'utf8')
  check('up: agent.env шесть ключей', agentText.trim().split('\n').length, 6)
  checkText('up: agent.env API_URL', agentText, 'API_URL=http://host.docker.internal:8301')
  check('up: стенд поднят', exec.calls.some((call) => call.cmd === 'docker' && call.args.includes('workflow-1') && call.args.includes('up')), true)
  check('up: агент пропущен без секретов', exec.calls.some((call) => call.args.includes('workflow-agent-1')), false)
  check('up: предупреждение про секреты', logs.some((line) => line.includes('agent.secrets.env')), true)
  check('up: запись в реестре', mod.readRegistry(root).tasks.some((task) => task.issue === 1 && task.slot === 1), true)
}

// ── 11. up: секреты есть, повтор идемпотентен, --recreate ──────────────────
{
  fs.mkdirSync(mod.tasksDir(root), { recursive: true })
  fs.writeFileSync(path.join(mod.tasksDir(root), 'agent.secrets.env'), 'GITHUB_TOKEN=x\n')
  const exec = makeExec()
  const code = await mod.main(['up', '--issue', '1', '--recreate'], { root, exec, isPortFree: async () => true, now: Date.now, ...quiet })
  check('up: повторный код 0', code, 0)
  check('up: агент поднят при секретах', exec.calls.some((call) => call.args.includes('workflow-agent-1') && call.args.includes('up')), true)
  check('up: --recreate добавляет --force-recreate', exec.calls.some((call) => call.args.includes('--force-recreate')), true)
  const registry = mod.readRegistry(root)
  check('up: слот не выделен заново', registry.tasks.find((task) => task.issue === 1).slot, 1)
}

// ── 12. list --json ────────────────────────────────────────────────────────
{
  const lines = []
  const code = await mod.main(['list', '--json'], { root, exec: makeExec(), now: Date.now, log: (line) => lines.push(String(line)), err: () => {} })
  check('list: код 0', code, 0)
  let parsedOk = false
  let doc = null
  try {
    doc = JSON.parse(lines.join('\n'))
    parsedOk = true
  } catch {
    parsedOk = false
  }
  check('list --json: парсится как JSON', parsedOk, true)
  check('list --json: версия реестра', doc && doc.version, 1)
}

// ── 14. down --purge-worktree: снимает worktree и каталог задачи ────────────
{
  const wtDir = path.join(sandbox, 'repo-tasks', 'issue-21')
  const taskDir = path.join(mod.tasksDir(root), '21')
  fs.mkdirSync(path.join(wtDir, 'app'), { recursive: true })
  fs.mkdirSync(taskDir, { recursive: true })
  mod.writeRegistry(root, {
    tasks: [{ issue: 21, slot: 21, status: 'active', worktree: wtDir, branch: 'feature/21-task', frontendPort: 8500, apiPort: 8501, agentPort: 14121, composeProject: 'workflow-21', agentProject: 'workflow-agent-21' }],
    closed: [],
  })
  const exec = makeExec()
  const code = await mod.main(['down', '--issue', '21', '--purge-worktree'], { root, exec, now: Date.now, ...quiet })
  check('purge: код 0', code, 0)
  check('purge: worktree снят через git worktree remove', exec.calls.some((call) => call.cmd === 'git' && call.args.includes('remove')), true)
  check('purge: каталог .tasks/21 удалён', fs.existsSync(taskDir), false)
  const registry = mod.readRegistry(root)
  check('purge: записи нет ни в tasks, ни в closed', registry.tasks.some((task) => task.issue === 21) || registry.closed.some((task) => task.issue === 21), false)
}

// ── 15. up --stand-only: контейнер агента не поднимается ────────────────────
{
  fs.rmSync(mod.registryFile(root), { force: true })
  fs.rmSync(mod.lockFile(root), { force: true })
  fs.rmSync(path.join(sandbox, 'repo-tasks', 'issue-31'), { recursive: true, force: true })
  const exec = makeExec()
  const code = await mod.main(['up', '--issue', '31', '--stand-only'], { root, exec, isPortFree: async () => true, now: Date.now, ...quiet })
  check('stand-only: код 0', code, 0)
  check('stand-only: агент не запускался', exec.calls.some((call) => call.args.includes('workflow-agent-31')), false)
  check('stand-only: agent.env не написан', fs.existsSync(path.join(mod.tasksDir(root), '31', 'agent.env')), false)
  check('stand-only: стенд поднят', exec.calls.some((call) => call.args.includes('workflow-31') && call.args.includes('up')), true)
}

// ── 16. up при живом локе: код 3, docker не зван ────────────────────────────
{
  fs.rmSync(mod.registryFile(root), { force: true })
  fs.mkdirSync(mod.tasksDir(root), { recursive: true })
  fs.writeFileSync(mod.lockFile(root), 'held-by-another-task')
  const exec = makeExec()
  const code = await mod.main(['up', '--issue', '32'], { root, exec, isPortFree: async () => true, now: Date.now, lockWaitMs: 0, ...quiet })
  check('лок: занят — код 3', code, 3)
  check('лок: занят — docker не зван', exec.calls.some((call) => call.cmd === 'docker'), false)
  fs.rmSync(mod.lockFile(root), { force: true })
}

// ── 17. down --purge-worktree по уже закрытой записи ────────────────────────
{
  const wtDir = path.join(sandbox, 'repo-tasks', 'issue-41')
  const taskDir = path.join(mod.tasksDir(root), '41')
  fs.mkdirSync(path.join(wtDir, 'app'), { recursive: true })
  fs.mkdirSync(taskDir, { recursive: true })
  mod.writeRegistry(root, {
    tasks: [],
    closed: [{ issue: 41, slot: 41, status: 'closed', worktree: wtDir, branch: 'feature/41-task' }],
  })
  const exec = makeExec()
  const code = await mod.main(['down', '--issue', '41', '--purge-worktree'], { root, exec, now: Date.now, ...quiet })
  check('purge closed: код 0', code, 0)
  check('purge closed: worktree снят через git', exec.calls.some((call) => call.cmd === 'git' && call.args.includes('remove')), true)
  check('purge closed: каталог .tasks/41 удалён', fs.existsSync(taskDir), false)
  check('purge closed: запись убрана из closed', mod.readRegistry(root).closed.some((task) => task.issue === 41), false)
}

// ── 13. документация и .gitignore ──────────────────────────────────────────
{
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  checkText('gitignore: .tasks/ игнорируется', fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8'), '.tasks/')
  check('документация TASK-STANDS.md существует', fs.existsSync(path.join(repoRoot, 'plugins', 'docs', 'TASK-STANDS.md')), true)
  check('шаблон agent.compose.yml существует', fs.existsSync(path.join(repoRoot, 'plugins', 'tools', 'task-stand', 'agent.compose.yml')), true)
}

console.log('')
console.log(failures === 0 ? 'ВСЕ ПРОВЕРКИ ПРОШЛИ' : 'ПРОВАЛОВ: ' + failures)
fs.rmSync(sandbox, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
