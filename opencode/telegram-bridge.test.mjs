// Проверки Telegram-моста без сети: боты из projects.json, проект по рабочей
// области, тексты, кнопки, готовность формы и разбор текстового ответа.
// Запуск: node opencode/telegram-bridge.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  bridgeForWorkspace,
  formKeyboard,
  formText,
  isFormReady,
  parseFormText,
  permissionKeyboard,
  permissionText,
  readState,
  telegramBots,
  writeState,
} from './plugins/telegram-bridge/telegram-core.mjs'

function document() {
  return {
    projects: [
      {
        id: 'workflow',
        title: 'Workflow',
        departments: [{
          kind: 'development',
          repo: 'gidvantus/workflow',
          workspace: 'D:\\Agents\\DSH\\Workflow',
          telegram: { token: 'bot-token', chatId: 111 },
        }],
      },
      {
        id: 'CRMDormitory',
        title: 'Домовой',
        departments: [{
          kind: 'development',
          repo: 'gidvantus/factory-dormitory-management',
          workspace: 'D:\\Agents\\DSH\\CRMDormitory',
          telegram: { token: 'bot-token', chatId: 111 },
        }],
      },
      {
        id: 'other',
        title: 'Другой',
        departments: [{
          kind: 'development',
          repo: 'gidvantus/other',
          workspace: 'D:\\Agents\\DSH\\Other',
          telegram: { token: 'second-token', chatId: 222 },
        }],
      },
      {
        id: 'silent',
        title: 'Без бота',
        departments: [{ kind: 'development', repo: 'gidvantus/silent' }],
      },
    ],
  }
}

test('боты: один бот на токен, проект помнит свой чат', () => {
  const bots = telegramBots(document())
  assert.equal(bots.length, 2)
  const first = bots.find((bot) => bot.token === 'bot-token')
  assert.equal(first.projects.length, 2)
  assert.deepEqual(first.projects.map((project) => project.id), ['workflow', 'CRMDormitory'])
  assert.equal(first.projects[0].chatId, '111')
  assert.ok(!bots.some((bot) => bot.projects.some((project) => project.id === 'silent')))
})

test('проект по рабочей области: git remote, корень и worktree', () => {
  const bots = telegramBots(document())
  assert.equal(bridgeForWorkspace(bots, 'C:\\repo', () => 'git@github.com:gidvantus/workflow.git').project.id,
    'workflow')
  assert.equal(bridgeForWorkspace(bots, 'D:\\Agents\\DSH\\CRMDormitory-worktrees\\issue-269', () => null).project.id,
    'CRMDormitory')
  assert.equal(bridgeForWorkspace(bots, 'D:\\Agents\\DSH\\Workflow', () => null).project.id,
    'workflow')
  assert.equal(bridgeForWorkspace(bots, 'C:\\nope', () => null), null)
})

test('разрешение: текст, ресурсы и кнопки укладываются в callback_data', () => {
  const text = permissionText({
    project: { title: 'Workflow' },
    session: { title: 'GitHub #1' },
    request: {
      action: 'shell',
      resources: ['git push origin main'],
      message: 'нужно запушить',
    },
  })
  assert.match(text, /Нужно разрешение/)
  assert.match(text, /Workflow/)
  assert.match(text, /git push origin main/)
  const rows = permissionKeyboard('12')
  assert.equal(rows[0][0].callback_data, 'p:12:o')
  assert.equal(rows[0][1].callback_data, 'p:12:a')
  assert.equal(rows[1][0].callback_data, 'p:12:x')
  for (const row of rows) for (const button of row) assert.ok(Buffer.byteLength(button.callback_data) <= 64)
})

test('форма: текст, кнопки выбора и мультивыбора', () => {
  const form = {
    title: 'Что делать?',
    fields: [
      { key: 'answer', title: 'Ответ', type: 'string', options: [
        { value: 'yes', label: 'Да' },
        { value: 'no', label: 'Нет' },
      ] },
      { key: 'areas', title: 'Области', type: 'multiselect', options: [
        { value: 'api', label: 'API' },
        { value: 'ui', label: 'UI' },
      ] },
      { key: 'note', title: 'Заметка', type: 'string' },
    ],
  }
  const text = formText({ project: { title: 'Workflow' }, session: { title: 's' }, form, answers: {} })
  assert.match(text, /Что делать\?/)
  assert.match(text, /Ответ на это сообщение — текст/)
  const rows = formKeyboard('7', form, {}, { areas: ['api'] })
  const flat = rows.flat()
  assert.ok(flat.some((button) => button.callback_data === 'f:7:0:o:0'))
  assert.ok(flat.some((button) => button.callback_data === 'f:7:1:m:0'))
  assert.ok(flat.some((button) => button.callback_data === 'f:7:1:d'))
  assert.ok(flat.some((button) => button.callback_data === 'f:7:x'))
  assert.ok(flat.some((button) => button.text.startsWith('✅ API')))
})

test('форма: готовность и разбор текста', () => {
  const form = {
    title: 'x',
    fields: [
      { key: 'a', title: 'A', type: 'string', required: true },
      { key: 'b', title: 'B', type: 'string', required: false },
    ],
  }
  assert.equal(isFormReady(form, {}), false)
  assert.equal(isFormReady(form, { a: 'ok' }), true)
  assert.deepEqual(parseFormText(form, 'просто текст', {}), { a: 'просто текст' })

  const many = {
    title: 'x',
    fields: [
      { key: 'first', title: 'Первый', type: 'string' },
      { key: 'second', title: 'Второй', type: 'string' },
    ],
  }
  assert.deepEqual(parseFormText(many, 'first: 1\nВторой: 2', {}), { first: '1', second: '2' })
  assert.equal(parseFormText(many, 'нет пар', {}), null)
})

test('состояние: читается обратно, битый файл — пустое', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-tg-test-'))
  const file = path.join(dir, 'state.json')
  const state = {
    version: 1,
    seq: 3,
    offsets: { workflow: 10 },
    permissions: { 1: { requestID: 'p' } },
    forms: { 2: { formID: 'f' } },
    texts: {},
  }
  writeState(file, state)
  assert.deepEqual(readState(file), state)
  fs.writeFileSync(file, '{битый')
  assert.equal(readState(file).seq, 0)
})
