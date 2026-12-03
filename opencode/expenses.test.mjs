// Проверки внутридневного расхода OpenCode: календарь, разложение ходов по дням,
// привязка сессии к проекту, прирост по дельте и запись в журнал без сети. Сервер и
// OpenCode поддельные, файлы — во временном каталоге.
// Запуск: node opencode/expenses.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  bucketMessages,
  contractTokens,
  deltaTokens,
  isDay,
  messagesSince,
  noPrices,
  normalizeRepo,
  opencodePages,
  pendingDays,
  tick,
} from './expenses.mjs'

const SETTINGS = { apiUrl: 'http://127.0.0.1:8092/api/registry', token: 't' }

function statePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-expenses-test-'))
  return path.join(dir, 'expenses.json')
}

function at(year, month, day, hour = 12) {
  return new Date(year, month - 1, day, hour).getTime()
}

function message(created, tokens) {
  return { type: 'assistant', time: { created }, tokens }
}

function tokens(input, output, reasoning = 0, cacheRead = 0, cacheWrite = 0) {
  return { input, output, reasoning, cache: { read: cacheRead, write: cacheWrite } }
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
      messagesOf: async (session) => session.messages || [],
    }),
    postExpense: async (projectId, body) => {
      posts.push({ projectId, body })
      return { status: 201, body: { id: posts.length, amount: '0.100000' } }
    },
    repoOf: () => 'git@github.com:gidvantus/workflow.git',
    ...overrides,
  }
  return { deps, posts }
}

function readState(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

test('календарь: сегодня в плане, вчера — ради остатка, догон ограничен', () => {
  const now = new Date(2026, 11, 1, 0, 5)
  assert.deepEqual(pendingDays(null, now), { days: ['2026-12-01'], skipped: [] })
  // lastDay — сегодня: перечитываем только сегодня ради прироста.
  assert.deepEqual(pendingDays('2026-12-01', now), { days: ['2026-12-01'], skipped: [] })
  // lastDay — вчера: вчерашний остаток плюс сегодня.
  assert.deepEqual(pendingDays('2026-11-30', now), {
    days: ['2026-11-30', '2026-12-01'],
    skipped: [],
  })
  // Старый lastDay: дни после него по сегодня.
  assert.deepEqual(pendingDays('2026-11-29', now), {
    days: ['2026-11-30', '2026-12-01'],
    skipped: [],
  })
  const backfill = pendingDays('2026-11-20', now, 3)
  assert.deepEqual(backfill.days, ['2026-11-29', '2026-11-30', '2026-12-01'])
  assert.equal(backfill.skipped.length, 8)
  assert.deepEqual(pendingDays('2026-10-31', new Date(2026, 10, 2, 1), 7).days,
    ['2026-11-01', '2026-11-02'])
  assert.equal(isDay('2026-02-30'), false)
  assert.equal(isDay('30.11.2026'), false)
})

test('ходы: день берётся по локальному времени, reasoning входит в выход', () => {
  const buckets = bucketMessages([
    message(at(2026, 11, 30), tokens(10, 2, 3, 100, 7)),
    message(at(2026, 11, 30, 23), tokens(1, 0, 0, 0, 0)),
    message(at(2026, 11, 29), tokens(99, 99, 99, 99, 99)),
    { type: 'user', time: { created: at(2026, 11, 30) } },
  ], ['2026-11-30'])
  assert.deepEqual(contractTokens(buckets.get('2026-11-30')), {
    in: 11,
    out: 5,
    cacheRead: 100,
    cacheWrite: 7,
  })
})

test('дельта: только положительный прирост, без списания вниз', () => {
  assert.deepEqual(
    deltaTokens(
      { in: 30, out: 5, cacheRead: 0, cacheWrite: 0 },
      { in: 10, out: 5, cacheRead: 0, cacheWrite: 0 },
    ),
    { in: 20, out: 0, cacheRead: 0, cacheWrite: 0 },
  )
  assert.deepEqual(
    deltaTokens({ in: 1, out: 1, cacheRead: 1, cacheWrite: 1 }, undefined),
    { in: 1, out: 1, cacheRead: 1, cacheWrite: 1 },
  )
  assert.deepEqual(
    deltaTokens({ in: 1, out: 0, cacheRead: 0, cacheWrite: 0 }, { in: 5, out: 0, cacheRead: 0, cacheWrite: 0 }),
    { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 },
  )
})

test('репозиторий: ссылки с хостом, git@ и слаг сводятся к одному виду', () => {
  assert.equal(normalizeRepo('https://github.com/gidvantus/workflow.git'), 'gidvantus/workflow')
  assert.equal(normalizeRepo('git@github.com:gidvantus/workflow.git'), 'gidvantus/workflow')
  assert.equal(normalizeRepo('gidvantus/workflow'), 'gidvantus/workflow')
  assert.equal(normalizeRepo(''), '')
})

test('нулевые цены проекта: строка не пишется', () => {
  const zero = {
    price_input: '0.000000',
    price_output: '0.000000',
    price_cache_read: '0.000000',
    price_cache_write: '0.000000',
  }
  assert.equal(noPrices(zero), true)
  assert.equal(noPrices({ ...zero, price_output: '0.600000' }), false)
  assert.equal(noPrices({ price_input: '0' }), false)
})

test('OpenCode: страницы склеиваются, ходы старше суток не читаются дальше', async () => {
  const calls = []
  const service = { url: 'http://127.0.0.1:1' }
  const fetchImpl = async (url) => {
    calls.push(url)
    if (url.includes('/api/session?')) {
      const second = url.includes('cursor=c1')
      return {
        ok: true,
        json: async () => (second
          ? { data: [{ id: 's3' }] }
          : { data: [{ id: 's1' }, { id: 's2' }], cursor: { next: 'c1' } }),
      }
    }
    const sincePage = url.includes('cursor=c1')
    return {
      ok: true,
      json: async () => (sincePage
        ? { data: [message(at(2026, 11, 30), tokens(1, 1))] }
        : {
          data: [
            message(at(2026, 11, 30), tokens(10, 1)),
            message(at(2026, 11, 29), tokens(99, 99)),
          ],
          cursor: { next: 'c1' },
        }),
    }
  }

  assert.deepEqual((await opencodePages(service, '/api/session', fetchImpl)).map((item) => item.id),
    ['s1', 's2', 's3'])
  const kept = await messagesSince(service, 'ses_1', at(2026, 11, 30, 0), fetchImpl)
  assert.equal(kept.length, 1)
  assert.equal(kept[0].tokens.input, 10)
  assert.equal(calls.filter((url) => url.includes('/message')).length, 1)
})

test('тик: сегодняшние ходы пишутся сразу, с agent_code', async () => {
  const state = statePath()
  const { deps, posts } = fake([{
    id: 's1',
    projectID: 'pid',
    time: { updated: at(2026, 12, 1, 11) },
    messages: [message(at(2026, 12, 1, 10), tokens(10, 2, 3, 100, 0))],
  }])

  const result = await tick({
    state,
    now: new Date(2026, 11, 1, 12, 0),
    settings: SETTINGS,
    deps,
  })

  assert.equal(posts.length, 1)
  assert.equal(posts[0].projectId, 5)
  assert.deepEqual(posts[0].body, {
    spent_on: '2026-12-01',
    tokens: { in: 10, out: 5, cacheRead: 100, cacheWrite: 0 },
    agent_code: 'opencode',
  })
  assert.equal(result.days[0].projects[0].status, 'sent')
  const saved = readState(state)
  assert.equal(saved.version, 2)
  assert.equal(saved.lastDay, '2026-12-01')
  assert.deepEqual(saved.posted['2026-12-01']['5'], { in: 10, out: 5, cacheRead: 100, cacheWrite: 0 })
})

test('тик: повтор без новых токенов не пишет', async () => {
  const state = statePath()
  const { deps, posts } = fake([{
    id: 's1',
    projectID: 'pid',
    time: { updated: at(2026, 12, 1, 11) },
    messages: [message(at(2026, 12, 1, 10), tokens(10, 2))],
  }])

  await tick({ state, now: new Date(2026, 11, 1, 12, 0), settings: SETTINGS, deps })
  const second = await tick({ state, now: new Date(2026, 11, 1, 12, 5), settings: SETTINGS, deps })

  assert.equal(posts.length, 1)
  assert.equal(second.days[0].projects[0].status, 'unchanged')
})

test('тик: прирост пишется только дельтой', async () => {
  const state = statePath()
  const messages = [message(at(2026, 12, 1, 10), tokens(10, 2))]
  const { deps, posts } = fake([{
    id: 's1',
    projectID: 'pid',
    time: { updated: at(2026, 12, 1, 11) },
    messages,
  }])

  await tick({ state, now: new Date(2026, 11, 1, 12, 0), settings: SETTINGS, deps })
  messages.push(message(at(2026, 12, 1, 11), tokens(20, 0)))
  await tick({ state, now: new Date(2026, 11, 1, 12, 5), settings: SETTINGS, deps })

  assert.equal(posts.length, 2)
  assert.deepEqual(posts[1].body.tokens, { in: 20, out: 0, cacheRead: 0, cacheWrite: 0 })
  assert.deepEqual(readState(state).posted['2026-12-01']['5'], {
    in: 30,
    out: 2,
    cacheRead: 0,
    cacheWrite: 0,
  })
})

test('тик: ручная запись больше не блокирует автоматику', async () => {
  const state = statePath()
  let journalReads = 0
  const { deps, posts } = fake([{
    id: 's1',
    projectID: 'pid',
    time: { updated: at(2026, 12, 1, 11) },
    messages: [message(at(2026, 12, 1, 10), tokens(10, 2))],
  }], {
    loadJournal: async () => {
      journalReads += 1
      return { items: [{ kind: 'manual', spent_on: '2026-12-01' }] }
    },
  })

  const result = await tick({ state, now: new Date(2026, 11, 1, 12, 0), settings: SETTINGS, deps })

  assert.equal(journalReads, 0)
  assert.equal(posts.length, 1)
  assert.equal(result.days[0].projects[0].status, 'sent')
})

test('тик: после полуночи остаток дня дописывается, а не дублируется', async () => {
  const state = statePath()
  const messages = [message(at(2026, 11, 30, 10), tokens(10, 2))]
  const { deps, posts } = fake([{
    id: 's1',
    projectID: 'pid',
    time: { updated: at(2026, 11, 30, 23) },
    messages,
  }])

  // Внутри дня: записан первый кусок.
  await tick({ state, now: new Date(2026, 10, 30, 12, 0), settings: SETTINGS, deps })
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body.tokens, { in: 10, out: 2, cacheRead: 0, cacheWrite: 0 })

  // Хвост дня дописался, наступила полночь: дописывается только остаток.
  messages.push(message(at(2026, 11, 30, 23), tokens(20, 0)))
  const after = await tick({ state, now: new Date(2026, 11, 1, 0, 5), settings: SETTINGS, deps })

  assert.equal(posts.length, 2)
  assert.equal(posts[1].body.spent_on, '2026-11-30')
  assert.deepEqual(posts[1].body.tokens, { in: 20, out: 0, cacheRead: 0, cacheWrite: 0 })
  assert.ok(after.days.some((item) => item.day === '2026-11-30'))
  const saved = readState(state)
  assert.equal(saved.lastDay, '2026-12-01')
  assert.equal(saved.posted['2026-11-30'], undefined)
})

test('тик: старое состояние версии 1 читается', async () => {
  const state = statePath()
  fs.writeFileSync(state, JSON.stringify({ version: 1, lastDay: '2026-11-29' }))
  const { deps, posts } = fake([{
    id: 's1',
    projectID: 'pid',
    time: { updated: at(2026, 11, 30, 23) },
    messages: [message(at(2026, 11, 30), tokens(10, 2))],
  }])

  const result = await tick({ state, now: new Date(2026, 10, 30, 23, 50), settings: SETTINGS, deps })

  assert.equal(posts.length, 1)
  assert.equal(posts[0].body.spent_on, '2026-11-30')
  assert.equal(result.lastDayAfter, '2026-11-30')
  const saved = readState(state)
  assert.equal(saved.version, 2)
  assert.equal(saved.lastDay, '2026-11-30')
})

test('тик: незаполненные цены — окончательный пропуск, день идёт дальше', async () => {
  const state = statePath()
  const { deps, posts } = fake([{
    id: 's1',
    projectID: 'pid',
    time: { updated: at(2026, 12, 1, 11) },
    messages: [message(at(2026, 12, 1, 10), tokens(10, 2))],
  }], {
    postExpense: async () => ({ status: 422, body: { detail: 'Цены проекта не заполнены' } }),
  })

  const result = await tick({ state, now: new Date(2026, 11, 1, 12, 0), settings: SETTINGS, deps })

  assert.equal(posts.length, 0)
  assert.equal(result.days[0].projects[0].status, 'skipped')
  assert.equal(result.lastDayAfter, '2026-12-01')
  assert.equal(result.error, null)
})

test('тик: нулевые цены — пропуск без POST', async () => {
  const state = statePath()
  const { deps, posts } = fake([{
    id: 's1',
    projectID: 'pid',
    time: { updated: at(2026, 12, 1, 11) },
    messages: [message(at(2026, 12, 1, 10), tokens(10, 2))],
  }], {
    loadWebProjects: async () => [{
      id: 5,
      code: 'workflow',
      repo_url: 'https://github.com/gidvantus/workflow',
      price_input: '0.000000',
      price_output: '0.000000',
      price_cache_read: '0.000000',
      price_cache_write: '0.000000',
    }],
  })

  const result = await tick({ state, now: new Date(2026, 11, 1, 12, 0), settings: SETTINGS, deps })

  assert.equal(posts.length, 0)
  assert.equal(result.days[0].projects[0].status, 'skipped')
  assert.match(result.days[0].projects[0].reason, /цены/)
})

test('тик: сеть упала — состояние не двигается и прирост повторяется', async () => {
  const state = statePath()
  let fail = true
  const { deps, posts } = fake([{
    id: 's1',
    projectID: 'pid',
    time: { updated: at(2026, 12, 1, 11) },
    messages: [message(at(2026, 12, 1, 10), tokens(10, 2))],
  }], {
    postExpense: async (projectId, body) => {
      if (fail) throw new Error('сеть недоступна')
      posts.push({ projectId, body })
      return { status: 201, body: { id: 1, amount: '0.100000' } }
    },
  })

  const first = await tick({ state, now: new Date(2026, 11, 1, 12, 0), settings: SETTINGS, deps })
  assert.equal(first.lastDayAfter, null)
  assert.match(first.error, /не записалась/)
  assert.equal(fs.existsSync(state) ? readState(state).lastDay : null, null)

  fail = false
  const second = await tick({ state, now: new Date(2026, 11, 1, 12, 5), settings: SETTINGS, deps })
  assert.equal(posts.length, 1)
  assert.equal(second.lastDayAfter, '2026-12-01')
})

test('тик: два проекта — две записи, сессия вне веба не считается', async () => {
  const state = statePath()
  const { deps, posts } = fake([], {
    loadWebProjects: async () => [
      { id: 5, code: 'workflow', repo_url: 'https://github.com/gidvantus/workflow' },
      { id: 1, code: 'vahta', repo_url: 'https://github.com/gidvantus/vahta' },
    ],
    loadOpencode: async () => ({
      projects: [
        { id: 'p-workflow', canonical: 'C:\\workflow' },
        { id: 'p-vahta', canonical: 'C:\\vahta' },
        { id: 'p-other', canonical: 'C:\\other' },
      ],
      sessions: [
        {
          id: 's1',
          projectID: 'p-workflow',
          time: { updated: at(2026, 12, 1, 11) },
          messages: [message(at(2026, 12, 1, 10), tokens(10, 2))],
        },
        {
          id: 's2',
          projectID: 'p-vahta',
          time: { updated: at(2026, 12, 1, 11) },
          messages: [message(at(2026, 12, 1, 10), tokens(7, 1))],
        },
        {
          id: 's3',
          projectID: 'p-other',
          time: { updated: at(2026, 12, 1, 11) },
          messages: [message(at(2026, 12, 1, 10), tokens(1000, 1000))],
        },
      ],
      messagesOf: async (session) => session.messages,
    }),
    repoOf: (directory) => ({
      'C:\\workflow': 'https://github.com/gidvantus/workflow.git',
      'C:\\vahta': 'https://github.com/gidvantus/vahta.git',
      'C:\\other': 'https://github.com/gidvantus/other.git',
    })[directory],
  })

  const result = await tick({ state, now: new Date(2026, 11, 1, 12, 0), settings: SETTINGS, deps })
  assert.deepEqual(posts.map((item) => item.projectId).sort(), [1, 5])
  assert.equal(result.unmapped.length, 1)
  assert.equal(result.days[0].projects.length, 2)
})

test('тик: dry-run показывает дельту, но не пишет и не двигает состояние', async () => {
  const state = statePath()
  const { deps, posts } = fake([{
    id: 's1',
    projectID: 'pid',
    time: { updated: at(2026, 12, 1, 11) },
    messages: [message(at(2026, 12, 1, 10), tokens(10, 2))],
  }])

  const result = await tick({
    state,
    now: new Date(2026, 11, 1, 12, 0),
    settings: SETTINGS,
    deps,
    dryRun: true,
  })
  assert.equal(posts.length, 0)
  assert.equal(result.days[0].projects[0].status, 'would-post')
  assert.deepEqual(result.days[0].projects[0].tokens, { in: 10, out: 2, cacheRead: 0, cacheWrite: 0 })
  assert.equal(fs.existsSync(state), false)
})
