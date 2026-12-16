// Синхронизация справочника моделей из локального OpenCode в веб: настоящий
// инструмент и настоящий HTTP — серверы поддельные на loopback.
//
// Проверяется контракт #139: отбор `enabled !== false` и `type === 'chat'`, имя
// `providerID/modelID`, подпись из названия модели, вариант `null`, отправка
// `PUT <origin>/api/models/sync` с `X-Registry-Token`, идемпотентность повторного
// запуска, `--dry-run` без записи и коды возврата 0/1/2.
//
// Запуск: node opencode/models.test.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const tool = fileURLToPath(new URL('./models.mjs', import.meta.url))
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-models-test-'))
const serviceFile = path.join(sandbox, 'service.json')
const PASSWORD = 'service-secret'
const TOKEN = 'registry-secret'

// Что отдаёт локальный сервер OpenCode на `GET /api/model`.
const OPENCODE_MODELS = [
  {
    providerID: 'anthropic',
    modelID: 'claude-opus-4-1',
    id: 'claude-opus-4-1',
    name: 'Claude Opus 4.1',
    type: 'chat',
    enabled: true,
    variants: [{ id: 'fast' }, { id: 'high' }],
  },
  { providerID: 'opencode', id: 'glm-4.6', name: 'GLM-4.6', type: 'chat' },
  { providerID: 'opencode', id: 'off-model', name: 'Off', type: 'chat', enabled: false },
  { providerID: 'openai', id: 'text-embedding', name: 'Embedding', type: 'embedding' },
  // Дубль того же имени не должен превращаться в 422 синка.
  { providerID: 'opencode', id: 'glm-4.6', name: 'GLM-4.6 duplicate', type: 'chat' },
]

let serviceRequests = 0
let serviceMode = 'ok'
const serviceServer = http.createServer((request, response) => {
  serviceRequests += 1
  const expectedAuth = 'Basic ' + Buffer.from('opencode:' + PASSWORD).toString('base64')
  if (request.headers.authorization !== expectedAuth) {
    response.writeHead(401, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ error: 'unauthorized' }))
    return
  }
  if (request.method === 'GET' && request.url === '/api/model') {
    if (serviceMode === 'broken') {
      response.writeHead(500, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: 'boom' }))
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(serviceMode === 'wrapped' ? { data: OPENCODE_MODELS } : OPENCODE_MODELS))
    return
  }
  response.writeHead(404, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify({ error: 'not found' }))
})

const webRequests = []
let webMode = { status: 200, body: { synced: 2, skipped: [] } }
const webServer = http.createServer((request, response) => {
  let raw = ''
  request.on('data', (chunk) => { raw += chunk })
  request.on('end', () => {
    let body = null
    try { body = raw ? JSON.parse(raw) : null } catch { body = null }
    webRequests.push({ method: request.method, url: request.url, headers: request.headers, body })
    response.writeHead(webMode.status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(webMode.body))
  })
})

await new Promise((resolve) => serviceServer.listen(0, '127.0.0.1', resolve))
await new Promise((resolve) => webServer.listen(0, '127.0.0.1', resolve))
const serviceUrl = 'http://127.0.0.1:' + serviceServer.address().port
const webUrl = 'http://127.0.0.1:' + webServer.address().port + '/api/registry'
fs.writeFileSync(serviceFile, JSON.stringify({ url: serviceUrl, password: PASSWORD }))

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tool, ...args], {
      env: {
        ...process.env,
        DSH_HOME: path.join(sandbox, 'no-dsh'),
        ...env,
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => {
      let json = null
      try { json = JSON.parse(stdout.trim()) } catch { json = null }
      resolve({ status, stdout, stderr, json })
    })
    child.on('error', (error) => resolve({ status: -1, stdout, stderr: String(error), json: null }))
  })
}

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

const baseArgs = ['--json', '--service', serviceFile, '--api-url', webUrl, '--token', TOKEN]

console.log('=== удачный синк: фильтр чатов, имя providerID/modelID, вариант null ===')
let result = await run(baseArgs)
check('код возврата 0', result.status, 0)
check('успех', result.json.ok, true)
check('получено моделей после фильтра и дедупликации', result.json.fetched, 2)
check('запрос к сервису был', serviceRequests > 0, true)
check('запрос к вебу один', webRequests.length, 1)
check('среда синка в теле', webRequests[0].body.runtime, 'opencode')
check('путь веба и метод', [webRequests[0].method, webRequests[0].url], ['PUT', '/api/models/sync'])
check('токен реестра передан', webRequests[0].headers['x-registry-token'], TOKEN)
check('тело синка', webRequests[0].body, {
  runtime: 'opencode',
  models: [
    {
      name: 'opencode/anthropic/claude-opus-4-1',
      runtime: 'opencode',
      provider: 'anthropic',
      model: 'claude-opus-4-1',
      variant: null,
      title: 'Claude Opus 4.1',
    },
    {
      name: 'opencode/opencode/glm-4.6',
      runtime: 'opencode',
      provider: 'opencode',
      model: 'glm-4.6',
      variant: null,
      title: 'GLM-4.6',
    },
  ],
})
check('synced из ответа веба', result.json.synced, 2)
check('токен в вывод не попал', result.stdout.includes(TOKEN), false)
check('пароль сервиса в вывод не попал', result.stdout.includes(PASSWORD), false)

console.log('\n=== повторный запуск идемпотентен: то же тело синка ===')
result = await run(baseArgs)
check('код возврата 0', result.status, 0)
check('тело второго запроса совпадает с первым', webRequests[1].body, webRequests[0].body)
check('запросов к вебу два', webRequests.length, 2)

console.log('\n=== ответ сервиса в обёртке data ===')
serviceMode = 'wrapped'
result = await run(baseArgs)
check('код возврата 0', result.status, 0)
check('модели те же', result.json.fetched, 2)
serviceMode = 'ok'

console.log('\n=== --dry-run: справочник собран, запрос в веб не ушёл ===')
const beforeDry = webRequests.length
result = await run([...baseArgs, '--dry-run'])
check('код возврата 0', result.status, 0)
check('предпросмотр', result.json.dryRun, true)
check('модели названы', result.json.models.map((model) => model.name), [
  'opencode/anthropic/claude-opus-4-1',
  'opencode/opencode/glm-4.6',
])
check('в веб ничего не отправлено', webRequests.length, beforeDry)

console.log('\n=== без токена: 401 веба, код 1, текст detail ===')
webMode = { status: 401, body: { detail: 'Токен реестра не принят' } }
result = await run(['--json', '--service', serviceFile, '--api-url', webUrl])
check('код возврата 1', result.status, 1)
includes('причина названа словом detail', result.stdout, 'Токен реестра не принят')
check('успех снят', result.json.ok, false)

console.log('\n=== сервис OpenCode недоступен: код 1 ===')
webMode = { status: 200, body: { synced: 2, skipped: [] } }
serviceMode = 'broken'
result = await run(baseArgs)
check('код возврата 1', result.status, 1)
includes('ошибка сервиса названа', result.stdout, 'HTTP 500')
serviceMode = 'ok'

console.log('\n=== плохой ключ и справка ===')
result = await run(['--nope'])
check('код возврата 2', result.status, 2)
includes('ключ назван', result.stderr, '--nope')
result = await run(['--help'])
check('справка: код возврата 0', result.status, 0)
includes('справка называет ключ', result.stdout, '--dry-run')

await new Promise((resolve) => serviceServer.close(resolve))
await new Promise((resolve) => webServer.close(resolve))
fs.rmSync(sandbox, { recursive: true, force: true })
console.log('')
console.log(failures === 0 ? 'ВСЕ ПРОВЕРКИ ПРОШЛИ' : 'ПРОВАЛЕНО ПРОВЕРОК: ' + failures)
process.exit(failures === 0 ? 0 : 1)
