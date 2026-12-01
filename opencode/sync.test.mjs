// Синхронизация реестра проектов в OpenCode: настоящий инструмент, настоящий HTTP —
// только сервер поддельный и на loopback.
//
// Проверяется тот же контракт, что у диспетчера DSH: источник правды — база веба,
// `projects.json` — её кеш; ошибка забирания (401, битый ответ, чужой формат) не
// должна оставлять OpenCode без проектов; локальные ключи не имеют права пропасть;
// исчезнувший из веба проект по умолчанию блокирует запись, а `--prune` разрешает
// её осознанно.
//
// Запуск: node opencode/sync.test.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const tool = fileURLToPath(new URL('./sync.mjs', import.meta.url))
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-sync-test-'))
const configDir = path.join(sandbox, 'opencode')
fs.mkdirSync(configDir, { recursive: true })
const projectsFile = path.join(configDir, 'projects.json')
const WORKSPACE = path.join(sandbox, 'workspace')
const BRAIN = path.join(sandbox, 'brain')
const TOKEN = 'secret-registry-token'

const webDocument = () => ({
  version: 2,
  agents: [
    {
      code: 'dsh',
      title: 'Диспетчер',
      runtime: 'dsh',
      enabled: true,
      status: { state: 'busy', issue_number: 91, seen_at: '2026-11-30T13:00:00+00:00' },
    },
  ],
  projects: [
    {
      id: 'vahta',
      title: 'Вахта из веба',
      departments: [
        {
          kind: 'development',
          repo: 'gidvantus/vahta',
          base: 'main',
          workspace: WORKSPACE,
          windows: [{ start: '13:00', stop: '04:00' }],
          maxRework: 2,
        },
      ],
    },
    {
      id: 'brain',
      title: 'Brain',
      departments: [
        { kind: 'development', repo: 'gidvantus/mybrain', base: 'main', workspace: BRAIN },
      ],
    },
  ],
})

const localDocument = () => ({
  version: 2,
  default: 'vahta',
  projects: [
    {
      id: 'vahta',
      title: 'Вахта из файла',
      departments: [
        {
          kind: 'development',
          repo: 'gidvantus/old',
          base: 'develop-m',
          workspace: WORKSPACE,
          frontendPort: 8095,
          apiPort: 8096,
          areas: { backend: ['backend/'], frontend: ['frontend/'] },
          telegram: { token: 'bot-token', chatId: 1, projects: ['vahta'] },
        },
      ],
    },
  ],
})

// Ответ сервера меняется между проверками: `mode` — единственный переключатель.
let mode = { kind: 'ok', body: webDocument(), status: 200 }
let requests = 0
const server = http.createServer((request, response) => {
  requests += 1
  if (mode.kind === 'ok') {
    response.writeHead(mode.status, { 'Content-Type': 'application/json' })
    response.end(typeof mode.body === 'string' ? mode.body : JSON.stringify(mode.body))
    return
  }
  if (mode.kind === 'status') {
    response.writeHead(mode.status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ detail: 'нет' }))
    return
  }
  if (mode.kind === 'broken') {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end('{ это не json')
    return
  }
  response.writeHead(500)
  response.end('')
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const apiUrl = 'http://127.0.0.1:' + server.address().port + '/api/registry'

// Запуск асинхронный: сервер живёт в этом же процессе, а `spawnSync` заблокировал
// бы event loop и не дал бы ему ответить — инструмент получал бы таймаут.
function runRaw(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tool, ...args], {
      env: {
        ...process.env,
        DSH_HOME: path.join(sandbox, 'no-dsh'),
        ...(env || {}),
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => {
      let json = null
      try {
        json = JSON.parse(stdout.trim())
      } catch {
        json = null
      }
      resolve({ status, stdout, stderr, json })
    })
    child.on('error', (error) => {
      resolve({ status: -1, stdout, stderr: stderr + String(error), json: null })
    })
  })
}

function run(args = [], env = {}) {
  return runRaw(['--json', ...args], {
    OPENCODE_CONFIG_DIR: configDir,
    WORKFLOW_API_URL: apiUrl,
    WORKFLOW_REGISTRY_TOKEN: TOKEN,
    ...env,
  })
}

const readCache = () => JSON.parse(fs.readFileSync(projectsFile, 'utf8'))
const department = () => readCache().projects[0].departments[0]

let failures = 0
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log((ok ? 'ok    ' : 'ФЕЙЛ  ') + name + ' → ' + JSON.stringify(actual) + (ok ? '' : ' (ожидалось ' + JSON.stringify(expected) + ')'))
}
function includes(name, actual, needle) {
  const ok = String(actual || '').includes(needle)
  if (!ok) failures += 1
  console.log((ok ? 'ok    ' : 'ФЕЙЛ  ') + name + ' → ' + JSON.stringify(actual) + (ok ? '' : ' (ожидалось «' + needle + '»)'))
}

console.log('=== удачный ответ: кеш записан, локальные ключи целы ===')
fs.writeFileSync(projectsFile, JSON.stringify(localDocument(), null, 2))
let result = await run()
check('код возврата 0', result.status, 0)
check('синхронизация удачна', result.json.ok, true)
check('файл переписан', result.json.changed, true)
check('запрос к вебу был', requests > 0, true)
check('проекты из веба', readCache().projects.map((project) => project.id), ['vahta', 'brain'])
check('название из веба', readCache().projects[0].title, 'Вахта из веба')
check('repo из веба', department().repo, 'gidvantus/vahta')
check('расписание из веба', department().windows, [{ start: '13:00', stop: '04:00' }])
check('порт остался локальным', [department().frontendPort, department().apiPort], [8095, 8096])
check('areas остались локальными', department().areas, { backend: ['backend/'], frontend: ['frontend/'] })
check('бот остался локальным', department().telegram, { token: 'bot-token', chatId: 1, projects: ['vahta'] })
check('default остался локальным', readCache().default, 'vahta')
check('agents в кеше: настройки есть, heartbeat нет', readCache().agents, [
  { code: 'dsh', title: 'Диспетчер', runtime: 'dsh', enabled: true },
])
check('ревизия — короткий отпечаток', /^[0-9a-f]{12}$/.test(result.json.revision), true)
check('локальные ключи названы', result.json.localKeys.includes('vahta.departments[development].telegram'), true)
check('токен в вывод не попал', result.stdout.includes(TOKEN), false)
check('предыдущая версия осталась в .bak', fs.existsSync(projectsFile + '.bak'), true)

console.log('\n=== тот же документ второй раз: файл не переписывается ===')
// Heartbeat агента меняется на каждом тике — на содержимое кеша это влиять не
// должно: иначе файл переписывался бы каждые несколько минут впустую.
mode.body.agents[0].status.seen_at = '2026-11-30T13:30:00+00:00'
const beforeSecond = fs.readFileSync(projectsFile, 'utf8')
result = await run()
check('код возврата 0', result.status, 0)
check('файл не изменён', result.json.changed, false)
check('файл байт в байт прежний', fs.readFileSync(projectsFile, 'utf8'), beforeSecond)

console.log('\n=== 401: кеш не тронут ===')
mode = { kind: 'status', status: 401 }
result = await run()
check('код возврата 1', result.status, 1)
check('успех снят', result.json.ok, false)
includes('401 назван словами', result.json.error, 'токен реестра не принят')
check('файл байт в байт прежний', fs.readFileSync(projectsFile, 'utf8'), beforeSecond)

console.log('\n=== 404: реестр ещё не собран ===')
mode = { kind: 'status', status: 404 }
result = await run()
includes('404 назван словами', result.json.error, 'реестр ещё не собран')
check('файл прежний', fs.readFileSync(projectsFile, 'utf8'), beforeSecond)

console.log('\n=== битый JSON: кеш не тронут ===')
mode = { kind: 'broken' }
result = await run()
includes('битый ответ назван', result.json.error, 'ответ не JSON')
check('файл прежний', fs.readFileSync(projectsFile, 'utf8'), beforeSecond)

console.log('\n=== чужой формат: документ веба не v2 ===')
mode = { kind: 'ok', body: { version: 1, projects: { vahta: {} } }, status: 200 }
result = await run()
includes('версия названа и указан конвертер', result.json.error, 'registry-v1-to-v2.mjs')
check('файл прежний', fs.readFileSync(projectsFile, 'utf8'), beforeSecond)

console.log('\n=== проект исчез из веба: по умолчанию отказ, --prune выбрасывает ===')
mode = { kind: 'ok', body: webDocument(), status: 200 }
const withStale = localDocument()
withStale.projects.push({
  id: 'stale',
  title: 'Старый',
  departments: [
    { kind: 'development', repo: 'gidvantus/stale', workspace: path.join(sandbox, 'stale') },
  ],
})
fs.writeFileSync(projectsFile, JSON.stringify(withStale, null, 2))
const beforeStale = fs.readFileSync(projectsFile, 'utf8')
result = await run()
check('код возврата 1', result.status, 1)
includes('причина названа', result.json.error, 'не совпали проекты')
includes('проект назван', result.json.error, 'stale')
check('файл не переписан', fs.readFileSync(projectsFile, 'utf8'), beforeStale)
check('lost называет проект', result.json.lost.map((item) => item.id), ['stale'])

result = await run(['--prune'])
check('--prune: код возврата 0', result.status, 0)
check('--prune: файл переписан', result.json.changed, true)
check('--prune: проект выброшен', readCache().projects.map((project) => project.id), ['vahta', 'brain'])
check('--prune: выброшенный назван', result.json.droppedProjects, ['stale'])

console.log('\n=== --dry-run: показывает, но не пишет ===')
const dryDocument = webDocument()
dryDocument.projects[0].title = 'Вахта после правки'
mode = { kind: 'ok', body: dryDocument, status: 200 }
const beforeDry = fs.readFileSync(projectsFile, 'utf8')
result = await run(['--dry-run'])
check('код возврата 0', result.status, 0)
check('режим предпросмотра', result.json.dryRun, true)
check('изменение было бы', result.json.changed, true)
check('файл не изменён', fs.readFileSync(projectsFile, 'utf8'), beforeDry)

console.log('\n=== источник по умолчанию — настройки DSH ===')
const dshHome = path.join(sandbox, 'dsh')
const dshFile = path.join(dshHome, 'profiles', 'desktop', 'dsh-dev-department', 'dev-department.json')
fs.mkdirSync(path.dirname(dshFile), { recursive: true })
fs.writeFileSync(dshFile, JSON.stringify({ registry: { apiUrl, token: TOKEN } }, null, 2))
const dshConfigDir = path.join(sandbox, 'opencode-dsh')
mode = { kind: 'ok', body: webDocument(), status: 200 }
const bareEnv = { ...process.env }
delete bareEnv.WORKFLOW_API_URL
delete bareEnv.WORKFLOW_REGISTRY_TOKEN
delete bareEnv.OPENCODE_CONFIG_DIR
result = await runRaw(['--json', '--config-dir', dshConfigDir, '--dsh-home', dshHome], bareEnv)
check('код возврата 0', result.status, 0)
check('синхронизация удачна', result.json.ok, true)
includes('источник назван', result.json.apiSource, 'настройки DSH')
check('файл в отдельном каталоге', result.json.file, path.join(dshConfigDir, 'projects.json'))
check('файл создан', fs.existsSync(path.join(dshConfigDir, 'projects.json')), true)
check('токен в вывод не попал', result.stdout.includes(TOKEN), false)

console.log('\n=== плохой --interval: ошибка запуска, код 2 ===')
result = await run(['--interval', '0'])
check('код возврата 2', result.status, 2)
includes('причина названа', result.stderr, '--interval')

await new Promise((resolve) => server.close(resolve))
fs.rmSync(sandbox, { recursive: true, force: true })
console.log('')
console.log(failures === 0 ? 'ВСЕ ПРОВЕРКИ ПРОШЛИ' : 'ПРОВАЛЕНО ПРОВЕРОК: ' + failures)
process.exit(failures === 0 ? 0 : 1)
