// Проверки переноса attach_image из DSH: путь, mime, токен, проект по
// рабочей области и загрузка на поддельном GitHub. Сети нет.
// Запуск: node opencode/attach-image.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  attachImage,
  inspectImageFile,
  markdownFor,
  mimeForFile,
  normalizeRepo,
  readToken,
  repoFromRegistry,
  repoForWorkspace,
  resolveImagePath,
  tokenFromEnvFile,
  uploadFailure,
} from './plugins/attach-image/attach-image-core.mjs'

function sandbox() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-attach-test-'))
}

test('картинка: расширение, относительный путь и alt по умолчанию', () => {
  assert.equal(mimeForFile('a.PNG'), 'image/png')
  assert.equal(mimeForFile('a.jpeg'), 'image/jpeg')
  assert.equal(mimeForFile('a.gif'), null)
  assert.equal(resolveImagePath('shots/a.png', 'C:\\work'), path.resolve('C:\\work', 'shots/a.png'))
  assert.equal(markdownFor('макет', 'https://x/y.png'), '![макет](https://x/y.png)')
})

test('локальная проверка: файла нет и не картинка — точный отказ', () => {
  const dir = sandbox()
  assert.throws(() => inspectImageFile(path.join(dir, 'nope.png')), /файла нет/)
  assert.throws(() => inspectImageFile(path.join(dir, 'nope.gif')), /не картинка/)
  fs.writeFileSync(path.join(dir, 'shot.png'), Buffer.alloc(10))
  assert.equal(inspectImageFile(path.join(dir, 'shot.png')).size, 10)
})

test('репозиторий: ссылки с хостом, git@ и слаг сводятся к одному виду', () => {
  assert.equal(normalizeRepo('https://github.com/o/r.git'), 'o/r')
  assert.equal(normalizeRepo('git@github.com:o/r.git'), 'o/r')
  assert.equal(normalizeRepo('o/r'), 'o/r')
  assert.equal(normalizeRepo(''), '')
})

test('токен: github.env важнее окружения, DSH — запасной', () => {
  const dir = sandbox()
  assert.equal(readToken({ configDir: dir, env: { GITHUB_TOKEN: 'env' }, dshHome: dir }).token, 'env')

  fs.writeFileSync(path.join(dir, 'github.env'), [
    '# комментарий',
    'GITHUB_PERSONAL_ACCESS_TOKEN="file-token"',
  ].join('\n'))
  const fromFile = readToken({ configDir: dir, env: { GITHUB_TOKEN: 'env' }, dshHome: dir })
  assert.equal(fromFile.token, 'file-token')
  assert.match(fromFile.source, /github\.env/)

  const dsh = sandbox()
  fs.mkdirSync(path.join(dsh, 'mcp', 'github-mcp-server'), { recursive: true })
  fs.writeFileSync(path.join(dsh, 'mcp', 'github-mcp-server', 'token'), 'dsh-token\n')
  assert.equal(readToken({ configDir: sandbox(), env: {}, dshHome: dsh }).token, 'dsh-token')
  assert.equal(tokenFromEnvFile(path.join(sandbox(), 'нет')), null)
})

test('проект: workspace, worktree и git remote', () => {
  const dir = sandbox()
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify({
    projects: [{
      id: 'CRMDormitory',
      departments: [{
        kind: 'development',
        repo: 'gidvantus/factory-dormitory-management',
        workspace: 'D:\\Agents\\DSH\\CRMDormitory',
      }],
    }],
  }))

  assert.equal(repoFromRegistry(dir, 'D:\\Agents\\DSH\\CRMDormitory'),
    'gidvantus/factory-dormitory-management')
  assert.equal(repoFromRegistry(dir, 'D:\\Agents\\DSH\\CRMDormitory-worktrees\\issue-269'),
    'gidvantus/factory-dormitory-management')
  assert.equal(repoFromRegistry(dir, 'D:\\Agents\\DSH\\Other'), null)

  assert.equal(repoForWorkspace('C:\\repo', {
    configDir: dir,
    repoOf: () => 'git@github.com:gidvantus/workflow.git',
  }), 'gidvantus/workflow')
  assert.equal(repoForWorkspace('D:\\Agents\\DSH\\CRMDormitory', {
    configDir: dir,
    repoOf: () => null,
  }), 'gidvantus/factory-dormitory-management')
  assert.throws(() => repoForWorkspace('C:\\nope', { configDir: dir, repoOf: () => null }),
    /не найдена/)
})

test('загрузка: id репозитория кешируется, строка возвращается', async () => {
  const dir = sandbox()
  fs.writeFileSync(path.join(dir, 'shot.png'), Buffer.alloc(12))
  const calls = []
  let repoRequests = 0
  const request = async (spec) => {
    calls.push(spec)
    if (spec.method === 'GET') {
      repoRequests += 1
      return { status: 200, body: JSON.stringify({ id: 42 }) }
    }
    assert.equal(spec.headers['Content-Type'], 'image/png')
    assert.deepEqual(spec.body, Buffer.alloc(12))
    return { status: 201, body: JSON.stringify({ url: 'https://github.com/user-attachments/assets/uuid' }) }
  }
  const cache = new Map()
  const deps = { cwd: dir, configDir: dir, repo: 'o/r', token: 't', request, cache }

  const line = await attachImage({ path: 'shot.png', alt: 'макет' }, deps)
  assert.equal(line, '![макет](https://github.com/user-attachments/assets/uuid)')
  assert.equal(repoRequests, 1)
  assert.equal(calls[1].url,
    'https://uploads.github.com/user-attachments/assets?name=shot.png&content_type=image%2Fpng&repository_id=42')

  await attachImage({ path: 'shot.png' }, deps)
  assert.equal(repoRequests, 1)
})

test('загрузка: отказ GitHub называет код и что делать', async () => {
  const dir = sandbox()
  fs.writeFileSync(path.join(dir, 'shot.png'), Buffer.alloc(1))
  const request = async (spec) => (spec.method === 'GET'
    ? { status: 200, body: JSON.stringify({ id: 1 }) }
    : { status: 404, body: '' })
  await assert.rejects(
    attachImage({ path: 'shot.png' }, { cwd: dir, configDir: dir, repo: 'o/r', token: 't', request }),
    /404 — у токена нет push-права/,
  )
  assert.match(uploadFailure(422, 'a.png'), /не картинка/)
  assert.match(uploadFailure(401, 'a.png'), /токен не принят/)
})
