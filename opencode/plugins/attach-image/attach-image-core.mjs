// attach_image — картинка в комментарии GitHub вместо пути на диске.
//
// Роли показывают скриншоты: дизайнер — макет, тестировщик — состояние проверки.
// MCP-сервер GitHub вложений не умеет, поэтому путь к PNG оставался текстом.
// Этот модуль загружает локальную картинку в user-attachments GitHub и
// возвращает ровно одну markdown-строку `![alt](https://github.com/user-attachments/assets/<uuid>)`,
// которую роль вставляет в тело комментария.
//
// Логика повторяет `plugins/attach-image.mjs` DSH, но без cordis: здесь только
// чистые функции, а регистрацию инструмента в OpenCode делает
// `opencode/plugin/attach-image.js`. Так ядро проверяется тестами без сервера и
// без пакета `@opencode/plugin`.
//
// Токен ищется в уже существующих источниках OpenCode:
//   1. `<config>/github.env` — тот же файл, что у MCP-сервера GitHub;
//   2. окружение (`GITHUB_PERSONAL_ACCESS_TOKEN`, `GITHUB_TOKEN`, `GH_TOKEN`);
//   3. `<DSH_HOME>/mcp/github-mcp-server/token` — как у DSH.
// В результат токен не попадает.
//
// Репозиторий определяется по рабочей области вызывающей сессии: сначала
// `git remote get-url origin`, затем `<config>/projects.json` (workspace,
// humanClone и `<workspace>-worktrees`). Это покрывает и обычные клоны, и
// worktree OpenCode, и клоны в домашних каталогах.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024

const MIME_BY_EXTENSION = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
])

const repositoryIdCache = new Map()

export function defaultConfigDir() {
  if (process.env.OPENCODE_CONFIG_DIR) return path.resolve(process.env.OPENCODE_CONFIG_DIR)
  return path.join(os.homedir(), '.config', 'opencode')
}

function messageOf(error) {
  return error && error.message ? error.message : String(error)
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// Журнал рядом с конфигом. Сбой журнала не должен ломать загрузку.
export function trace(line, configDir = defaultConfigDir()) {
  try {
    fs.appendFileSync(
      path.join(configDir, 'attach-image.log'),
      new Date().toISOString() + ' [attach-image] ' + line + '\n',
    )
  } catch {
    // журналирование — удобство, а не условие работы
  }
}

export function mimeForFile(file) {
  return MIME_BY_EXTENSION.get(path.extname(String(file == null ? '' : file)).toLowerCase()) || null
}

export function userAttachmentsUrl(name, mime, repositoryId) {
  return 'https://uploads.github.com/user-attachments/assets'
    + '?name=' + encodeURIComponent(String(name))
    + '&content_type=' + encodeURIComponent(String(mime))
    + '&repository_id=' + encodeURIComponent(String(repositoryId))
}

export function markdownFor(alt, url) {
  return '![' + String(alt) + '](' + String(url) + ')'
}

export function defaultAlt(file) {
  const full = String(file == null ? '' : file)
  return path.basename(full, path.extname(full))
}

export function resolveImagePath(input, cwd) {
  const value = String(input == null ? '' : input).trim()
  if (!value) throw new Error('attach_image: не задан путь к картинке (path)')
  return path.isAbsolute(value)
    ? path.normalize(value)
    : path.resolve(String(cwd == null ? '' : cwd) || process.cwd(), value)
}

/** Локальная проверка до сети: расширение, файл, размер. */
export function inspectImageFile(file) {
  const full = String(file == null ? '' : file)
  const mime = mimeForFile(full)
  if (mime === null) {
    throw new Error('attach_image: не картинка — принимаются .png, .jpg и .jpeg: ' + full)
  }
  let stat
  try {
    stat = fs.statSync(full)
  } catch {
    throw new Error('attach_image: файла нет: ' + full)
  }
  if (!stat.isFile()) {
    throw new Error('attach_image: это не обычный файл (каталог?): ' + full)
  }
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error('attach_image: файл больше 8 МиБ (' + stat.size + ' байт): ' + full)
  }
  return { file: full, name: path.basename(full), mime, size: stat.size, data: fs.readFileSync(full) }
}

function unquote(value) {
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'")))) {
    return value.slice(1, -1)
  }
  return value
}

/** Токен из `github.env`: KEY=VALUE, как его читает MCP-сервер GitHub. */
export function tokenFromEnvFile(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const equals = trimmed.indexOf('=')
    if (equals <= 0) continue
    const key = trimmed.slice(0, equals).trim()
    if (!/(^|_)TOKEN$/i.test(key) && key !== 'GITHUB_PERSONAL_ACCESS_TOKEN') continue
    const value = unquote(trimmed.slice(equals + 1).trim())
    if (value !== '') return { token: value, source: file + ' (' + key + ')' }
  }
  return null
}

/** Токен по старшинству: github.env, окружение, файл токена DSH. */
export function readToken(options = {}) {
  const configDir = options.configDir || defaultConfigDir()
  const dshHome = options.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const env = options.env || process.env

  const fromFile = tokenFromEnvFile(path.join(configDir, 'github.env'))
  if (fromFile) return fromFile

  for (const key of ['GITHUB_PERSONAL_ACCESS_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN']) {
    const value = env[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return { token: value.trim(), source: 'окружение ' + key }
    }
  }

  const dshFile = path.join(dshHome, 'mcp', 'github-mcp-server', 'token')
  try {
    const token = fs.readFileSync(dshFile, 'utf8').trim()
    if (token !== '') return { token, source: dshFile }
  } catch {
    // ниже — общий отказ с перечнем мест
  }
  throw new Error(
    'attach_image: нет токена GitHub — проверь ' + path.join(configDir, 'github.env')
    + ', окружение GITHUB_TOKEN или файл ' + dshFile,
  )
}

/** Один вид ссылки на репозиторий: https, git@ и слаг → `owner/repo`. */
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

function normalizePath(value) {
  return String(value).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

/** Проект из `<config>/projects.json` по рабочей области или её worktree. */
export function repoFromRegistry(configDir, cwd) {
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(path.join(configDir, 'projects.json'), 'utf8'))
  } catch {
    return null
  }
  const target = normalizePath(cwd)
  for (const project of raw.projects || []) {
    for (const dept of project.departments || []) {
      if (dept.kind !== 'development') continue
      if (dept.enabled === false) continue
      const repo = typeof dept.repo === 'string' ? dept.repo.trim() : ''
      if (!repo) continue
      const roots = [dept.workspace, dept.humanClone, dept.directory]
        .filter((root) => typeof root === 'string' && root.trim() !== '')
      for (const root of roots) {
        const base = normalizePath(root)
        if (target === base || target.startsWith(base + '\\') || target.startsWith(base + '-worktrees\\')) {
          return repo
        }
      }
    }
  }
  return null
}

export function repoForWorkspace(cwd, options = {}) {
  const configDir = options.configDir || defaultConfigDir()
  const repoOf = options.repoOf || repoOfDirectory
  const remote = repoOf(cwd)
  if (remote) return normalizeRepo(remote)
  const fallback = repoFromRegistry(configDir, cwd)
  if (fallback) return normalizeRepo(fallback)
  throw new Error('attach_image: рабочая область «' + String(cwd == null ? '' : cwd)
    + '» не найдена ни по git remote, ни в ' + path.join(configDir, 'projects.json')
    + ' — картинке некуда приложиться')
}

/** Сеть одним местом: возвращает `{status, body}`. Подменяется в тестах. */
export async function httpRequest(spec) {
  const headers = Object.assign({ 'User-Agent': 'opencode-attach-image' }, spec.headers || {})
  const response = await fetch(String(spec.url), {
    method: spec.method || 'GET',
    headers,
    body: spec.body === undefined || spec.body === null ? undefined : spec.body,
  })
  const body = await response.text()
  return { status: response.status, body }
}

export function uploadFailure(status, file) {
  const hint = 'впиши путь в текст комментария и скажи, что картинка не приложилась'
  if (status === 422) return 'attach_image: GitHub ответил 422 — этот файл не картинка и не видео; ' + hint + ': ' + file
  if (status === 404) return 'attach_image: GitHub ответил 404 — у токена нет push-права на репозиторий; ' + hint + ': ' + file
  if (status === 401 || status === 403) return 'attach_image: GitHub ответил ' + status + ' — токен не принят; ' + hint + ': ' + file
  return 'attach_image: GitHub ответил ' + status + ' при загрузке картинки; ' + hint + ': ' + file
}

export async function repositoryIdFor(repo, request, token, cache) {
  const key = String(repo).toLowerCase()
  if (cache.has(key)) return cache.get(key)
  const response = await request({
    method: 'GET',
    url: 'https://api.github.com/repos/' + repo,
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  })
  if (response.status !== 200) {
    throw new Error('attach_image: GitHub не отдал id репозитория ' + repo + ' — ответ ' + response.status)
  }
  const row = parseJson(response.body)
  const id = row ? Number(row.id) : NaN
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error('attach_image: в ответе GitHub нет id репозитория ' + repo)
  }
  cache.set(key, id)
  return id
}

export async function uploadImage({ name, mime, data, repositoryId, token, request }) {
  const response = await request({
    method: 'POST',
    url: userAttachmentsUrl(name, mime, repositoryId),
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/json',
      'Content-Type': mime,
    },
    body: data,
  })
  if (response.status !== 201) throw new Error(uploadFailure(response.status, name))
  const row = parseJson(response.body)
  const asset = row && typeof row.url === 'string' ? row.url : ''
  if (!asset) {
    throw new Error('attach_image: GitHub принял файл (201), но не вернул url — впиши путь'
      + ' в текст комментария и скажи, что картинка не приложилась: ' + name)
  }
  return asset
}

/**
 * Оркестратор: локальные проверки → проект по cwd → токен → id репозитория →
 * загрузка. `deps` подставляется тестами (`request`, `token`, `repo`, `repoOf`,
 * `cache`, `configDir`, `dshHome`, `env`).
 */
export async function attachImage(args, deps = {}) {
  const cwd = String(deps.cwd == null ? '' : deps.cwd).trim()
  if (!cwd) {
    throw new Error('attach_image: не удалось определить рабочую область вызывающей сессии (нет cwd)')
  }
  const configDir = deps.configDir || defaultConfigDir()
  const image = inspectImageFile(resolveImagePath(args && args.path, cwd))
  const repo = deps.repo || repoForWorkspace(cwd, { configDir, repoOf: deps.repoOf })
  const alt = String(args && args.alt != null ? args.alt : '').trim() || defaultAlt(image.file)
  const token = deps.token !== undefined
    ? deps.token
    : readToken({ configDir, dshHome: deps.dshHome, env: deps.env }).token
  const request = deps.request || httpRequest
  const cache = deps.cache || repositoryIdCache

  const repositoryId = await repositoryIdFor(repo, request, token, cache)
  const url = await uploadImage({
    name: image.name,
    mime: image.mime,
    data: image.data,
    repositoryId,
    token,
    request,
  })
  trace('attached ' + image.file + ' → ' + url, configDir)
  return markdownFor(alt, url)
}

export { messageOf }
