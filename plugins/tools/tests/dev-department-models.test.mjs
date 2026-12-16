// DSH-диспетчер и справочник моделей: синк каталога `ctx.llm` в веб и выбор
// модели ступени для новой сессии (`agentOptions`) и переиспользуемого диалога
// (`sessionController.selectModel`). Настоящий плагин, поддельные сервисы и сеть.
//
// Запуск: node plugins/tools/tests/dev-department-models.test.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import * as pluginPaths from '../plugin-paths.mjs'

const pluginFile = pluginPaths.pluginFile('dev-department')
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-department-models-test-'))
const home = path.join(sandbox, 'home')
const stateDir = path.join(home, 'profiles', 'desktop', 'dsh-dev-department')
fs.mkdirSync(stateDir, { recursive: true })
const WORKSPACE = path.join(sandbox, 'workspace')
fs.mkdirSync(path.join(WORKSPACE, '.git'), { recursive: true })
fs.mkdirSync(path.join(home, 'mcp', 'github-mcp-server'), { recursive: true })
fs.writeFileSync(path.join(home, 'mcp', 'github-mcp-server', 'token'), 'test-token\n')
process.env.DSH_HOME = home

// ── поддельные часы ─────────────────────────────────────────────────────────
const RealDate = Date
let clock = new RealDate('2026-12-16T13:05:00+03:00').getTime()
class FakeDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(clock); else super(...args) }
  static now() { return clock }
}
globalThis.Date = FakeDate
const advance = (ms) => { clock += ms }

// ── поддельный веб: синк моделей, heartbeat, реестр ─────────────────────────
const TOKEN = 'secret-registry-token'
const modelSyncs = []
const webServer = http.createServer((request, response) => {
  let raw = ''
  request.on('data', (chunk) => { raw += chunk })
  request.on('end', () => {
    const send = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify(body))
    }
    if (request.method === 'PUT' && request.url === '/api/models/sync') {
      let body = null
      try { body = raw ? JSON.parse(raw) : null } catch { body = null }
      modelSyncs.push({ headers: request.headers, body })
      if (request.headers['x-registry-token'] !== TOKEN) {
        send(401, { detail: 'Токен реестра не принят' })
        return
      }
      send(200, { runtime: body && body.runtime, synced: body && body.models.length, skipped: [] })
      return
    }
    if (request.method === 'PUT' && request.url === '/api/agents/dsh/status') {
      send(200, { code: 'dsh', state: 'idle', issue_number: null, seen_at: new Date().toISOString() })
      return
    }
    if (request.method === 'GET' && request.url === '/api/registry') {
      send(404, { detail: 'Реестр ещё не собран' })
      return
    }
    if (request.method === 'GET' && request.url === '/api/presets') {
      send(200, { revision: 'rev-test', roles: [] })
      return
    }
    send(404, { detail: 'нет' })
  })
})
await new Promise((resolve) => webServer.listen(0, '127.0.0.1', resolve))
const apiUrl = 'http://127.0.0.1:' + webServer.address().port + '/api/registry'
fs.writeFileSync(path.join(stateDir, 'dev-department.json'), JSON.stringify({
  windows: [{ start: '00:00', stop: '23:59' }],
  maxRework: 3,
  maxAttempts: 4,
  stuckAfterMinutes: 30,
  registry: { apiUrl, token: TOKEN },
}, null, 2))

// ── поддельный GitHub MCP ───────────────────────────────────────────────────
const issues = new Map()
const comments = []
const mcpTool = (name, args) => {
  const reply = (payload) => ({ content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false })
  const fail = (message) => ({ content: [{ type: 'text', text: message }], isError: true })
  if (name === 'list_issues') {
    const open = [...issues.values()].filter((issue) => issue.state === 'open').sort((a, b) => a.number - b.number)
    return reply({
      issues: open.map((issue) => ({
        number: issue.number,
        title: issue.title,
        body: issue.body || '',
        state: 'OPEN',
        labels: issue.labels.map((label) => ({ name: label })),
        updated_at: issue.updated_at || new Date().toISOString(),
        created_at: issue.created_at || new Date().toISOString(),
        user: { login: 'gidvantus' },
        assignees: [],
      })),
      totalCount: open.length,
      pageInfo: { hasNextPage: false },
    })
  }
  if (name === 'issue_read') {
    const issue = issues.get(Number(args.issue_number))
    if (!issue) return fail('failed to read issue')
    if (args.method === 'get_comments') {
      return reply(comments
        .filter((comment) => comment.number === issue.number)
        .map((comment, index) => ({ id: 1000 + index, body: comment.body, user: { login: comment.user } })))
    }
    return reply({
      number: issue.number,
      title: issue.title,
      body: issue.body || '',
      state: 'OPEN',
      labels: issue.labels.map((label) => ({ name: label })),
      updated_at: issue.updated_at || new Date().toISOString(),
      created_at: issue.created_at || new Date().toISOString(),
      user: { login: 'gidvantus' },
      assignees: [],
    })
  }
  if (name === 'issue_write') {
    const issue = issues.get(Number(args.issue_number))
    if (!issue) return fail('failed to update issue')
    if (args.method === 'update' && Array.isArray(args.labels)) issue.labels = args.labels.slice()
    return reply({ id: String(issue.number), url: 'https://github.com/x/y/issues/' + issue.number })
  }
  if (name === 'add_issue_comment') {
    comments.push({ number: Number(args.issue_number), body: args.body, user: 'dispatcher' })
    return reply({ id: 5000 + comments.length, url: 'https://github.com/x/y/issues/' + args.issue_number })
  }
  if (name === 'list_pull_requests') return reply([])
  if (name === 'pull_request_read') return fail('pull_request_read: 404 Not Found')
  return fail('unknown tool ' + name)
}
const { createRequire } = await import('node:module')
const { syncBuiltinESMExports } = await import('node:module')
const requireCjs = createRequire(import.meta.url)
const childProcess = requireCjs('node:child_process')
childProcess.spawn = () => {
  const stdoutHandlers = []
  const exitHandlers = []
  let buffer = ''
  const child = {
    stdout: {
      setEncoding() {},
      on(event, fn) { if (event === 'data') stdoutHandlers.push(fn) },
    },
    stderr: { setEncoding() {}, on() {} },
    stdin: {
      writable: true,
      write(line) {
        buffer += line
        let at = buffer.indexOf('\n')
        while (at >= 0) {
          const raw = buffer.slice(0, at)
          buffer = buffer.slice(at + 1)
          at = buffer.indexOf('\n')
          let message = null
          try { message = JSON.parse(raw) } catch { message = null }
          if (!message) continue
          setImmediate(() => {
            let answer
            if (message.method === 'initialize') {
              answer = {
                jsonrpc: '2.0',
                id: message.id,
                result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake-github', version: '0' } },
              }
            } else if (message.method === 'tools/call') {
              answer = {
                jsonrpc: '2.0',
                id: message.id,
                result: mcpTool(message.params.name, message.params.arguments || {}),
              }
            } else {
              return
            }
            for (const handler of stdoutHandlers) handler(JSON.stringify(answer) + '\n')
          })
        }
        return true
      },
    },
    on(event, fn) { if (event === 'exit') exitHandlers.push(fn); return child },
    kill() {},
  }
  return child
}
syncBuiltinESMExports()

// ── поддельные сервисы DSH ──────────────────────────────────────────────────
let created = []
let createdOptions = []
let running = new Set()
let selectModelCalls = []
let prompts = []
let selectModelAvailable = true
let llmCatalog = {
  providers: [{ id: 'anthropic', name: 'Anthropic' }],
  models: { anthropic: [{ id: 'claude', name: 'Claude Sonnet' }] },
}
let llmFailure = null
const llmCalls = { providers: 0, models: 0 }
const agents = {
  async create(options) {
    created.push(options.sessionId)
    createdOptions.push(options)
    running.add(options.sessionId)
    if (options.setup) await options.setup({})
  },
  get: (id) => (created.includes(id) ? { id } : undefined),
}
const sessions = { get: (id) => (created.includes(id) ? { id } : undefined) }
const sessionController = {
  async list() {
    return {
      items: created.map((sessionId) => ({
        sessionId,
        running: running.has(sessionId),
        updatedAt: Date.now(),
        blank: false,
      })),
    }
  },
  async inspect(id) {
    if (created.includes(id)) return { meta: { id } }
    throw new Error('session/not-found')
  },
  async prompt({ sessionId, content }) {
    prompts.push({ sessionId, text: content[0].text })
    running.add(sessionId)
    return { accepted: true }
  },
  async cancel({ sessionId }) {
    running.delete(sessionId)
    return { accepted: true }
  },
  follow({ address }) {
    const records = []
    return (async function* snapshot() { yield { type: 'snapshot', records, cursor: 0 } })()
  },
}
if (selectModelAvailable) {
  sessionController.selectModel = async (options) => {
    selectModelCalls.push(options)
    return { accepted: true }
  }
}
const services = {
  timer: {},
  tools: { register() {} },
  agents,
  sessions,
  agentPresets: { async mount() {} },
  workspaceRegistry: {
    async resolveByPath(p) { return { path: p, attachSession() {} } },
    async create(p) { return { path: p, attachSession() {} } },
  },
  sessionController,
  permissionPresets: { set() {}, current: () => 'workspace-write' },
  sessionTitle: { rename() {} },
  llm: {
    async listProviders() {
      llmCalls.providers += 1
      if (llmFailure === 'listProviders') throw new Error('llm недоступен: listProviders')
      return llmCatalog.providers
    },
    async listModels(providerId) {
      llmCalls.models += 1
      if (llmFailure === 'listModels') throw new Error('llm недоступен: listModels')
      return llmCatalog.models[providerId] || []
    },
  },
}

let generation = 0
async function boot(options = {}) {
  generation += 1
  const mod = await import('file:///' + pluginFile.replace(/\\/g, '/') + '?v=' + generation)
  const tools = []
  const localServices = Object.assign({}, services, options.services || {})
  const ctx = {
    get: (name) => (name === 'tools' ? { register(tool) { tools.push(tool) } } : (name === 'llm' && options.noLlm ? undefined : localServices[name])),
    effect(fn) { fn(); return () => {} },
    interval() { return () => {} },
  }
  mod.default.apply(ctx)
  return {
    async tick() {
      const parsed = JSON.parse(await tools.find((tool) => tool.name === 'dev_department_tick').execute({}))
      const list = parsed.result && Array.isArray(parsed.result.projects) ? parsed.result.projects : null
      return { result: (list && list[0]) || parsed.result, raw: parsed.result }
    },
    status: async () => JSON.parse(await tools.find((tool) => tool.name === 'dev_department_status').execute({})),
  }
}

function resetRuntime() {
  created = []
  createdOptions = []
  running = new Set()
  selectModelCalls = []
  prompts = []
  issues.clear()
  comments.length = 0
  for (const file of ['dev-department-dialogs.json']) {
    try { fs.rmSync(path.join(stateDir, file), { force: true }) } catch { /* нет файла */ }
  }
}
const endTurn = (sessionId) => { running.delete(sessionId); advance(3 * 60 * 1000) }

const DSH_MODEL = {
  name: 'dsh/anthropic/claude',
  runtime: 'dsh',
  provider: 'anthropic',
  model: 'claude',
  variant: 'high',
  title: 'Claude Sonnet',
  source: 'manual',
}
const OPENCODE_MODEL = {
  name: 'opencode/openai/gpt',
  runtime: 'opencode',
  provider: 'openai',
  model: 'gpt',
  variant: null,
  title: 'GPT',
  source: 'manual',
}

function writeProject(stepModel) {
  fs.writeFileSync(path.join(stateDir, 'projects.json'), JSON.stringify({
    version: 2,
    models: [DSH_MODEL, OPENCODE_MODEL],
    projects: [{
      id: 'vahta',
      title: 'Тест',
      departments: [{
        kind: 'development',
        title: 'Разработка',
        enabled: true,
        repo: 'gidvantus/vahta',
        base: 'main',
        workspace: WORKSPACE,
        process: {
          version: 4,
          tags: ['ready-for-dev', 'in-progress'],
          steps: [{
            id: 'step-model',
            title: 'Выдача',
            kind: 'session',
            role: 'dev-backend',
            agent: null,
            model: stepModel,
            when: ['ready-for-dev'],
            unless: ['in-progress'],
            put: ['in-progress'],
            drop: ['ready-for-dev'],
            outcomes: [],
            guard: null,
            priority: 1,
            enabled: true,
          }],
        },
      }],
    }],
  }, null, 2))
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

console.log('=== синк каталога DSH: listProviders + listModels → PUT /api/models/sync ===')
resetRuntime()
writeProject(null)
modelSyncs.length = 0
let app = await boot()
let step = await app.tick()
let status = await app.status()
check('синк моделей удачен', status.modelsSync.ok, true)
check('рантайм синка', status.modelsSync.runtime, 'dsh')
check('сразу один PUT синка', modelSyncs.length, 1)
check('путь и метод', [modelSyncs[0].headers['content-type'], modelSyncs[0].body.runtime], ['application/json', 'dsh'])
check('токен реестра передан', modelSyncs[0].headers['x-registry-token'], TOKEN)
check('тело синка DSH', modelSyncs[0].body, {
  runtime: 'dsh',
  models: [{
    name: 'dsh/anthropic/claude',
    runtime: 'dsh',
    provider: 'anthropic',
    model: 'claude',
    variant: null,
    title: 'Claude Sonnet',
  }],
})

console.log('\n=== синк DSH не чаще раза в 5 минут ===')
await app.tick()
check('второй тик в окне 5 минут не шлёт синк', modelSyncs.length, 1)
advance(5 * 60 * 1000 + 1000)
await app.tick()
check('после 5 минут синк повторён идемпотентно', modelSyncs.length, 2)
check('тело повтора то же', modelSyncs[1].body, modelSyncs[0].body)

console.log('\n=== без сервиса llm синк пропускается, тик не срывается ===')
resetRuntime()
writeProject(null)
const beforeNoLlm = modelSyncs.length
const noLlmApp = await boot({ noLlm: true })
const noLlmTick = await noLlmApp.tick()
const noLlmStatus = await noLlmApp.status()
check('тик без llm не упал', noLlmTick.raw.action, 'tick')
check('синк не отправлялся', modelSyncs.length, beforeNoLlm)
check('ok остался null', noLlmStatus.modelsSync.ok, null)

console.log('\n=== ошибка llm занимает окно 5 минут: тик не дёргает llm каждый раз ===')
advance(6 * 60 * 1000)
resetRuntime()
writeProject(null)
llmFailure = 'listModels'
llmCalls.providers = 0
llmCalls.models = 0
const failingApp = await boot()
const failingTick = await failingApp.tick()
let failingStatus = await failingApp.status()
check('тик при ошибке llm не упал', failingTick.raw.action, 'tick')
check('ошибка синка в состоянии', failingStatus.modelsSync.ok, false)
includes('причина в modelsSync', failingStatus.modelsSync.error, 'llm недоступен: listModels')
includes('и в lastError', failingStatus.lastError, 'модели DSH: llm недоступен: listModels')
check('llm.listProviders спрошен один раз', llmCalls.providers, 1)
check('llm.listModels спрошен один раз', llmCalls.models, 1)
await failingApp.tick()
check('повторный тик в окне 5 минут не дёргает listProviders', llmCalls.providers, 1)
check('повторный тик в окне 5 минут не дёргает listModels', llmCalls.models, 1)
failingStatus = await failingApp.status()
check('ошибка остаётся в состоянии', failingStatus.modelsSync.ok, false)
advance(5 * 60 * 1000 + 1000)
await failingApp.tick()
check('после 5 минут listProviders спрошен снова', llmCalls.providers, 2)
check('после 5 минут listModels спрошен снова', llmCalls.models, 2)
llmFailure = null

console.log('\n=== выбранная DSH-модель уходит в новую сессию (agentOptions) ===')
advance(6 * 60 * 1000)
resetRuntime()
writeProject('dsh/anthropic/claude')
issues.set(100, { number: 100, title: 'Демо-тикет', labels: ['ready-for-dev'], state: 'open' })
app = await boot()
step = await app.tick()
check('сессия создана', step.result.action, 'dispatched')
check('новая сессия одна', created.length, 1)
check('agentOptions с провайдером, моделью и reasoningEffort', createdOptions[0].agentOptions, {
  provider: 'anthropic',
  model: 'claude',
  reasoningEffort: 'high',
})
check('selectModel для новой сессии не звался', selectModelCalls.length, 0)

console.log('\n=== переиспользуемый диалог: selectModel с выбранной моделью ===')
const firstSession = created[0]
endTurn(firstSession)
issues.get(100).labels = ['ready-for-dev']
await app.tick()
step = await app.tick()
check('доработка в прежнем диалоге', step.result.sessionId, firstSession)
check('новая сессия не создана', created.length, 1)
check('selectModel вызван один раз', selectModelCalls.length, 1)
check('selectModel получил модель ступени', selectModelCalls[0], {
  sessionId: firstSession,
  provider: 'anthropic',
  model: 'claude',
  reasoningEffort: 'high',
})

console.log('\n=== неизвестная модель: ошибка без создания и продолжения сессии ===')
advance(6 * 60 * 1000)
resetRuntime()
writeProject('dsh/unknown/model')
issues.set(101, { number: 101, title: 'Неизвестная модель', labels: ['ready-for-dev'], state: 'open' })
app = await boot()
step = await app.tick()
includes('причина названа', step.result.message, 'Модель ступени step-model не найдена в справочнике: dsh/unknown/model')
check('сессия не создана', created.length, 0)
check('selectModel не звался', selectModelCalls.length, 0)
check('промпт не отправлен', prompts.length, 0)

console.log('\n=== модель OpenCode на DSH-ступени: ошибка без запуска ===')
resetRuntime()
writeProject('opencode/openai/gpt')
issues.set(102, { number: 102, title: 'Чужая среда', labels: ['ready-for-dev'], state: 'open' })
app = await boot()
step = await app.tick()
includes('причина названа', step.result.message, 'Модель ступени step-model не подходит среде dsh: opencode/openai/gpt')
check('сессия не создана', created.length, 0)
check('промпт не отправлен', prompts.length, 0)

console.log('\n=== пустая модель: ни agentOptions, ни selectModel ===')
resetRuntime()
writeProject(null)
issues.set(103, { number: 103, title: 'По умолчанию', labels: ['ready-for-dev'], state: 'open' })
app = await boot()
step = await app.tick()
check('сессия создана', step.result.action, 'dispatched')
check('agentOptions не передавался', Object.prototype.hasOwnProperty.call(createdOptions[0], 'agentOptions'), false)
check('selectModel не звался', selectModelCalls.length, 0)

console.log('\n=== без sessionController.selectModel — явная ошибка без новой сессии ===')
resetRuntime()
writeProject('dsh/anthropic/claude')
issues.set(104, { number: 104, title: 'Метод есть', labels: ['ready-for-dev'], state: 'open' })
app = await boot()
step = await app.tick()
const dialogSession = created[0]
endTurn(dialogSession)
issues.get(104).labels = ['ready-for-dev']
await app.tick()
const selectModelSaved = sessionController.selectModel
delete sessionController.selectModel
step = await app.tick()
includes('ошибка названа явно', step.result.message, 'sessionController.selectModel')
check('новая сессия не создана', created.length, 1)
sessionController.selectModel = selectModelSaved

await new Promise((resolve) => webServer.close(resolve))
fs.rmSync(sandbox, { recursive: true, force: true })
console.log('')
console.log(failures === 0 ? 'ВСЕ ПРОВЕРКИ ПРОШЛИ' : 'ПРОВАЛЕНО ПРОВЕРОК: ' + failures)
process.exit(failures === 0 ? 0 : 1)
