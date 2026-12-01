// Проверки чистых решений поллера: окно отдела, метки, выбор задачи, счётчики.
// Запуск: node opencode/poller.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  inWindow,
  labelsOf,
  routeAgent,
  pickIssue,
  readCounters,
  developmentDepartments,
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

test('реестр: только включённые отделы development с repo', () => {
  const registry = {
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
