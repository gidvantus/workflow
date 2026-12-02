// Telegram-мост OpenCode: удалённые разрешения и ответы на вопросы агента.
//
// Слушает события OpenCode:
//   • `permission.asked` — агент просит разрешение (shell, edit, …);
//   • `form.created` — агент задаёт вопрос формой (`question`).
// Отправляет сообщение в чат проекта из `<config>/projects.json`
// (`departments[development].telegram.token/chatId`) с кнопками и принимает
// ответ обратно: `permission.reply` или `POST /api/session/{id}/form/{id}/reply`.
//
// Почему один бот на токен: Telegram отдаёт `getUpdates` только одному
// потребителю. Если на этом же боте ещё работает DSH-мост, его надо выключить.
//
// Плагин лежит в `<config>/plugins/telegram-bridge/` и подхватывается OpenCode
// как глобальный. Сеть — только api.telegram.org и локальный сервис OpenCode;
// токен в state-файл не пишется.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Plugin } from '@opencode/plugin'
import * as core from './telegram-core.mjs'

function configDir() {
  if (process.env.OPENCODE_CONFIG_DIR) return path.resolve(process.env.OPENCODE_CONFIG_DIR)
  return path.join(os.homedir(), '.config', 'opencode')
}

const CONFIG_DIR = configDir()
const STATE_FILE = core.stateFile(CONFIG_DIR)
const POLL_TIMEOUT_MS = 35 * 1000
const EDIT_LIMIT = 3500

function errorText(error) {
  return error && error.message ? error.message : String(error)
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) { resolve(); return }
    const timer = setTimeout(resolve, ms)
    if (signal) signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}

async function tgCall(bot, method, payload, timeoutMs = 15000) {
  const response = await fetch('https://api.telegram.org/bot' + bot.token + '/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload || {}),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  let body = null
  try { body = text ? JSON.parse(text) : null } catch { /* не JSON */ }
  return { ok: response.ok && body !== null && body.ok !== false, status: response.status, body }
}

async function tgSend(bot, chatId, text, keyboard) {
  const payload = {
    chat_id: chatId,
    text: core.clip(text, EDIT_LIMIT),
    disable_web_page_preview: true,
  }
  if (keyboard && keyboard.length > 0) payload.reply_markup = { inline_keyboard: keyboard }
  const response = await tgCall(bot, 'sendMessage', payload)
  if (!response.ok) {
    throw new Error('Telegram sendMessage: ' + (response.body && response.body.description
      ? response.body.description : 'HTTP ' + response.status))
  }
  return response.body.result
}

async function tgEdit(bot, chatId, messageId, text, keyboard) {
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text: core.clip(text, EDIT_LIMIT),
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: keyboard && keyboard.length > 0 ? keyboard : [] },
  }
  const response = await tgCall(bot, 'editMessageText', payload)
  if (!response.ok) {
    const description = response.body && response.body.description ? response.body.description : ''
    if (/message is not modified/i.test(description)) return
    throw new Error('Telegram editMessageText: ' + (description || 'HTTP ' + response.status))
  }
}

async function answerCallback(bot, callbackId, text) {
  try {
    await tgCall(bot, 'answerCallbackQuery', { callback_query_id: callbackId, text: text || undefined })
  } catch {
    // ответ на callback — удобство, не условие
  }
}

function serviceClient() {
  const file = path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!raw || !raw.url || !raw.password) throw new Error('service.json без url/password — ' + file)
  return {
    url: String(raw.url).replace(/\/+$/, ''),
    auth: 'Basic ' + Buffer.from('opencode:' + raw.password).toString('base64'),
  }
}

async function serviceRequest(method, pathname, body) {
  const service = serviceClient()
  const response = await fetch(service.url + pathname, {
    method,
    headers: {
      authorization: service.auth,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(method + ' ' + pathname + ': HTTP ' + response.status + ' ' + text.slice(0, 300))
  if (text === '') return null
  try { return JSON.parse(text) } catch { return null }
}

async function sessionOf(ctx, sessionID) {
  const raw = await ctx.session.get({ sessionID })
  return raw && raw.data ? raw.data : raw
}

function cwdOf(session) {
  return (session && session.location && session.location.directory)
    || (session && session.directory)
    || ''
}

function loadBots() {
  try {
    return core.telegramBots(core.readProjects(CONFIG_DIR))
  } catch (error) {
    core.trace('проекты не прочитаны: ' + errorText(error), CONFIG_DIR)
    return []
  }
}

export default Plugin.define({
  id: 'telegram-bridge',
  async setup(ctx) {
    // Плагин глобальный: один экземпляр на процесс, иначе два getUpdates
    // одного токена конфликтуют.
    const globalKey = '__opencodeTelegramBridge'
    if (globalThis[globalKey]) return () => {}
    const loop = new AbortController()
    globalThis[globalKey] = loop

    let bots = loadBots()
    const state = core.readState(STATE_FILE)
    // Токены, у которых getUpdates занят другим потребителем (DSH). Пока так,
    // шлём уведомление без кнопок: нажатие всё равно не дойдёт до OpenCode.
    const conflictBots = new Set()
    const notifyNote = '\n\n⚠️ Кнопки недоступны: Telegram-бота опрашивает DSH. Реши вопрос в OpenCode.'
    const save = () => {
      try { core.writeState(STATE_FILE, state) } catch (error) { core.trace('state не записан: ' + errorText(error), CONFIG_DIR) }
    }
    const botByKey = (key) => bots.find((bot) => bot.key === key)
    const nextShort = () => {
      state.seq += 1
      save()
      return String(state.seq)
    }

    async function locate(sessionID) {
      let session = null
      try { session = await sessionOf(ctx, sessionID) } catch { /* сессия могла исчезнуть */ }
      const hit = core.bridgeForWorkspace(bots, cwdOf(session))
      return { session, hit }
    }

    async function onPermissionAsked(data) {
      const { session, hit } = await locate(data.sessionID)
      if (!hit) {
        core.trace('permission без проекта: ' + data.sessionID, CONFIG_DIR)
        return
      }
      const short = nextShort()
      const notifyOnly = conflictBots.has(hit.bot.key)
      const sent = await tgSend(
        hit.bot,
        hit.project.chatId,
        core.permissionText({ project: hit.project, session, request: data }) + (notifyOnly ? notifyNote : ''),
        notifyOnly ? [] : core.permissionKeyboard(short),
      )
      state.permissions[short] = {
        requestID: data.id,
        sessionID: data.sessionID,
        botKey: hit.bot.key,
        chatId: hit.project.chatId,
        messageId: sent.message_id,
        projectId: hit.project.id,
        action: data.action,
      }
      save()
    }

    async function onPermissionReplied(data) {
      for (const [short, pending] of Object.entries(state.permissions)) {
        if (pending.requestID !== data.requestID || pending.sessionID !== data.sessionID) continue
        const bot = botByKey(pending.botKey)
        const label = data.reply === 'reject' ? '❌ Отклонено'
          : data.reply === 'always' ? '♾ Разрешено всегда' : '✅ Разрешено'
        if (bot) {
          try {
            await tgEdit(bot, pending.chatId, pending.messageId, label + '\n\n' + (pending.action || ''), [])
          } catch { /* сообщение могли удалить */ }
        }
        delete state.permissions[short]
        save()
      }
    }

    function formSnapshot(st) {
      return { title: st.title, fields: st.fields }
    }

    function formView(st) {
      return core.formText({
        project: { title: st.projectTitle },
        session: { title: st.sessionTitle },
        form: formSnapshot(st),
        answers: st.answers,
      })
    }

    async function renderForm(short, st, bot) {
      const keyboard = core.formKeyboard(short, formSnapshot(st), st.answers, st.selected)
      try {
        await tgEdit(bot, st.chatId, st.messageId, formView(st), keyboard)
      } catch (error) {
        core.trace('форма не отредактирована: ' + errorText(error), CONFIG_DIR)
      }
    }

    async function submitForm(short, st, bot) {
      if (!core.isFormReady(formSnapshot(st), st.answers)) return false
      try {
        await serviceRequest(
          'POST',
          '/api/session/' + encodeURIComponent(st.sessionID) + '/form/' + encodeURIComponent(st.formID) + '/reply',
          { answer: st.answers },
        )
      } catch (error) {
        core.trace('ответ формы не отправлен: ' + errorText(error), CONFIG_DIR)
        try {
          await tgSend(bot, st.chatId, 'Не удалось отправить ответ: ' + errorText(error))
        } catch { /* сеть */ }
        return false
      }
      delete state.forms[short]
      save()
      try {
        await tgEdit(bot, st.chatId, st.messageId,
          '✅ Ответ отправлен\n\n' + formView(st), [])
      } catch { /* сообщение могли удалить */ }
      return true
    }

    async function cancelForm(short, st, bot) {
      try {
        await serviceRequest(
          'DELETE',
          '/api/session/' + encodeURIComponent(st.sessionID) + '/form/' + encodeURIComponent(st.formID),
        )
      } catch { /* форма могла закрыться сама */ }
      delete state.forms[short]
      save()
      try { await tgEdit(bot, st.chatId, st.messageId, '✖ Вопрос отменён', []) } catch { /* */ }
    }

    async function onFormCreated(form) {
      const { session, hit } = await locate(form.sessionID)
      if (!hit) {
        core.trace('форма без проекта: ' + form.sessionID, CONFIG_DIR)
        return
      }
      const short = nextShort()
      const st = {
        formID: form.id,
        sessionID: form.sessionID,
        botKey: hit.bot.key,
        chatId: hit.project.chatId,
        messageId: null,
        projectId: hit.project.id,
        projectTitle: hit.project.title,
        sessionTitle: session ? (session.title || session.id) : '',
        title: form.title,
        fields: form.fields,
        answers: {},
        selected: {},
      }
      const sent = await tgSend(
        hit.bot,
        hit.project.chatId,
        formView(st) + (conflictBots.has(hit.bot.key) ? notifyNote : ''),
        conflictBots.has(hit.bot.key) ? [] : core.formKeyboard(short, formSnapshot(st), st.answers, st.selected),
      )
      st.messageId = sent.message_id
      state.forms[short] = st
      save()
    }

    async function onFormSettled(data, cancelled) {
      for (const [short, st] of Object.entries(state.forms)) {
        if (st.formID !== data.id || st.sessionID !== data.sessionID) continue
        const bot = botByKey(st.botKey)
        if (bot) {
          try {
            await tgEdit(bot, st.chatId, st.messageId,
              cancelled ? '✖ Вопрос отменён' : '✅ Ответ отправлен', [])
          } catch { /* сообщение могли удалить */ }
        }
        delete state.forms[short]
        save()
      }
    }

    async function handleCallback(bot, callback) {
      const data = String(callback.data || '')
      const chatId = callback.message && callback.message.chat ? String(callback.message.chat.id) : ''
      const allowed = bot.projects.some((project) => project.chatId === chatId)
      if (!allowed) {
        await answerCallback(bot, callback.id, 'Чат не разрешён')
        return
      }
      if (data.startsWith('p:')) {
        const [, short, action] = data.split(':')
        const pending = state.permissions[short]
        if (!pending) {
          await answerCallback(bot, callback.id, 'Уже неактуально')
          return
        }
        const decision = action === 'a' ? 'always' : action === 'x' ? 'reject' : 'once'
        try {
          await ctx.permission.reply({ sessionID: pending.sessionID, requestID: pending.requestID, decision })
        } catch (error) {
          core.trace('ctx.permission.reply: ' + errorText(error) + ' — пробую HTTP', CONFIG_DIR)
          await serviceRequest(
            'POST',
            '/api/session/' + encodeURIComponent(pending.sessionID)
              + '/permission/' + encodeURIComponent(pending.requestID) + '/reply',
            { decision },
          )
        }
        const label = decision === 'reject' ? '❌ Отклонено'
          : decision === 'always' ? '♾ Разрешено всегда' : '✅ Разрешено'
        delete state.permissions[short]
        save()
        try {
          await tgEdit(bot, pending.chatId, pending.messageId,
            label + '\n\n' + (pending.action || ''), [])
        } catch { /* */ }
        await answerCallback(bot, callback.id, label)
        return
      }

      if (data.startsWith('f:')) {
        const parts = data.split(':')
        const short = parts[1]
        const st = state.forms[short]
        if (!st) {
          await answerCallback(bot, callback.id, 'Вопрос уже закрыт')
          return
        }
        if (parts[2] === 'x') {
          await cancelForm(short, st, bot)
          await answerCallback(bot, callback.id, 'Отменено')
          return
        }
        const index = Number(parts[2])
        const field = (st.fields || [])[index]
        if (!field) {
          await answerCallback(bot, callback.id, 'Поле не найдено')
          return
        }
        const kind = parts[3]
        const options = Array.isArray(field.options) ? field.options : []
        if (kind === 'o') {
          const option = options[Number(parts[4])]
          if (!option) { await answerCallback(bot, callback.id, 'Вариант не найден'); return }
          st.answers[field.key] = option.value
          await answerCallback(bot, callback.id, '✅ ' + core.clip(option.label, 60))
        } else if (kind === '1' || kind === '0') {
          st.answers[field.key] = kind === '1'
          await answerCallback(bot, callback.id, kind === '1' ? '✅ Да' : '❌ Нет')
        } else if (kind === 'm') {
          const option = options[Number(parts[4])]
          if (!option) { await answerCallback(bot, callback.id, 'Вариант не найден'); return }
          const chosen = new Set(Array.isArray(st.selected[field.key]) ? st.selected[field.key] : [])
          if (chosen.has(option.value)) chosen.delete(option.value)
          else chosen.add(option.value)
          st.selected[field.key] = [...chosen]
          save()
          await answerCallback(bot, callback.id, 'Отмечено')
          await renderForm(short, st, bot)
          return
        } else if (kind === 'd') {
          st.answers[field.key] = Array.isArray(st.selected[field.key]) ? st.selected[field.key] : []
          await answerCallback(bot, callback.id, 'Готово')
        } else {
          await answerCallback(bot, callback.id, '')
          return
        }
        save()
        if (!(await submitForm(short, st, bot))) await renderForm(short, st, bot)
      }
    }

    async function handleText(bot, message) {
      const chatId = message.chat && message.chat.id != null ? String(message.chat.id) : ''
      const allowed = bot.projects.some((project) => project.chatId === chatId)
      if (!allowed) return
      const text = String(message.text || '').trim()
      if (text === '/start' || text === '/help') {
        await tgSend(bot, chatId, 'OpenCode на связи. Сюда придут разрешения и вопросы агентов.')
        return
      }
      const replyTo = message.reply_to_message && message.reply_to_message.message_id
      if (!replyTo) return
      const found = Object.entries(state.forms).find(([, st]) =>
        st.chatId === chatId && st.messageId === replyTo)
      if (!found) {
        await tgSend(bot, chatId, 'Это сообщение уже не связано с вопросом.')
        return
      }
      const [short, st] = found
      const parsed = core.parseFormText(formSnapshot(st), text, st.answers)
      if (!parsed) {
        await tgSend(bot, chatId,
          'Не понял ответ. Ответь на сообщение с вопросом: текст, или строки «ключ: значение».')
        return
      }
      Object.assign(st.answers, parsed)
      save()
      if (!(await submitForm(short, st, bot))) await renderForm(short, st, bot)
    }

    async function handleUpdate(bot, update) {
      if (update.callback_query) await handleCallback(bot, update.callback_query)
      else if (update.message) await handleText(bot, update.message)
    }

    async function pollBot(bot) {
      let conflict = false
      while (!loop.signal.aborted) {
        let response
        try {
          const offset = state.offsets[bot.key] || 0
          response = await tgCall(bot, 'getUpdates', {
            offset,
            timeout: 25,
            allowed_updates: ['message', 'callback_query'],
          }, POLL_TIMEOUT_MS)
        } catch (error) {
          if (loop.signal.aborted) break
          core.trace('getUpdates: ' + errorText(error), CONFIG_DIR)
          await sleep(5000, loop.signal)
          continue
        }
        if (!response.ok) {
          const description = response.body && response.body.description ? response.body.description : ''
          if (response.status === 409 && !conflict) {
            conflict = true
            conflictBots.add(bot.key)
            core.trace('getUpdates 409: бот занят другим потребителем (DSH?). Кнопки не будут работать.', CONFIG_DIR)
          }
          await sleep(10000, loop.signal)
          continue
        }
        conflictBots.delete(bot.key)
        if (conflict) {
          conflict = false
          core.trace('getUpdates снова работает', CONFIG_DIR)
        }
        for (const update of response.body.result || []) {
          state.offsets[bot.key] = update.update_id + 1
          try {
            await handleUpdate(bot, update)
          } catch (error) {
            core.trace('update ' + update.update_id + ': ' + errorText(error), CONFIG_DIR)
          }
          save()
        }
      }
    }

    // События OpenCode: разрешения и формы.
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            'permission.asked',
            'permission.replied',
            'form.created',
            'form.replied',
            'form.cancelled',
          ],
          signal: loop.signal,
        })) {
          try {
            if (event.type === 'permission.asked') await onPermissionAsked(event.data)
            else if (event.type === 'permission.replied') await onPermissionReplied(event.data)
            else if (event.type === 'form.created') await onFormCreated(event.data.form)
            else if (event.type === 'form.replied') await onFormSettled(event.data, false)
            else if (event.type === 'form.cancelled') await onFormSettled(event.data, true)
          } catch (error) {
            core.trace(event.type + ': ' + errorText(error), CONFIG_DIR)
          }
        }
      } catch (error) {
        if (!loop.signal.aborted) core.trace('события: ' + errorText(error), CONFIG_DIR)
      }
    })()

    for (const bot of bots) void pollBot(bot)
    core.trace('started: ' + bots.length + ' бот(ов), ' + bots.reduce((sum, bot) => sum + bot.projects.length, 0) + ' проект(ов)', CONFIG_DIR)

    return () => {
      loop.abort()
      delete globalThis[globalKey]
    }
  },
})
