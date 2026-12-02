// Проверки чистых решений поллера: окно отдела, метки, выбор задачи, счётчики.
// Запуск: node opencode/poller.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  inWindow,
  labelsOf,
  routeAgent,
  opencodeSteps,
  agentSkillsOf,
  loadAgentProfile,
  pickIssue,
  readCounters,
  developmentDepartments,
  brief,
} from './poller.mjs'

const LABELS = labelsOf(null)
const NOW = Date.parse('2026-12-01T10:00:00.000Z')

function issue(number, labels, updatedAt = '2026-12-01T09:55:00.000Z') {
  return {
    number,
    title: 'Задача ' + number,
    labels: labels.map((name) => ({ name })),
    updated_at: updatedAt,
    html_url: 'https://github.com/o/r/issues/' + number,
  }
}

test('окно через полночь работает как пересечение суток', () => {
  const windows = [{ start: '13:00', stop: '04:00' }]
  assert.equal(inWindow(windows, new Date(2026, 11, 1, 14, 0)), true)
  assert.equal(inWindow(windows, new Date(2026, 11, 1, 3, 59)), true)
  assert.equal(inWindow(windows, new Date(2026, 11, 1, 4, 0)), false)
  assert.equal(inWindow(windows, new Date(2026, 11, 1, 12, 59)), false)
})

test('обычное окно не захватывает границы и чужие часы', () => {
  const windows = [{ start: '07:00', stop: '09:00' }]
  assert.equal(inWindow(windows, new Date(2026, 11, 1, 8, 0)), true)
  assert.equal(inWindow(windows, new Date(2026, 11, 1, 9, 0)), false)
  assert.equal(inWindow(windows, new Date(2026, 11, 1, 6, 59)), false)
})

test('пустое окно — без ограничения, равные границы — весь день', () => {
  assert.equal(inWindow([], new Date()), true)
  assert.equal(inWindow(null, new Date()), true)
  assert.equal(inWindow([{ start: '10:00', stop: '10:00' }], new Date(2026, 11, 1, 3, 0)), true)
})

test('метки: умолчания, process.labels, поверх них process.tags', () => {
  assert.deepEqual(labelsOf(null), LABELS)
  assert.equal(labelsOf({ labels: { dev: 'готово' } }).dev, 'готово')
  assert.equal(labelsOf({ tags: [{ key: 'review', name: 'review-me' }] }).review, 'review-me')
  assert.equal(labelsOf({ labels: { review: 'old' }, tags: [{ key: 'review', name: 'new' }] }).review, 'new')
})

test('роль по area-меткам: обе половины или area:fullstack — полный стек', () => {
  assert.equal(routeAgent(['area:backend'], LABELS), 'dev-backend')
  assert.equal(routeAgent(['area:frontend'], LABELS), 'dev-frontend')
  assert.equal(routeAgent(['area:fullstack'], LABELS), 'dev-fullstack')
  assert.equal(routeAgent(['area:backend', 'area:frontend'], LABELS), 'dev-fullstack')
  assert.equal(routeAgent(['ready-for-dev'], LABELS), null)
})

test('кандидат: первая готовая задача, занятые и отревьюенные пропускаются', () => {
  const issues = [
    issue(1, ['ready-for-dev', 'area:backend', 'in-progress']),
    issue(2, ['ready-for-dev', 'area:backend', 'for-code-review']),
    issue(3, ['ready-for-dev', 'area:backend']),
    issue(4, ['ready-for-dev', 'area:frontend']),
  ]
  const picked = pickIssue(issues, LABELS, NOW)
  assert.equal(picked.candidate.issue.number, 3)
  assert.equal(picked.candidate.agent, 'dev-backend')
  assert.equal(picked.candidate.via, 'dev')
  assert.equal(picked.queued, 2)
})

test('кандидат: test-failed берётся, needs-mockup у ready-for-dev — нет', () => {
  const issues = [
    issue(1, ['ready-for-dev', 'needs-mockup', 'area:backend']),
    issue(2, ['test-failed', 'area:backend']),
  ]
  const picked = pickIssue(issues, LABELS, NOW)
  assert.equal(picked.candidate.issue.number, 2)
  assert.equal(picked.candidate.via, 'failed')
})

test('мёртвая работа по progress не считается активной, живая — считается', () => {
  const stale = '2026-12-01T05:00:00.000Z'
  const fresh = '2026-12-01T09:50:00.000Z'
  const issues = [
    issue(1, ['in-progress', 'area:backend'], stale),
    issue(2, ['in-progress', 'area:frontend'], fresh),
  ]
  const picked = pickIssue(issues, LABELS, NOW, 2, 3)
  assert.equal(picked.active, 1)
})

test('счётчики возвратов: маркеры, сброс после stop, старые комментарии', () => {
  const bodies = [
    'взял в работу <!-- opencode:run:dev -->',
    'вернул с ревью, возврат №1, комментарии PR',
    'тестировщик вернул: вердикт RED',
  ]
  assert.deepEqual(readCounters(bodies), { dev: 1, review: 1, test: 1 })
  const afterStop = bodies.concat(['<!-- opencode:stop -->', 'новый цикл <!-- opencode:run:dev -->'])
  assert.deepEqual(readCounters(afterStop), { dev: 1, review: 0, test: 0 })
  assert.equal(readCounters(null), null)
})

test('ступени OpenCode: включённые session с agent=opencode, по приоритету', () => {
  const process = {
    steps: [
      { id: 'review', agent: 'opencode', enabled: true, kind: 'session', when: ['review'], priority: 50 },
      { id: 'off', agent: 'opencode', enabled: false, kind: 'session', when: ['dev'], priority: 10 },
      { id: 'dsh', agent: 'dsh', enabled: true, kind: 'session', when: ['test'], priority: 20 },
      { id: 'auto', agent: 'opencode', enabled: true, kind: 'auto', when: ['ok'], priority: 30 },
      { id: 'dev', agent: 'OpenCode', enabled: true, when: ['dev'], priority: 60 },
      { id: 'route', agent: null, enabled: true, kind: 'session', when: ['dev'], priority: 40 },
    ],
  }
  assert.deepEqual(opencodeSteps(process).map((step) => step.id), ['review', 'dev'])
  assert.deepEqual(opencodeSteps(null), [])
})

test('статусы берутся из ступеней процесса, а не из умолчаний поллера', () => {
  const tags = [
    { key: 'dev', name: 'ready-for-dev' },
    { key: 'review', name: 'for-code-review' },
    { key: 'progress', name: 'in-progress' },
    { key: 'mockup', name: 'needs-mockup' },
    { key: 'areaBackend', name: 'area:backend' },
  ]
  const labels = labelsOf({ tags })
  const steps = opencodeSteps({
    tags,
    steps: [
      {
        id: 'dev-review',
        title: 'Доработка после ревью',
        kind: 'session',
        role: 'code-review',
        agent: 'opencode',
        when: ['review'],
        unless: ['progress'],
        put: ['progress'],
        drop: ['review'],
        priority: 1,
        enabled: true,
      },
    ],
  })
  const issues = [
    issue(1, ['ready-for-dev', 'area:backend']),
    issue(2, ['for-code-review']),
  ]
  const picked = pickIssue(issues, labels, NOW, 2, 3, steps)
  assert.equal(picked.candidate.issue.number, 2)
  assert.equal(picked.candidate.via, 'dev-review')
  assert.equal(picked.candidate.type, 'review')
  assert.equal(picked.candidate.agent, 'code-review')
})

test('ступень без роли маршрутизирует по area, needs-mockup ждёт макета', () => {
  const steps = opencodeSteps({
    steps: [
      {
        id: 'dev',
        title: 'Разработка',
        kind: 'session',
        role: 'by-area',
        agent: 'opencode',
        when: ['dev'],
        unless: ['progress'],
        priority: 1,
        enabled: true,
      },
    ],
  })
  const issues = [
    issue(1, ['ready-for-dev', 'area:frontend', 'needs-mockup']),
    issue(2, ['ready-for-dev', 'area:frontend']),
  ]
  const picked = pickIssue(issues, LABELS, NOW, 2, 3, steps)
  assert.equal(picked.candidate.issue.number, 2)
  assert.equal(picked.candidate.agent, 'dev-frontend')
})

test('скиллы агента: только action skill, allow и конкретный id', () => {
  const text = [
    '---',
    'description: "Бэкенд"',
    'mode: subagent',
    'permissions:',
    '  - action: skill',
    '    resource: "*"',
    '    effect: deny',
    '  - action: skill',
    '    resource: "project-work-rules"',
    '    effect: allow',
    "  - action: skill",
    "    resource: 'dev-workflow'",
    '    effect: allow',
    '  - action: skill',
    '    resource: browser',
    '    effect: allow',
    '  - action: skill',
    '    resource: role-boundaries',
    '    effect: deny',
    '  - action: shell',
    '    resource: "git push *"',
    '    effect: deny',
    '---',
    '',
    '# Бэкенд',
  ].join('\n')
  assert.deepEqual(agentSkillsOf(text), ['project-work-rules', 'dev-workflow', 'browser'])
  assert.deepEqual(agentSkillsOf('# без frontmatter'), [])
})

test('описание агента с диска: скиллы только из config/opencode/skills', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-agent-test-'))
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'skills', 'dev-workflow'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'skills', 'dev-workflow', 'SKILL.md'), '# workflow')
  fs.writeFileSync(path.join(dir, 'agents', 'dev-backend.md'), [
    '---',
    'permissions:',
    '  - action: skill',
    '    resource: dev-workflow',
    '    effect: allow',
    '  - action: skill',
    '    resource: not-synced-yet',
    '    effect: allow',
    '---',
    '',
    '# Бэкенд',
  ].join('\n'))

  const profile = loadAgentProfile(dir, 'dev-backend')
  assert.equal(profile.error, null)
  assert.deepEqual(profile.skills, ['dev-workflow'])
  assert.deepEqual(profile.absent, ['not-synced-yet'])
  assert.match(profile.file, /agents[\\/]dev-backend\.md$/)

  const missing = loadAgentProfile(dir, 'dev-frontend')
  assert.match(missing.error, /нет описания агента/)
})

test('реестр: только включённые отделы development с repo', () => {  const registry = {
    projects: [
      {
        id: 'a',
        departments: [
          { kind: 'development', repo: 'o/a', enabled: true },
          { kind: 'development', repo: 'o/a2', enabled: false },
          { kind: 'marketing', repo: 'o/m' },
          { kind: 'development', enabled: true },
        ],
      },
    ],
  }
  const pairs = developmentDepartments(registry)
  assert.equal(pairs.length, 1)
  assert.equal(pairs[0].dept.repo, 'o/a')
})

test('бриф: put задаёт «взято», завершение — по роли ступени', () => {
  const labels = labelsOf(null)
  const project = { id: 'p' }
  const dept = { repo: 'o/r', workspace: 'C:/work/repo', base: 'main', areas: {} }
  const story = issue(1, ['ready-for-dev'])
  const make = (agent, step, type = 'dev') => brief(project, dept, { issue: story, agent, step }, labels, type)

  const dev = make('dev-fullstack', { id: 'dev', when: ['dev'], put: ['progress'], drop: ['dev'] })
  assert.match(dev, /МИНУС "ready-for-dev", ПЛЮС "in-progress"/)
  assert.match(dev, /убрать "in-progress", добавить "for-code-review"/)
  assert.match(dev, /PR не сливать/)

  const test = make('tester', { id: 'test', when: ['test'], put: ['progress'], drop: [] })
  assert.match(test, /убрать "in-progress"; GREEN → добавить "tested", RED → добавить "test-failed"/)
  assert.match(test, /Вердикт — комментарием в issue/)

  const review = make('code-review', { id: 'review', when: ['review'], put: [], drop: [] })
  assert.match(review, /ПЛЮС "in-progress"/)
  assert.match(review, /SHIP → добавить "ready-for-test", FIX → добавить "ready-for-dev"/)

  const merge = make('devops-delivery', { id: 'merge', when: ['ok'], put: ['progress'], drop: ['ok'] })
  assert.match(merge, /МИНУС "tested", ПЛЮС "in-progress"/)
  assert.match(merge, /убрать "in-progress", добавить "merged"/)
  assert.doesNotMatch(merge, /PR не сливать/)
})
