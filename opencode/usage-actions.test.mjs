// Проверки сборщика разбивки действий OpenCode: таблица категорий, первый
// tool-вызов, токены, локальные сутки, нормализация агента, идемпотентность снимка,
// повторы после ошибок, skipped на 4xx, dry-run, --day, чистка старых дней, заголовок
// токена и форма тела POST. Сервер и OpenCode поддельные, файлы — во временном каталоге.
// Запуск: node opencode/usage-actions.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  agentSlug,
  messageTokens,
  shellAction,
  stepCategory,
  tick,
  toolCategory,
} from './usage-actions.mjs'

const SETTINGS = { apiUrl: 'http://127.0.0.1:8092/api/registry', token: 't' }

function statePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-usage-actions-test-'))
  return path.join(dir, 'usage-actions.json')
}

function at(year, month, day, hour = 12, minute = 0) {
  return new Date(year, month - 1, day, hour, minute).getTime()
}

function tokens(input, output = 0, reasoning = 0, cacheRead = 0, cacheWrite = 0) {
  return { input, output, reasoning, cache: { read: cacheRead, write: cacheWrite } }
}

function step(agent, created, toolNames, tokenObj) {
  return {
    type: 'assistant',
    agent,
    time: { created },
    tokens: tokenObj,
    content: [
      ...(toolNames || []).map((name) => (
        typeof name === 'string' ? { type: 'tool', name } : name
      )),
      { type: 'text', text: 'готово' },
    ],
  }
}

function shellTool(command, name = 'shell') {
  return { type: 'tool', name, state: { input: { command } } }
}

function session(id, projectID, messages, updated) {
  return {
    id,
    projectID,
    time: { updated: updated ?? at(2026, 12, 28, 23) },
    messages,
  }
}

function fake(sessions, overrides = {}) {
  const posts = []
  const deps = {
    loadWebProjects: async () => [
      { id: 5, code: 'workflow', repo_url: 'https://github.com/gidvantus/workflow' },
    ],
    loadOpencode: async () => ({
      projects: [{ id: 'pid', canonical: 'C:\\repo' }],
      sessions,
      messagesOf: async (entry) => entry.messages || [],
    }),
    postUsageActions: async (projectId, body) => {
      posts.push({ projectId, body })
      return { status: 200, body: { spent_on: body.spent_on, items: body.items.length } }
    },
    repoOf: () => 'git@github.com:gidvantus/workflow.git',
    ...overrides,
  }
  return { deps, posts }
}

function readState(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

test('категории: вся таблица инструментов и первый tool-вызов шага', () => {
  const table = {
    read: 'research',
    grep: 'research',
    glob: 'research',
    list: 'research',
    edit: 'edit',
    write: 'edit',
    patch: 'edit',
    shell: 'shell',
    bash: 'shell',
    github_create_issue: 'github',
    github_pr_read: 'github',
    mcp__github__search_code: 'github',
    skill: 'skill',
    webfetch: 'web',
    websearch: 'web',
    subagent: 'subagent',
    task: 'subagent',
    question: 'other',
    execute: 'other',
    todowrite: 'other',
    unknown_tool: 'other',
  }
  for (const [tool, category] of Object.entries(table)) {
    assert.equal(toolCategory(tool), category, tool)
  }

  const message = {
    type: 'assistant',
    content: [
      { type: 'text', text: 'сначала подумаю' },
      { type: 'tool', name: 'edit' },
      { type: 'tool', name: 'read' },
      { type: 'tool', name: 'shell' },
    ],
  }
  assert.equal(stepCategory(message), 'edit')
  assert.equal(stepCategory({ type: 'assistant', content: [{ type: 'text', text: 'ответ' }] }), 'answer')
  assert.equal(stepCategory({ type: 'assistant', content: [] }), 'answer')
  assert.equal(stepCategory({ type: 'assistant' }), 'answer')
})

test('токены шага: reasoning в out, cache.read и cache.write в контрактные ключи', () => {
  assert.deepEqual(messageTokens(tokens(10, 2, 3, 100, 7)), {
    in: 10,
    out: 5,
    cacheRead: 100,
    cacheWrite: 7,
  })
  assert.deepEqual(messageTokens({}), { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 })
})

test('агент: нижний регистр, недопустимые символы в дефис, пусто — unknown', () => {
  assert.equal(agentSlug('Build'), 'build')
  assert.equal(agentSlug('Build Agent'), 'build-agent')
  assert.equal(agentSlug(' mcp__github '), 'mcp-github')
  assert.equal(agentSlug('-x-'), 'x')
  assert.equal(agentSlug(''), 'unknown')
  assert.equal(agentSlug('   '), 'unknown')
  assert.equal(agentSlug(undefined), 'unknown')
  assert.equal(agentSlug('Планировщик'), 'unknown')
  assert.equal(agentSlug('a'.repeat(60)).length, 50)
})

test('тик: сегодня и вчера по локальному дню, шаги и токены суммируются', async () => {
  const state = statePath()
  const { deps, posts } = fake([
    session('s1', 'pid', [
      step('Build', at(2026, 12, 28, 10), ['read'], tokens(10, 2, 3, 100, 7)),
      step('Build', at(2026, 12, 28, 11), ['grep'], tokens(4)),
      step('Build', at(2026, 12, 27, 23, 50), [], tokens(1)),
      step('Build', at(2026, 12, 26, 12), ['read'], tokens(999)),
      { type: 'user', time: { created: at(2026, 12, 28, 12) }, tokens: tokens(50) },
      step('Build', at(2026, 12, 28, 12), ['read'], { input: 0 }),
      step('Plan', at(2026, 12, 28, 12, 5), ['edit'], { input: 0, output: 0 }),
      { type: 'assistant', agent: 'Build', content: [], tokens: tokens(7) },
    ]),
  ])

  const result = await tick({
    state,
    now: new Date(2026, 11, 28, 12, 0),
    settings: SETTINGS,
    deps,
  })

  assert.equal(result.error, null)
  assert.deepEqual(result.days.map((item) => item.day), ['2026-12-27', '2026-12-28'])
  const yesterday = posts.find((post) => post.body.spent_on === '2026-12-27')
  const today = posts.find((post) => post.body.spent_on === '2026-12-28')
  assert.deepEqual(yesterday.body, {
    spent_on: '2026-12-27',
    items: [
      {
        agent: 'build',
        category: 'answer',
        steps: 1,
        tokens: { in: 1, out: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    shell_actions: [],
  })
  assert.deepEqual(today.body, {
    spent_on: '2026-12-28',
    items: [
      {
        agent: 'build',
        category: 'research',
        steps: 2,
        tokens: { in: 14, out: 5, cacheRead: 100, cacheWrite: 7 },
      },
    ],
    shell_actions: [],
  })

  const saved = readState(state)
  assert.equal(saved.version, 2)
  assert.deepEqual(Object.keys(saved.sent).sort(), ['2026-12-27', '2026-12-28'])
  for (const dayItem of result.days) {
    for (const project of dayItem.projects) {
      assert.equal(saved.sent[dayItem.day][String(project.projectId)], project.fingerprint)
    }
  }
})

test('тик: вчерашний хвост после полуночи отправляется отдельным снимком', async () => {
  const state = statePath()
  const { deps, posts } = fake([
    session('s1', 'pid', [
      step('build', at(2026, 12, 27, 23, 30), ['shell'], tokens(20)),
      step('build', at(2026, 12, 28, 0, 2), ['edit'], tokens(5)),
    ], at(2026, 12, 28, 0, 2)),
  ])

  const result = await tick({
    state,
    now: new Date(2026, 11, 28, 0, 5),
    settings: SETTINGS,
    deps,
  })

  assert.equal(posts.length, 2)
  assert.deepEqual(posts.map((post) => post.body.spent_on).sort(), ['2026-12-27', '2026-12-28'])
  const yesterday = posts.find((post) => post.body.spent_on === '2026-12-27')
  assert.equal(yesterday.body.items[0].category, 'shell')
  assert.equal(yesterday.body.items[0].tokens.in, 20)
  assert.equal(result.error, null)
})

test('тик: повторный тик с теми же данными не шлёт, новые ходы — новый снимок', async () => {
  const state = statePath()
  const messages = [step('build', at(2026, 12, 28, 10), ['read'], tokens(10))]
  const { deps, posts } = fake([session('s1', 'pid', messages)])

  const first = await tick({
    state,
    now: new Date(2026, 11, 28, 12, 0),
    settings: SETTINGS,
    deps,
  })
  assert.equal(posts.length, 1)
  assert.equal(first.days[1].projects[0].status, 'sent')

  const second = await tick({
    state,
    now: new Date(2026, 11, 28, 12, 5),
    settings: SETTINGS,
    deps,
  })
  assert.equal(posts.length, 1)
  assert.equal(second.days[1].projects[0].status, 'unchanged')
  assert.equal(second.note, 'снимки не изменились')

  messages.push(step('build', at(2026, 12, 28, 11), ['edit'], tokens(7, 1)))
  const third = await tick({
    state,
    now: new Date(2026, 11, 28, 12, 10),
    settings: SETTINGS,
    deps,
  })
  assert.equal(posts.length, 2)
  const latest = posts[1].body
  assert.equal(latest.spent_on, '2026-12-28')
  assert.deepEqual(latest.items, [
    { agent: 'build', category: 'edit', steps: 1, tokens: { in: 7, out: 1, cacheRead: 0, cacheWrite: 0 } },
    { agent: 'build', category: 'research', steps: 1, tokens: { in: 10, out: 0, cacheRead: 0, cacheWrite: 0 } },
  ])
  assert.equal(third.days[1].projects[0].status, 'sent')
})

test('тик: 5xx и сеть — ошибка без отпечатка, повтор на следующем тике', async () => {
  const state = statePath()
  let mode = '500'
  const posts = []
  const { deps } = fake([session('s1', 'pid', [step('build', at(2026, 12, 28, 10), ['read'], tokens(10))])], {
    postUsageActions: async (projectId, body) => {
      if (mode === 'network') throw new Error('сеть недоступна')
      posts.push({ projectId, body })
      if (mode === '500') return { status: 500, body: { detail: 'упало' } }
      return { status: 200, body: { spent_on: body.spent_on, items: body.items.length } }
    },
  })

  const failed = await tick({
    state,
    now: new Date(2026, 11, 28, 12, 0),
    settings: SETTINGS,
    deps,
  })
  assert.equal(failed.days[1].projects[0].status, 'error')
  assert.match(failed.error, /не записал/)
  assert.equal(fs.existsSync(state), false)

  mode = 'network'
  const broke = await tick({
    state,
    now: new Date(2026, 11, 28, 12, 5),
    settings: SETTINGS,
    deps,
  })
  assert.equal(broke.days[1].projects[0].status, 'error')
  assert.match(broke.days[1].projects[0].reason, /сеть недоступна/)
  assert.equal(fs.existsSync(state), false)

  mode = 'ok'
  const retried = await tick({
    state,
    now: new Date(2026, 11, 28, 12, 10),
    settings: SETTINGS,
    deps,
  })
  assert.equal(retried.error, null)
  assert.equal(retried.days[1].projects[0].status, 'sent')
  assert.equal(posts.length, 2)
  assert.ok(readState(state).sent['2026-12-28']['5'])
})

test('тик: 422 и 404 — skipped с причиной, тик не валится и состояние не пишется', async () => {
  for (const status of [422, 404]) {
    const state = statePath()
    const { deps } = fake([session('s1', 'pid', [step('build', at(2026, 12, 28, 10), ['read'], tokens(10))])], {
      postUsageActions: async () => ({ status, body: { detail: 'отказ контракта' } }),
    })

    const result = await tick({
      state,
      now: new Date(2026, 11, 28, 12, 0),
      settings: SETTINGS,
      deps,
    })

    assert.equal(result.error, null)
    assert.equal(result.days[1].projects[0].status, 'skipped')
    assert.match(result.days[1].projects[0].reason, new RegExp('HTTP ' + status))
    assert.match(result.days[1].projects[0].reason, /отказ контракта/)
    assert.equal(fs.existsSync(state), false)
  }
})

test('тик: dry-run показывает снимки, но не шлёт и не пишет состояние', async () => {
  const state = statePath()
  const { deps, posts } = fake([
    session('s1', 'pid', [step('build', at(2026, 12, 28, 10), ['read'], tokens(10, 2, 3, 100, 7))]),
  ])

  const result = await tick({
    state,
    now: new Date(2026, 11, 28, 12, 0),
    settings: SETTINGS,
    deps,
    dryRun: true,
  })

  assert.equal(posts.length, 0)
  assert.equal(result.days[1].projects[0].status, 'would-post')
  assert.deepEqual(result.days[1].projects[0].snapshot, {
    spent_on: '2026-12-28',
    items: [
      {
        agent: 'build',
        category: 'research',
        steps: 1,
        tokens: { in: 10, out: 5, cacheRead: 100, cacheWrite: 7 },
      },
    ],
    shell_actions: [],
  })
  assert.equal(fs.existsSync(state), false)
})

test('тик: --day обрабатывает ровно один день, кривой день — ошибка', async () => {
  const state = statePath()
  const { deps, posts } = fake([
    session('s1', 'pid', [
      step('build', at(2026, 12, 27, 10), ['read'], tokens(10)),
      step('build', at(2026, 12, 26, 10), ['edit'], tokens(20)),
    ]),
  ])

  const one = await tick({
    state,
    day: '2026-12-26',
    now: new Date(2026, 11, 28, 12, 0),
    settings: SETTINGS,
    deps,
  })
  assert.equal(posts.length, 1)
  assert.equal(posts[0].body.spent_on, '2026-12-26')
  assert.equal(one.days.length, 1)
  assert.equal(one.days[0].day, '2026-12-26')

  const bad = await tick({
    state: statePath(),
    day: '26.12.2026',
    now: new Date(2026, 11, 28, 12, 0),
    settings: SETTINGS,
    deps,
  })
  assert.equal(bad.error, 'день указывается как ГГГГ-ММ-ДД')
  assert.equal(bad.days.length, 0)
  assert.equal(posts.length, 1)
})

test('тик: старые дни отпечатков (> 14) чистятся, свежие остаются', async () => {
  const state = statePath()
  fs.writeFileSync(state, JSON.stringify({
    version: 2,
    sent: {
      '2026-12-13': { 5: 'старый' },
      '2026-12-14': { 5: 'граница' },
      '2026-12-20': { 5: 'свежий' },
    },
  }))
  const { deps } = fake([
    session('s1', 'pid', [step('build', at(2026, 12, 28, 10), ['read'], tokens(10))]),
  ])

  await tick({
    state,
    now: new Date(2026, 11, 28, 12, 0),
    settings: SETTINGS,
    deps,
  })

  const saved = readState(state)
  assert.equal(saved.version, 2)
  assert.equal(saved.sent['2026-12-13'], undefined)
  assert.deepEqual(saved.sent['2026-12-14'], { 5: 'граница' })
  assert.deepEqual(saved.sent['2026-12-20'], { 5: 'свежий' })
  assert.ok(saved.sent['2026-12-28']['5'])
})

test('тик: несопоставленная сессия попадает в unmapped и не шлётся', async () => {
  const { deps, posts } = fake([], {
    loadOpencode: async () => ({
      projects: [{ id: 'other', canonical: 'C:\\other' }],
      sessions: [session('s1', 'other', [step('build', at(2026, 12, 28, 10), ['read'], tokens(10))])],
      messagesOf: async (entry) => entry.messages,
    }),
    repoOf: () => 'git@github.com:gidvantus/other.git',
  })

  const result = await tick({
    state: statePath(),
    now: new Date(2026, 11, 28, 12, 0),
    settings: SETTINGS,
    deps,
  })

  assert.equal(posts.length, 0)
  assert.deepEqual(result.unmapped, [{ directory: 'C:\\other', sessions: 1 }])
  assert.equal(result.error, null)
})

test('тик: дефолтные HTTP-зависимости шлют X-Registry-Token и тело-контракт', async () => {
  const state = statePath()
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init })
    if (url.endsWith('/api/projects')) {
      return {
        status: 200,
        text: async () => JSON.stringify([
          { id: 5, code: 'workflow', repo_url: 'https://github.com/gidvantus/workflow' },
        ]),
      }
    }
    const body = JSON.parse(init.body)
    return {
      status: 200,
      text: async () => JSON.stringify({ spent_on: body.spent_on, items: body.items.length }),
    }
  }
  const opencode = {
    projects: [{ id: 'pid', canonical: 'C:\\repo' }],
    sessions: [session('s1', 'pid', [step('build', at(2026, 12, 28, 10), ['read'], tokens(10, 2, 3, 100, 7))])],
    messagesOf: async (entry) => entry.messages,
  }

  const result = await tick({
    state,
    now: new Date(2026, 11, 28, 12, 0),
    day: '2026-12-28',
    settings: SETTINGS,
    fetchImpl,
    deps: {
      loadOpencode: async () => opencode,
      repoOf: () => 'git@github.com:gidvantus/workflow.git',
    },
  })

  assert.equal(result.error, null)
  const projectsCall = calls.find((call) => call.url.endsWith('/api/projects'))
  assert.equal(projectsCall.init.headers['X-Registry-Token'], 't')
  const postCall = calls.find((call) => call.url.endsWith('/api/projects/5/usage-actions'))
  assert.ok(postCall)
  assert.equal(postCall.init.method, 'POST')
  assert.equal(postCall.init.headers['X-Registry-Token'], 't')
  assert.equal(postCall.init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(postCall.init.body), {
    spent_on: '2026-12-28',
    items: [
      {
        agent: 'build',
        category: 'research',
        steps: 1,
        tokens: { in: 10, out: 5, cacheRead: 100, cacheWrite: 7 },
      },
    ],
    shell_actions: [],
  })
})

test('shellAction: чтение, запись, утилита, прочее — по первому сегменту команды', () => {
  const cases = [
    ['Get-Content app/README.md -TotalCount 40', 'read'],
    ['cd repo; Select-String -Path src/*.ts -Pattern foo', 'read'],
    ['$t = Get-ChildItem src -Recurse', 'read'],
    ["cd repo; Add-Content -Path notes.md -Value 'x'", 'write'],
    ['New-Item -ItemType Directory -Force out | Out-Null', 'write'],
    ['Copy-Item .env.example .env -Force', 'write'],
    ['cd repo; git status --short', 'utility'],
    ["$env:X = '1'; node script.mjs", 'utility'],
    ['Start-Sleep -Seconds 2; docker compose -p x up -d', 'utility'],
    ['$OutputEncoding = [Console]::OutputEncoding; npx vitest run', 'utility'],
    ['cd repo', 'other'],
    ['$x = 1', 'other'],
    ["Write-Output 'готово'", 'other'],
    ['', 'other'],
    [undefined, 'other'],
    ["if (Test-Path x) { Write-Output 'да' }", 'other'],
    [String.raw`C:\Windows\System32\Get-Content.exe app/README.md`, 'read'],
    ['./tools/git.exe status --short', 'utility'],
    ["& 'Get-Content' app/README.md", 'read'],
    ['& "$tool" --version', 'other'],
    [
      String.raw`& "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Command Get-Process`,
      'other',
    ],
  ]
  for (const [command, expected] of cases) {
    assert.equal(shellAction(command), expected, String(command))
  }
})

test('тик: shell_actions по первому shell-вызову шага и инвариант сумм', async () => {
  const state = statePath()
  const { deps, posts } = fake([
    session('s1', 'pid', [
      step('Build', at(2026, 12, 28, 10), [
        shellTool('Get-Content app/README.md'),
        shellTool('git status --short'),
      ], tokens(10, 2, 0, 5, 3)),
      step('Build', at(2026, 12, 28, 11), [shellTool('Set-Content a.txt x', 'bash')], tokens(20)),
      step('Build', at(2026, 12, 28, 12), [
        { type: 'tool', name: 'read' },
        shellTool('Copy-Item a.txt b.txt'),
      ], tokens(30)),
      step('Build', at(2026, 12, 28, 13), [{ type: 'tool', name: 'shell' }], tokens(40)),
      step('Build', at(2026, 12, 28, 14), [shellTool("Write-Output 'x'")], tokens(7)),
      // Нулевой shell-шаг другого класса (utility) не входит ни в items, ни в shell_actions:
      // иначе сумма шагов shell_actions разошлась бы со строкой shell в items.
      step('Build', at(2026, 12, 28, 14, 30), [shellTool('git status --short')], { input: 0 }),
      step('Plan', at(2026, 12, 28, 15), [shellTool('git status --short')], tokens(5)),
    ]),
  ])

  const result = await tick({
    state,
    now: new Date(2026, 11, 28, 16, 0),
    settings: SETTINGS,
    deps,
  })

  assert.equal(result.error, null)
  assert.equal(posts.length, 1)
  const body = posts[0].body
  assert.deepEqual(body.items, [
    {
      agent: 'build',
      category: 'research',
      steps: 1,
      tokens: { in: 30, out: 0, cacheRead: 0, cacheWrite: 0 },
    },
    {
      agent: 'build',
      category: 'shell',
      steps: 4,
      tokens: { in: 77, out: 2, cacheRead: 5, cacheWrite: 3 },
    },
    {
      agent: 'plan',
      category: 'shell',
      steps: 1,
      tokens: { in: 5, out: 0, cacheRead: 0, cacheWrite: 0 },
    },
  ])
  assert.deepEqual(body.shell_actions, [
    {
      agent: 'build',
      action: 'other',
      steps: 2,
      tokens: { in: 47, out: 0, cacheRead: 0, cacheWrite: 0 },
    },
    {
      agent: 'build',
      action: 'read',
      steps: 1,
      tokens: { in: 10, out: 2, cacheRead: 5, cacheWrite: 3 },
    },
    {
      agent: 'build',
      action: 'write',
      steps: 1,
      tokens: { in: 20, out: 0, cacheRead: 0, cacheWrite: 0 },
    },
    {
      agent: 'plan',
      action: 'utility',
      steps: 1,
      tokens: { in: 5, out: 0, cacheRead: 0, cacheWrite: 0 },
    },
  ])

  // Инвариант сборщика: сумма shell_actions по агенту равна его строке shell в items.
  for (const agent of ['build', 'plan']) {
    const shellItem = body.items.find((item) => item.agent === agent && item.category === 'shell')
    const rows = body.shell_actions.filter((row) => row.agent === agent)
    assert.equal(rows.reduce((sum, row) => sum + row.steps, 0), shellItem.steps)
    for (const key of ['in', 'out', 'cacheRead', 'cacheWrite']) {
      assert.equal(
        rows.reduce((sum, row) => sum + row.tokens[key], 0),
        shellItem.tokens[key],
        agent + ' ' + key,
      )
    }
  }
})

test('тик: изменение shell_actions при тех же items переотправляет день', async () => {
  const state = statePath()
  const tool = shellTool('git status --short')
  const message = step('build', at(2026, 12, 28, 10), [tool], tokens(10))
  const { deps, posts } = fake([session('s1', 'pid', [message])])

  const first = await tick({
    state,
    now: new Date(2026, 11, 28, 12, 0),
    settings: SETTINGS,
    deps,
  })
  assert.equal(first.days[1].projects[0].status, 'sent')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].body.shell_actions[0].action, 'utility')

  tool.state.input.command = 'Get-Content app/README.md'
  const second = await tick({
    state,
    now: new Date(2026, 11, 28, 12, 5),
    settings: SETTINGS,
    deps,
  })
  assert.equal(second.days[1].projects[0].status, 'sent')
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[1].body.items, posts[0].body.items)
  assert.equal(posts[1].body.shell_actions[0].action, 'read')

  const third = await tick({
    state,
    now: new Date(2026, 11, 28, 12, 10),
    settings: SETTINGS,
    deps,
  })
  assert.equal(third.days[1].projects[0].status, 'unchanged')
  assert.equal(posts.length, 2)
})

test('тик: состояние версии 1 приводит к переотправке и записывает версию 2', async () => {
  const state = statePath()
  const { deps, posts } = fake([
    session('s1', 'pid', [step('build', at(2026, 12, 28, 10), ['read'], tokens(10))]),
  ])
  const options = {
    state,
    now: new Date(2026, 11, 28, 12, 0),
    settings: SETTINGS,
    deps,
  }

  await tick(options)
  assert.equal(posts.length, 1)
  const saved = readState(state)
  assert.equal(saved.version, 2)
  fs.writeFileSync(state, JSON.stringify({ version: 1, sent: saved.sent }))

  const resent = await tick(options)
  assert.equal(resent.days[1].projects[0].status, 'sent')
  assert.equal(posts.length, 2)
  assert.equal(readState(state).version, 2)
})

test('тик: dry-run показывает shell_actions и не пишет состояние', async () => {
  const state = statePath()
  const { deps, posts } = fake([
    session('s1', 'pid', [
      step('build', at(2026, 12, 28, 10), [
        shellTool('Get-Content app/README.md'),
      ], tokens(10)),
    ]),
  ])

  const result = await tick({
    state,
    now: new Date(2026, 11, 28, 12, 0),
    settings: SETTINGS,
    deps,
    dryRun: true,
  })

  assert.equal(posts.length, 0)
  const snapshot = result.days[1].projects[0].snapshot
  assert.deepEqual(snapshot.shell_actions, [
    {
      agent: 'build',
      action: 'read',
      steps: 1,
      tokens: { in: 10, out: 0, cacheRead: 0, cacheWrite: 0 },
    },
  ])
  assert.equal(fs.existsSync(state), false)
})
