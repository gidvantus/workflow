// Ядро Telegram-моста OpenCode: проекты из projects.json, тексты сообщений и
// раскладка кнопок. Без сети и без OpenCode — чтобы проверялось тестами.
//
// Мост нужен для удалённых решений: агент просит разрешение (`permission.asked`)
// или задаёт вопрос формой (`form.created`), а человек отвечает кнопкой в
// Telegram. Ответ уходит обратно в OpenCode.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export function normalizePath(value) {
  return String(value).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

export function normalizeRepo(value) {
  let text = String(value == null ? '' : value).trim()
  if (text === '') return ''
  text = text.replace(/^git@([^:]+):/i, '$1/')
  text = text.replace(/^ssh:\/\//i, '')
  text = text.replace(/^https?:\/\//i, '')
  text = text.replace(/\/+$/, '').replace(/\.git$/i, '')
  const parts = text.split('/').filter(Boolean)
  if (parts.length > 2) text = parts.slice(-2).join('/')
  else text = parts.join('/')
  return text.toLowerCase()
}

export function repoOfDirectory(directory) {
  try {
    return execFileSync('git', ['-C', directory, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

function rootsOf(dept) {
  const roots = []
  for (const value of [dept.workspace, dept.humanClone, dept.directory]) {
    if (typeof value !== 'string' || value.trim() === '') continue
    roots.push(value)
    roots.push(value + '-worktrees')
  }
  return roots
}

/**
 * Боты из документа проектов: один бот на token. Проект несёт свой chatId:
 * один бот может писать в несколько чатов, но getUpdates у токена один.
 */
export function telegramBots(document) {
  const groups = new Map()
  for (const project of document && Array.isArray(document.projects) ? document.projects : []) {
    for (const dept of project.departments || []) {
      if (dept.kind !== 'development') continue
      if (dept.enabled === false) continue
      const telegram = dept.telegram && typeof dept.telegram === 'object' ? dept.telegram : null
      const token = telegram && typeof telegram.token === 'string' ? telegram.token.trim() : ''
      const chatId = telegram && telegram.chatId != null ? String(telegram.chatId).trim() : ''
      if (!token || !chatId) continue
      if (!groups.has(token)) {
        groups.set(token, {
          key: project.id,
          token,
          projects: [],
        })
      }
      groups.get(token).projects.push({
        id: project.id,
        title: project.title || project.id,
        chatId,
        repo: normalizeRepo(dept.repo),
        roots: rootsOf(dept).map(normalizePath),
      })
    }
  }
  return [...groups.values()]
}

/** Проект и бот по рабочей области сессии: git remote, затем корни проекта. */
export function bridgeForWorkspace(bots, cwd, repoOf = repoOfDirectory) {
  const target = normalizePath(cwd)
  if (!target) return null
  const repo = normalizeRepo(repoOf(cwd))
  for (const bot of bots || []) {
    for (const project of bot.projects || []) {
      if (repo && project.repo === repo) return { bot, project }
      for (const root of project.roots || []) {
        if (target === root || target.startsWith(root + '\\')) return { bot, project }
      }
    }
  }
  return null
}

export function clip(value, limit = 3500) {
  const text = String(value == null ? '' : value)
  return text.length <= limit ? text : text.slice(0, Math.max(0, limit - 1)) + '…'
}

function bullets(values) {
  if (!Array.isArray(values) || values.length === 0) return '—'
  return values.map((value) => '• ' + clip(value, 500)).join('\n')
}

export function permissionText({ project, session, request }) {
  const lines = []
  lines.push('🔐 Нужно разрешение')
  lines.push('')
  lines.push('Проект: ' + (project ? project.title : '—'))
  if (session) lines.push('Сессия: ' + clip(session.title || session.id, 200))
  lines.push('Действие: ' + clip(request.action || '—', 200))
  lines.push('')
  lines.push('Ресурсы:')
  lines.push(bullets(request.resources))
  if (request.message) {
    lines.push('')
    lines.push('Причина: ' + clip(request.message, 1200))
  }
  return clip(lines.join('\n'))
}

export function permissionKeyboard(short) {
  return [
    [
      { text: '✅ Разрешить', callback_data: 'p:' + short + ':o' },
      { text: '♾ Всегда', callback_data: 'p:' + short + ':a' },
    ],
    [{ text: '❌ Отклонить', callback_data: 'p:' + short + ':x' }],
  ]
}

export function formText({ project, session, form, answers }) {
  const lines = []
  lines.push('❓ Вопрос от агента')
  lines.push('')
  lines.push('Проект: ' + (project ? project.title : '—'))
  if (session) lines.push('Сессия: ' + clip(session.title || session.id, 200))
  lines.push('')
  lines.push(clip(form.title || 'Форма', 500))
  const fields = Array.isArray(form.fields) ? form.fields : []
  for (const field of fields) {
    if (!field || field.hidden) continue
    const value = answers && Object.prototype.hasOwnProperty.call(answers, field.key)
      ? answers[field.key]
      : undefined
    lines.push('')
    lines.push((field.title || field.key) + (value === undefined ? '' : ': ' + String(value)))
    if (field.description) lines.push(clip(field.description, 500))
    if (field.type === 'string' && Array.isArray(field.options) && field.options.length > 0) {
      lines.push('Варианты: ' + field.options.map((option) => option.label).join(' / '))
    }
    if (field.type === 'multiselect') {
      lines.push('Можно выбрать несколько; затем «Готово».')
    }
  }
  const textFields = fields.filter((field) => !field.hidden && field.type !== 'boolean'
    && !(Array.isArray(field.options) && field.options.length > 0) && field.type !== 'multiselect')
  if (textFields.length > 0) {
    lines.push('')
    lines.push('Ответ на это сообщение — текст' + (textFields.length > 1
      ? ' в виде «ключ: значение» для: ' + textFields.map((field) => field.key).join(', ')
      : '.'))
  }
  return clip(lines.join('\n'))
}

/** Кнопки формы: выборы, булевы, мультивыбор и «Отменить». */
export function formKeyboard(short, form, answers = {}, selected = {}) {
  const rows = []
  const fields = Array.isArray(form && form.fields) ? form.fields : []
  fields.forEach((field, index) => {
    if (!field || field.hidden) return
    if (field.type === 'boolean') {
      rows.push([
        { text: '✅ Да', callback_data: 'f:' + short + ':' + index + ':1' },
        { text: '❌ Нет', callback_data: 'f:' + short + ':' + index + ':0' },
      ])
      return
    }
    if (field.type === 'multiselect') {
      const chosen = new Set(Array.isArray(selected[field.key]) ? selected[field.key] : [])
      const options = Array.isArray(field.options) ? field.options : []
      options.forEach((option, optionIndex) => {
        const mark = chosen.has(option.value) ? '✅ ' : ''
        rows.push([{
          text: mark + clip(option.label || option.value, 55),
          callback_data: 'f:' + short + ':' + index + ':m:' + optionIndex,
        }])
      })
      rows.push([{ text: '✔ Готово', callback_data: 'f:' + short + ':' + index + ':d' }])
      return
    }
    if (Array.isArray(field.options) && field.options.length > 0) {
      const chosen = answers && answers[field.key]
      field.options.forEach((option, optionIndex) => {
        const mark = chosen === option.value ? '✅ ' : ''
        rows.push([{
          text: mark + clip(option.label || option.value, 55),
          callback_data: 'f:' + short + ':' + index + ':o:' + optionIndex,
        }])
      })
    }
  })
  rows.push([{ text: '✖ Отменить', callback_data: 'f:' + short + ':x' }])
  return rows
}

export function isFormReady(form, answers = {}) {
  for (const field of form && Array.isArray(form.fields) ? form.fields : []) {
    if (!field || field.hidden) continue
    if (field.required === false) continue
    const value = answers[field.key]
    if (value === undefined || value === null) return false
    if (Array.isArray(value) && value.length === 0) return false
  }
  return true
}

/** Разбор текстового ответа: одно поле — весь текст, несколько — `ключ: значение`. */
export function parseFormText(form, text, answers = {}) {
  const fields = (form && Array.isArray(form.fields) ? form.fields : [])
    .filter((field) => field && !field.hidden && field.type !== 'boolean'
      && !(Array.isArray(field.options) && field.options.length > 0)
      && field.type !== 'multiselect' && !Object.prototype.hasOwnProperty.call(answers, field.key))
  const value = String(text == null ? '' : text).trim()
  if (fields.length === 0 || value === '') return null
  if (fields.length === 1) return { [fields[0].key]: value }
  const required = fields.filter((field) => field.required !== false)
  if (required.length === 1) return { [required[0].key]: value }
  const result = {}
  for (const line of value.split(/\r?\n/)) {
    const match = /^\s*([^:=]+)\s*[:=]\s*(.*)$/.exec(line)
    if (!match) continue
    const key = match[1].trim()
    const field = fields.find((item) => item.key === key || (item.title && item.title === key))
    if (field) result[field.key] = match[2].trim()
  }
  return Object.keys(result).length > 0 ? result : null
}

export function readProjects(configDir) {
  const file = path.join(configDir, 'projects.json')
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function stateFile(configDir) {
  return path.join(configDir, 'telegram-bridge.json')
}

export function readState(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyState()
    return {
      version: 1,
      seq: Number.isInteger(raw.seq) ? raw.seq : 0,
      offsets: raw.offsets && typeof raw.offsets === 'object' ? raw.offsets : {},
      permissions: raw.permissions && typeof raw.permissions === 'object' ? raw.permissions : {},
      forms: raw.forms && typeof raw.forms === 'object' ? raw.forms : {},
      texts: raw.texts && typeof raw.texts === 'object' ? raw.texts : {},
    }
  } catch {
    return emptyState()
  }
}

export function emptyState() {
  return { version: 1, seq: 0, offsets: {}, permissions: {}, forms: {}, texts: {} }
}

export function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = file + '.tmp'
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2) + '\n')
  fs.renameSync(temporary, file)
}

export function trace(line, configDir) {
  try {
    fs.appendFileSync(
      path.join(configDir, 'telegram-bridge.log'),
      new Date().toISOString() + ' [tg] ' + line + '\n',
    )
  } catch {
    // журнал не должен ломать мост
  }
}
