#!/usr/bin/env node
// Скиллы ролей из веб-API → глобальный каталог скиллов OpenCode.
//
// Источник — тот же адрес и токен, что у реестра проектов:
//   GET /api/presets          — манифест: ревизия и список живых ролей;
//   GET /api/presets/{code}   — документ роли: skills[] с title/description/sections.
//
// Приёмник — `<config>/skills/<code>/SKILL.md`, его OpenCode читает как глобальный
// источник скиллов (ID скилла — имя каталога). Формат `SKILL.md` тот же, что у DSH:
// рендер берётся из `plugins/presets.mjs`, второй копии нет.
//
// Из того же документа роли собирается `<config>/agents/<code>.md`: `description`,
// `mode`, `steps`, `permissions` и тело `prompt`. Веб — источник правды, файл агента —
// его копия: недостающий создаётся, изменённый перезаписывается.
//
// Правила записи:
//   • пустой манифест (нет ролей) ничего не стирает;
//   • удаляются только скиллы, которые разложил этот инструмент, и только если файл
//     не правили руками (hash совпал) — список ведётся в `.opencode-skills.json`;
//   • чужие каталоги в `skills/` не трогаются;
//   • один ID скилла живёт один раз: если роли дают разные тела, побеждает первая
//     роль манифеста, а расхождение печатается в `conflicts`;
//   • пока ревизия манифеста та же и все разложенные файлы на месте, документы ролей
//     не перечитываются.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { renderSkillMarkdown } from '../plugins/presets.mjs'

// Код роли и код скилла становятся именами каталогов: слаг проверяется до записи,
// `..` или `a/b` из сети не уведут запись за пределы каталога скиллов.
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/
const REQUEST_TIMEOUT_MS = 10000

/** Файл учёта: какие скиллы разложил инструмент и с каким содержимым. */
export const SKILLS_MANIFEST = '.opencode-skills.json'
export const MANIFEST_VERSION = 3

function errorText(error) {
  return error && error.message ? error.message : String(error)
}

function stripTrailingSlash(value) {
  return String(value == null ? '' : value).trim().replace(/\/+$/, '')
}

/**
 * База API из адреса ручки реестра: `registry.apiUrl` — это
 * `http://localhost:8096/api/registry`, а пресетам нужен `http://localhost:8096`.
 * Путь отрезаем разбором URL, а не склейкой строк: хвостовые слэши и подкаталог
 * стенда не должны давать двойной `/api`.
 */
export function presetsApiBase(url) {
  let target
  try {
    target = new URL(String(url == null ? '' : url))
  } catch {
    return ''
  }
  const pathname = target.pathname.replace(/\/+$/, '')
    .replace(/\/api\/registry$/, '')
    .replace(/\/api$/, '')
  return target.origin + pathname
}

function digest(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex')
}

// Запрос JSON с таймаутом: ошибки не бросаются, а возвращаются — у вызывающего
// один путь обработки.
function makeRequest(fetchImpl, token, timeoutMs) {
  return async function request(url) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const headers = { Accept: 'application/json' }
      if (token) headers['X-Registry-Token'] = token
      const response = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal })
      const status = response && Number.isInteger(response.status) ? response.status : 0
      let text = ''
      try {
        text = await response.text()
      } catch (error) {
        text = ''
      }
      if (status === 401) return { ok: false, error: 'токен реестра не принят' }
      if (status !== 200) {
        let detail = ''
        try {
          const parsed = JSON.parse(text)
          if (parsed && typeof parsed.detail === 'string') detail = parsed.detail
        } catch (error) {
          detail = ''
        }
        return { ok: false, error: url + ' ответил кодом ' + status + (detail ? ' — ' + detail : '') }
      }
      try {
        return { ok: true, body: JSON.parse(text) }
      } catch (error) {
        return { ok: false, error: 'ответ не JSON: ' + url }
      }
    } catch (error) {
      const message = error && error.name === 'AbortError'
        ? 'таймаут ответа'
        : (error && error.message ? error.message : String(error))
      return { ok: false, error: url + ': ' + message }
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * Свести документы ролей к одному списку скиллов.
 *
 * `documents` — массив документов в порядке манифеста. Один код скилла попадает
 * в план один раз; если роли дали разное тело, остаётся первая и это видно в
 * `conflicts` — молча подменять текст одной роли текстом другой нельзя.
 */
export function planSkills(documents) {
  const result = { ok: false, skills: [], conflicts: [], error: null }
  if (!Array.isArray(documents)) {
    result.error = 'документы ролей: нужен массив'
    return result
  }
  const byCode = new Map()
  try {
    for (let index = 0; index < documents.length; index += 1) {
      const doc = documents[index]
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        result.error = 'роль #' + (index + 1) + ': документ должен быть объектом'
        return result
      }
      const roleCode = typeof doc.code === 'string' ? doc.code.trim() : ''
      if (!SLUG_RE.test(roleCode)) {
        result.error = 'роль #' + (index + 1) + ': код роли должен быть слагом — ' + JSON.stringify(doc.code)
        return result
      }
      if (!Array.isArray(doc.skills)) {
        result.error = 'роль ' + roleCode + ': skills должен быть массивом'
        return result
      }
      for (const skill of doc.skills) {
        if (!skill || typeof skill !== 'object' || Array.isArray(skill)) {
          result.error = 'роль ' + roleCode + ': скилл должен быть объектом'
          return result
        }
        const code = typeof skill.code === 'string' ? skill.code.trim() : ''
        if (!SLUG_RE.test(code)) {
          result.error = 'роль ' + roleCode + ': код скилла должен быть слагом — ' + JSON.stringify(skill.code)
          return result
        }
        const text = renderSkillMarkdown(skill)
        const known = byCode.get(code)
        if (!known) {
          byCode.set(code, { code, text, roles: [roleCode] })
        } else if (known.text !== text) {
          const conflict = result.conflicts.find((item) => item.code === code)
          if (conflict) {
            if (!conflict.roles.includes(roleCode)) conflict.roles.push(roleCode)
          } else {
            result.conflicts.push({ code, roles: [known.roles[0], roleCode] })
          }
        } else if (!known.roles.includes(roleCode)) {
          known.roles.push(roleCode)
        }
      }
    }
  } catch (error) {
    result.error = 'сборка скиллов: ' + errorText(error)
    return result
  }
  result.skills = [...byCode.values()].sort((left, right) => left.code.localeCompare(right.code))
  result.ok = true
  return result
}

function readManifest(file) {
  const empty = { version: 0, revision: null, skills: {}, agents: {} }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty
    const skills = {}
    if (raw.skills && typeof raw.skills === 'object' && !Array.isArray(raw.skills)) {
      for (const [code, value] of Object.entries(raw.skills)) {
        if (typeof code !== 'string' || !SLUG_RE.test(code)) continue
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        if (typeof value.hash !== 'string') continue
        skills[code] = {
          hash: value.hash,
          roles: Array.isArray(value.roles) ? value.roles.filter((role) => typeof role === 'string') : [],
        }
      }
    }
    const agents = {}
    if (raw.agents && typeof raw.agents === 'object' && !Array.isArray(raw.agents)) {
      for (const [code, hash] of Object.entries(raw.agents)) {
        if (typeof code !== 'string' || !SLUG_RE.test(code)) continue
        if (typeof hash === 'string') agents[code] = hash
      }
    }
    return {
      version: Number.isInteger(raw.version) ? raw.version : 1,
      revision: typeof raw.revision === 'string' ? raw.revision : null,
      skills,
      agents,
    }
  } catch (error) {
    return empty
  }
}

function writeManifest(file, document) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = file + '.tmp'
  fs.writeFileSync(temporary, JSON.stringify(document, null, 2) + '\n')
  fs.renameSync(temporary, file)
}

// YAML-скаляр для frontmatter агента: описание — одна строка, а `:`/`#` и
// спецсимвол в начале без кавычек прочитались бы иначе.
function yamlScalar(text) {
  const value = String(text == null ? '' : text).replace(/[ \t]*\n[ \t]*/g, ' ').trim()
  if (value === '') return '""'
  const needsQuote = /[:#]/.test(value) ||
    /^[-?:,[\]{}!&*|>'"%@`]/.test(value) ||
    /^\s|\s$/.test(value)
  if (!needsQuote) return value
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

// Режимы и пределы агента — те же, что у валидаторов `app/api/roles.py`.
const AGENT_MODES = new Set(['primary', 'subagent', 'all'])
const AGENT_STEPS_MIN = 1
const AGENT_STEPS_MAX = 1000
const AGENT_EFFECTS = new Set(['allow', 'deny'])

/**
 * Собрать `<config>/agents/<code>.md` из документа роли.
 *
 * Файл агента — копия строки роли: `description`, `mode`, `steps` и `permissions`
 * уходят в frontmatter, тело промта — после него. Веб — источник правды, поэтому
 * ручная правка файла перезаписывается на следующем тике.
 *
 * Возвращает `{text}` или `{error}`: документ с неверным полем отвергается целиком,
 * до записи, чтобы не оставить половину агента.
 */
export function renderAgentMarkdown(doc) {
  const code = doc && typeof doc.code === 'string' ? doc.code.trim() : ''
  if (!SLUG_RE.test(code)) return { error: 'код роли не слаг: ' + JSON.stringify(doc && doc.code) }
  const description = typeof doc.description === 'string' ? doc.description : ''
  const prompt = typeof doc.prompt === 'string' ? doc.prompt.trim() : ''
  const mode = typeof doc.mode === 'string' ? doc.mode.trim() : 'subagent'
  if (!AGENT_MODES.has(mode)) return { error: 'роль ' + code + ': режим агента — ' + JSON.stringify(mode) }
  const steps = doc.steps
  if (!Number.isInteger(steps) || steps < AGENT_STEPS_MIN || steps > AGENT_STEPS_MAX) {
    return { error: 'роль ' + code + ': шагов должно быть целое число 1–' + AGENT_STEPS_MAX }
  }
  const permissions = doc.permissions == null ? [] : doc.permissions
  if (!Array.isArray(permissions)) return { error: 'роль ' + code + ': права агента — не массив' }
  const rules = []
  for (const rule of permissions) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      return { error: 'роль ' + code + ': право агента — не объект' }
    }
    const action = typeof rule.action === 'string' ? rule.action.trim() : ''
    if (!SLUG_RE.test(action)) return { error: 'роль ' + code + ': действие права не слаг' }
    const resource = typeof rule.resource === 'string' ? rule.resource.trim() : ''
    if (resource === '') return { error: 'роль ' + code + ': у права нет ресурса' }
    const effect = typeof rule.effect === 'string' ? rule.effect.trim() : ''
    if (!AGENT_EFFECTS.has(effect)) return { error: 'роль ' + code + ': эффект права — ' + JSON.stringify(effect) }
    rules.push({ action, resource, effect })
  }

  const lines = [
    '---',
    'description: ' + yamlScalar(description),
    'mode: ' + mode,
    'steps: ' + steps,
  ]
  if (rules.length === 0) {
    lines.push('permissions: []')
  } else {
    lines.push('permissions:')
    for (const rule of rules) {
      lines.push('  - action: ' + rule.action)
      lines.push('    resource: ' + yamlScalar(rule.resource))
      lines.push('    effect: ' + rule.effect)
    }
  }
  lines.push('---')
  const text = lines.join('\n') + '\n' + (prompt === '' ? '' : '\n' + prompt + '\n')
  return { text }
}

function skillFile(target, code) {
  return path.join(target, code, 'SKILL.md')
}

function readSkill(target, code) {
  try {
    return fs.readFileSync(skillFile(target, code), 'utf8')
  } catch (error) {
    return null
  }
}

// Все разложенные нами файлы на месте и не правились руками — можно не перечитывать
// документы ролей, пока ревизия манифеста та же.
function deployedIntact(target, manifest) {
  for (const [code, entry] of Object.entries(manifest.skills)) {
    const text = readSkill(target, code)
    if (text === null || digest(text) !== entry.hash) return false
  }
  return true
}

// Описания агентов тоже часть разложенного: если файл правили руками, полный
// цикл перечитает документы и снова сведёт описание с вебом. `live` — коды ролей
// из текущего манифеста: манифест без агентских хешей (например, прошлый тик был
// `--no-presets`) не значит «всё на месте», живому коду нужен свой хеш и файл.
function agentsIntact(agentsTarget, manifest, live) {
  if (!agentsTarget) return true
  const agents = manifest.agents && typeof manifest.agents === 'object' ? manifest.agents : null
  if (!agents) return false
  for (const code of live) {
    if (!Object.prototype.hasOwnProperty.call(agents, code)) return false
  }
  for (const [code, hash] of Object.entries(agents)) {
    try {
      if (digest(fs.readFileSync(path.join(agentsTarget, code + '.md'), 'utf8')) !== hash) return false
    } catch (error) {
      return false
    }
  }
  return true
}

/**
 * Один цикл синхронизации скиллов.
 *
 * `options`: `{apiUrl, token, target, manifest, fetchImpl, timeoutMs, dryRun, force}`.
 * `apiUrl` — адрес ручки реестра или база API: `/api/registry`, `/api` и слэши
 * отрезаются. Возвращает `{ok, revision, target, skills, written, updated, unchanged,
 * removed, kept, conflicts, skipped, error}`; исключений не бросает и не трогает
 * `target`, пока не собран весь план.
 */
export async function syncSkills(options = {}) {
  const result = {
    ok: false,
    revision: null,
    target: options.target || null,
    manifest: options.manifest || null,
    dryRun: Boolean(options.dryRun),
    skipped: false,
    skills: [],
    written: 0,
    updated: 0,
    unchanged: 0,
    removed: [],
    kept: [],
    conflicts: [],
    agents: { target: options.agentsTarget || null, created: 0, updated: 0, unchanged: 0, missing: [], skipped: [] },
    error: null,
  }
  try {
    const base = presetsApiBase(options.apiUrl)
    if (!base) {
      result.error = 'адрес API не разобран: ' + String(options.apiUrl == null ? '' : options.apiUrl)
      return result
    }
    const target = options.target
    if (!target) {
      result.error = 'не задан каталог скиллов (target)'
      return result
    }
    const manifestFile = options.manifest || path.join(target, SKILLS_MANIFEST)
    result.manifest = manifestFile
    const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch
    if (typeof fetchImpl !== 'function') {
      result.error = 'нет fetch: сетевой запрос сделать нечем'
      return result
    }
    const token = typeof options.token === 'string' ? options.token : ''
    const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : REQUEST_TIMEOUT_MS
    const request = makeRequest(fetchImpl, token, timeoutMs)
    const previous = readManifest(manifestFile)

    // 1. Манифест. Ревизию отдаёт сервер: сравниваем строки, ничего не считаем.
    const manifest = await request(base + '/api/presets')
    if (!manifest.ok) {
      result.error = 'скиллы из веба: ' + manifest.error
      return result
    }
    const doc = manifest.body
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      result.error = 'скиллы из веба: манифест — не объект'
      return result
    }
    const revision = typeof doc.revision === 'string' ? doc.revision.trim() : ''
    if (revision === '') {
      result.error = 'скиллы из веба: в манифесте нет ревизии'
      return result
    }
    if (!Array.isArray(doc.roles)) {
      result.error = 'скиллы из веба: в манифесте нет списка ролей'
      return result
    }
    result.revision = revision
    const live = []
    for (const entry of doc.roles) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        result.error = 'скиллы из веба: роль в манифесте — не объект'
        return result
      }
      const code = typeof entry.code === 'string' ? entry.code.trim() : ''
      if (!SLUG_RE.test(code)) {
        result.error = 'скиллы из веба: код роли не слаг — ' + JSON.stringify(entry.code)
        return result
      }
      live.push(code)
    }

    // 2. Пустой манифест — допустим, но раскладка не запускается: пустая база не
    // стирает скиллы, разложенные раньше.
    if (live.length === 0) {
      result.ok = true
      result.skipped = true
      return result
    }

    // 3. Тот же манифест и всё на месте — работы нет. Самый частый тик.
    if (!options.force && previous.version === MANIFEST_VERSION && previous.revision === revision
      && deployedIntact(target, previous) && agentsIntact(result.agents.target, previous, live)) {
      result.ok = true
      result.skills = Object.keys(previous.skills).sort()
      result.unchanged = result.skills.length
      result.agents.unchanged = Object.keys(previous.agents || {}).length
      return result
    }

    // 4. Документы ролей: все, порядок манифеста задаёт победителя при расхождении.
    const documents = []
    for (const code of live) {
      const answer = await request(base + '/api/presets/' + encodeURIComponent(code))
      if (!answer.ok) {
        result.error = 'скиллы из веба: роль ' + code + ': ' + answer.error
        return result
      }
      const roleDoc = answer.body
      if (!roleDoc || typeof roleDoc !== 'object' || Array.isArray(roleDoc)) {
        result.error = 'скиллы из веба: роль ' + code + ': документ — не объект'
        return result
      }
      if (typeof roleDoc.code !== 'string' || roleDoc.code.trim() !== code) {
        result.error = 'скиллы из веба: роль ' + code + ': документ про другую роль'
        return result
      }
      documents.push(roleDoc)
    }

    // 5. План целиком до записи на диск: половина скиллов и ошибка в последнем —
    // худший результат, чем отсутствие обновления.
    const planned = planSkills(documents)
    if (!planned.ok) {
      result.error = 'скиллы из веба: ' + planned.error
      return result
    }
    result.conflicts = planned.conflicts
    const next = new Map(planned.skills.map((skill) => [skill.code, skill]))
    result.skills = planned.skills.map((skill) => skill.code)

    // 5b. Агенты: из документа роли собираем `<config>/agents/<code>.md` целиком —
    // описание, режим, шаги, права и тело промта. Файла нет — создаём; отличается —
    // перезаписываем: веб теперь источник правды, конфиг OpenCode — его копия.
    const agentWrites = []
    const agentTexts = new Map()
    if (result.agents.target) {
      for (const doc of documents) {
        const code = doc.code.trim()
        const planned = renderAgentMarkdown(doc)
        if (planned.error) {
          result.error = 'агенты: ' + planned.error
          return result
        }
        const file = path.join(result.agents.target, code + '.md')
        let current = null
        try {
          current = fs.readFileSync(file, 'utf8')
        } catch (error) {
          current = null
        }
        agentTexts.set(code, planned.text)
        if (current === planned.text) {
          result.agents.unchanged += 1
          continue
        }
        if (current === null) result.agents.created += 1
        else result.agents.updated += 1
        agentWrites.push({ file, text: planned.text })
      }
    }

    // 6. Что изменилось и что удаляется. Удаляем только своё и только нетронутое.
    const writes = []
    for (const skill of planned.skills) {
      const current = readSkill(target, skill.code)
      if (current === skill.text) {
        result.unchanged += 1
      } else {
        if (current === null) result.written += 1
        else result.updated += 1
        writes.push(skill)
      }
    }
    const removals = []
    const kept = []
    for (const code of Object.keys(previous.skills)) {
      if (next.has(code)) continue
      const current = readSkill(target, code)
      if (current !== null && digest(current) === previous.skills[code].hash) removals.push(code)
      else if (current !== null) kept.push(code)
    }
    result.removed = removals.slice().sort()
    result.kept = kept.slice().sort()

    if (options.dryRun) {
      result.ok = true
      return result
    }

    // 7. Запись. Сначала файлы, затем удаление, затем манифест: манифест — обещание,
    // что перечисленное на диске уже лежит.
    for (const skill of writes) {
      const dir = path.join(target, skill.code)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'SKILL.md'), skill.text)
    }
    for (const write of agentWrites) {
      fs.mkdirSync(path.dirname(write.file), { recursive: true })
      fs.writeFileSync(write.file, write.text)
    }
    for (const code of removals) {
      fs.rmSync(path.join(target, code), { recursive: true, force: true })
    }
    const document = { version: MANIFEST_VERSION, revision, skills: {}, agents: {} }
    for (const skill of planned.skills) {
      document.skills[skill.code] = { hash: digest(skill.text), roles: skill.roles }
    }
    for (const [code, text] of agentTexts) {
      document.agents[code] = digest(text)
    }
    writeManifest(manifestFile, document)

    result.ok = true
    return result
  } catch (error) {
    result.error = 'скиллы из веба: ' + errorText(error)
    return result
  }
}
