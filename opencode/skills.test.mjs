// Проверки синхронизации скиллов: план, запись SKILL.md, удаление только своего,
// защита правок руками и отказы API. Сервер поддельный, сеть не нужна.
// Запуск: node opencode/skills.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { planSkills, syncSkills, setAgentDescription, SKILLS_MANIFEST } from './skills.mjs'

function skill(code, title, body = 'Тело ' + code) {
  return {
    code,
    title,
    description: 'Когда нужен ' + code,
    sections: [{ title: 'Порядок', body }],
  }
}

function role(code, skills) {
  return { code, title: code, description: 'Роль ' + code, skills }
}

// Поддельный веб: манифест и документы ролей задаются объектом, статус — числом.
function fakeWeb(state) {
  return async function fetchImpl(url) {
    const pathname = new URL(url).pathname
    if (state.status && state.status !== 200) {
      return { status: state.status, text: async () => JSON.stringify({ detail: 'нет доступа' }) }
    }
    if (pathname === '/api/presets') {
      const revision = state.revision || 'rev-1'
      return {
        status: 200,
        text: async () => JSON.stringify({
          revision,
          roles: Object.keys(state.roles).map((code) => ({ code, revision: 'r-' + code })),
        }),
      }
    }
    const match = /^\/api\/presets\/([^/]+)$/.exec(pathname)
    if (match) {
      const doc = state.roles[decodeURIComponent(match[1])]
      if (!doc) return { status: 404, text: async () => '{}' }
      return { status: 200, text: async () => JSON.stringify(doc) }
    }
    return { status: 404, text: async () => '{}' }
  }
}

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-skills-test-'))
  return { dir, target: path.join(dir, 'skills') }
}

const base = { apiUrl: 'http://127.0.0.1:8092/api/registry', token: 't' }

test('план скиллов: один код — один скилл, расхождение ролей видно', () => {
  const planned = planSkills([
    role('dev-backend', [skill('role-boundaries', 'Бэкенд'), skill('dev-workflow', 'Общий')]),
    role('dev-frontend', [skill('role-boundaries', 'Фронтенд'), skill('dev-workflow', 'Общий')]),
  ])
  assert.equal(planned.ok, true)
  assert.deepEqual(planned.skills.map((item) => item.code), ['dev-workflow', 'role-boundaries'])
  assert.deepEqual(planned.conflicts, [{ code: 'role-boundaries', roles: ['dev-backend', 'dev-frontend'] }])
  assert.match(planned.skills[1].text, /# Бэкенд/)
})

test('план скиллов: не слаг и не массив skills отвергаются до записи', () => {
  assert.match(planSkills([role('dev/backend', [])]).error, /код роли/)
  assert.match(planSkills([{ code: 'dev-backend' }]).error, /skills/)
  assert.match(planSkills([role('dev-backend', [skill('Dev Workflow', 'x')])]).error, /код скилла/)
})

test('синхронизация: пишет SKILL.md с frontmatter и ведёт манифест', async () => {
  const box = sandbox()
  const state = {
    roles: {
      'dev-backend': role('dev-backend', [skill('dev-workflow', 'Developer workflow', 'Делай шаги')]),
      analyst: role('analyst', [skill('task-analysis', 'Анализ задачи')]),
    },
  }
  const first = await syncSkills({ ...base, target: box.target, fetchImpl: fakeWeb(state) })
  assert.equal(first.ok, true)
  assert.deepEqual(first.skills, ['dev-workflow', 'task-analysis'])
  assert.equal(first.written, 2)

  const text = fs.readFileSync(path.join(box.target, 'dev-workflow', 'SKILL.md'), 'utf8')
  assert.match(text, /^---\nname: dev-workflow\ndescription: Когда нужен dev-workflow\n---/)
  assert.match(text, /# Developer workflow/)
  assert.match(text, /## Порядок\n\nДелай шаги/)

  const manifest = JSON.parse(fs.readFileSync(path.join(box.target, SKILLS_MANIFEST), 'utf8'))
  assert.equal(manifest.revision, 'rev-1')
  assert.deepEqual(Object.keys(manifest.skills), ['dev-workflow', 'task-analysis'])

  const second = await syncSkills({ ...base, target: box.target, fetchImpl: fakeWeb(state) })
  assert.equal(second.ok, true)
  assert.equal(second.unchanged, 2)
})

test('синхронизация: пропавший файл восстанавливается при той же ревизии', async () => {
  const box = sandbox()
  const state = { roles: { analyst: role('analyst', [skill('task-analysis', 'Анализ')]) } }
  await syncSkills({ ...base, target: box.target, fetchImpl: fakeWeb(state) })
  fs.rmSync(path.join(box.target, 'task-analysis'), { recursive: true, force: true })
  const again = await syncSkills({ ...base, target: box.target, fetchImpl: fakeWeb(state) })
  assert.ok(fs.existsSync(path.join(box.target, 'task-analysis', 'SKILL.md')))
  assert.equal(again.written, 1)
})

test('удаление: снимается только своё и нетронутое, чужие каталоги живут', async () => {
  const box = sandbox()
  const state = {
    roles: {
      analyst: role('analyst', [skill('task-analysis', 'Анализ'), skill('dev-workflow', 'Общий')]),
    },
  }
  await syncSkills({ ...base, target: box.target, fetchImpl: fakeWeb(state) })
  fs.mkdirSync(path.join(box.target, 'project-work-rules'), { recursive: true })
  fs.writeFileSync(path.join(box.target, 'project-work-rules', 'SKILL.md'), 'своё')

  state.revision = 'rev-2'
  state.roles = { analyst: role('analyst', [skill('task-analysis', 'Анализ')]) }
  const result = await syncSkills({ ...base, target: box.target, fetchImpl: fakeWeb(state) })

  assert.deepEqual(result.removed, ['dev-workflow'])
  assert.deepEqual(result.kept, [])
  assert.ok(fs.existsSync(path.join(box.target, 'project-work-rules', 'SKILL.md')))
  assert.equal(fs.readFileSync(path.join(box.target, 'project-work-rules', 'SKILL.md'), 'utf8'), 'своё')
})

test('правка руками: скилл, убранный из веба, остаётся и попадает в kept', async () => {
  const box = sandbox()
  const state = { roles: { analyst: role('analyst', [skill('task-analysis', 'Анализ')]) } }
  await syncSkills({ ...base, target: box.target, fetchImpl: fakeWeb(state) })
  fs.writeFileSync(path.join(box.target, 'task-analysis', 'SKILL.md'), 'моя версия')
  state.revision = 'rev-2'
  state.roles = { analyst: role('analyst', []) }
  const result = await syncSkills({ ...base, target: box.target, fetchImpl: fakeWeb(state) })
  assert.deepEqual(result.kept, ['task-analysis'])
  assert.deepEqual(result.removed, [])
  assert.equal(fs.readFileSync(path.join(box.target, 'task-analysis', 'SKILL.md'), 'utf8'), 'моя версия')
})

test('отказ API: каталог не трогается, повторный цикл не ломает MANIFEST', async () => {
  const box = sandbox()
  const state = { status: 401, roles: {} }
  const result = await syncSkills({ ...base, target: box.target, fetchImpl: fakeWeb(state) })
  assert.equal(result.ok, false)
  assert.match(result.error, /токен реестра не принят/)
  assert.equal(fs.existsSync(path.join(box.target, SKILLS_MANIFEST)), false)
})

test('dry-run: решения показаны, файлов нет', async () => {
  const box = sandbox()
  const state = { roles: { analyst: role('analyst', [skill('task-analysis', 'Анализ')]) } }
  const result = await syncSkills({ ...base, target: box.target, fetchImpl: fakeWeb(state), dryRun: true })
  assert.equal(result.ok, true)
  assert.equal(result.written, 1)
  assert.equal(fs.existsSync(path.join(box.target, 'task-analysis', 'SKILL.md')), false)
})

test('описание агента: меняется только description, тело и права целы', () => {
  const source = [
    '---',
    'description: "Старое описание"',
    'mode: subagent',
    'permissions:',
    '  - action: skill',
    '    resource: dev-workflow',
    '    effect: allow',
    '---',
    '',
    '# Бэкенд',
    '',
    'Тело агента.',
  ].join('\n')
  const next = setAgentDescription(source, 'Роль: бэкенд, API и данные')
  assert.match(next, /^---\ndescription: "Роль: бэкенд, API и данные"\nmode: subagent\n/)
  assert.match(next, /permissions:\n {2}- action: skill\n {4}resource: dev-workflow/)
  assert.match(next, /# Бэкенд\n\nТело агента\.$/)
  assert.equal(setAgentDescription('# без frontmatter', 'x'), null)

  const crlf = '---\r\nmode: subagent\r\n---\r\n\r\n# Роль\r\n'
  assert.equal(setAgentDescription(crlf, 'Простое'), '---\r\ndescription: Простое\r\nmode: subagent\r\n---\r\n\r\n# Роль\r\n')
})

test('синхронизация пресетов: описание из API, отсутствующий агент назван', async () => {
  const box = sandbox()
  fs.mkdirSync(path.join(box.dir, 'agents'), { recursive: true })
  fs.writeFileSync(path.join(box.dir, 'agents', 'analyst.md'), [
    '---',
    'description: "Старое"',
    'mode: all',
    '---',
    '',
    '# Аналитик',
  ].join('\n'))
  const state = {
    roles: {
      analyst: role('analyst', [skill('task-analysis', 'Анализ')]),
      tester: role('tester', [skill('testing-contract', 'Приёмка')]),
    },
  }
  const result = await syncSkills({
    ...base,
    target: box.target,
    agentsTarget: path.join(box.dir, 'agents'),
    fetchImpl: fakeWeb(state),
  })
  assert.equal(result.ok, true)
  assert.equal(result.agents.updated, 1)
  assert.deepEqual(result.agents.missing, ['tester'])
  const text = fs.readFileSync(path.join(box.dir, 'agents', 'analyst.md'), 'utf8')
  assert.match(text, /description: Роль analyst/)
  assert.match(text, /mode: all\n---\n\n# Аналитик/)
})
