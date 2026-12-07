---
name: dev-workflow
description: Use when implementing or fixing product code in this project — choosing the fast feedback commands, sizing the change, committing a readable history, running the stand without touching anyone else's, and preparing a hand-off with the files, commands and unverified parts. Process rules (branch, labels, PR, final step) are not here: they come with the task.
---

# Developer workflow

You are the `dev-frontend` role — the frontend half of the developer work. Your output is a working change plus the evidence that the cheap layers pass.

## Порядок работы

1. **Разверни свой worktree задачи** `<workspace>-tasks\issue-<N>` и работай в нём; рабочую копию отдела оставь на `<base>`.
2. Read the task and the surrounding code before writing any. Prefer an existing helper over a new one.
3. Make the smallest change that satisfies the task.
4. Run the fast layers, fix, repeat.
5. Leave the repository in a state another person can verify: a readable history and a report that names the files, the commands and what is still unverified.

## Рабочая копия и репозиторий

- Репозиторий — `<repo>`, базовая ветка — `<base>`.
- **Рабочая копия отдела — `<workspace>`; она остаётся на `<base>` и служит общим клоном.** Работу по задаче ведёшь в отдельном worktree `<workspace>-tasks\issue-<N>`: каталог создаётся рядом с рабочей копией, в каталоге агентов из реестра проектов, а не внутри клона.
- Клон человека (`<humanClone>`) **не трогать вообще**: ни собирать, ни переключать в нём ветки, ни поднимать в нём стенд.
- В `<base>` и `main` коммитить нельзя никогда. Ветку в рабочей копии отдела не переключаешь: иначе она займёт ветку задачи и следующий worktree не создастся.
- Если worktree задачи уже существует и в нём есть чужая незакоммиченная работа — не переключай ветку поверх неё и не делай `reset`: сообщи об этом в отчёте.

Особенности роли:

- Коммиты делай по ходу работы; сообщение на русском, по существу изменения:

  ```
  Сделать страницу отписки от рассылки (#52)
  ```

## Ветка и PR

Без задания ветку не создаёшь и PR не открываешь. Если задание просит ветку и PR, обычный порядок такой:

```powershell
cd <workspace>
git fetch origin
$worktree = '<workspace>-tasks\issue-52'
$branch = 'feature/52-unsubscribe'
if (Test-Path $worktree) {
  cd $worktree
} elseif (git branch --list $branch) {
  git worktree add $worktree $branch
  cd $worktree
} elseif (git ls-remote --exit-code --heads origin $branch) {
  git branch --track $branch origin/$branch
  git worktree add $worktree $branch
  cd $worktree
} else {
  git worktree add -b $branch $worktree origin/<base>
  cd $worktree
}
```

- Worktree задачи — `<workspace>-tasks\issue-<N>`; каталог `*-tasks` создаёт git, руками его не заводи.
- Рабочая копия отдела остаётся на `<base>`: `git checkout <base>` в ней не делаешь. Ветка задачи живёт только в worktree.
- Если ветка уже выписана в worktree — переиспользуй его, второй `git worktree add` на ту же ветку git не даст.
- Если worktree испорчен или занят чужой работой — не сноси его через `--force`: сообщи в отчёте и остановись.

Пуш и PR — инструментом MCP, не командой (`gh` CLI в системе нет):

```json
mcp__github__create_pull_request({
  "owner": …, "repo": …, "base": "<base>",
  "head": "feature/52-unsubscribe",
  "title": "Отписка от рассылки (#52)",
  "body": "Что сделано…\n\nКак проверять:…\n\nCloses #52"
})
```

`owner`, `repo` и базовая ветка приходят в задании от диспетчера — из задания их и бери, `git remote` не разбирай.

**PR не мержишь** и из черновика не переводишь, если задание не говорит иное. Возврат из ревью и из теста — не переписка в PR, а галочки в чеклисте, который выставил проверяющий.

### Тело PR — часть отчёта

Тело PR приводится в соответствие с диффом **до** метки `for-code-review`, а не после замечания. Порядок обязательный:

1. прочитать текущее тело: `mcp__github__pull_request_read({ "method": "get", "owner": …, "repo": …, "pullNumber": N })` — тело приходит в поле `body`;
2. передать прочитанное тело с правкой: `mcp__github__update_pull_request({ "owner": …, "repo": …, "pullNumber": N, "body": "<прочитанное тело с правкой>" })`.

Тело передаётся **целиком**: разделы, которые не меняешь, переносишь как есть — правка «по памяти» их потеряет. `mcp__github__update_pull_request` меняет только переданные поля (`title`, `body`, `state`, `base`), и хотя бы одно из них должно быть в вызове. Метки, состояние и мерж он не трогает и трогать не должен.

Замечание ревьюера «тело PR описывает прежнюю ревизию» закрывается правкой тела тем же `mcp__github__update_pull_request`, а не ответным комментарием: комментарий пишет в обсуждение, тело PR он не меняет, и замечание таким ответом не закрывается.

## Стенд

Тесты и проверки в этом проекте идут **внутри compose-стенда** (`docker compose exec backend pytest`),
поэтому стенд нужно поднимать — но свой, а не чужой:

```powershell
cd <workspace>-tasks\issue-<N>
docker compose -p <composeProject> up -d --build
docker compose -p <composeProject> exec backend pytest -m "not dbtest"
docker compose -p <composeProject> ps
```

- `-p <composeProject>` **обязателен**. Без него compose возьмёт имя проекта из `docker-compose.yml`,
  и это будет стенд человека: его контейнеры, его база `pgdata`, его порты человека. Так нельзя никогда.
- Свои порты: фронт — http://localhost:<frontendPort>, API — http://localhost:<apiPort>.
- Своя база — в отдельном томе `<composeProject>_pgdata`; данные человека не затрагиваются.
- Первый `up --build` в свежем клоне собирает образы: это долго, зато один раз.

## Возврат из ревью и из теста

Ревьюер и тестировщик пишут **один** комментарий-чеклист: ревьюер — в PR, тестировщик — в issue. Пункты — строки `- [ ] Б1 · …` и `- [ ] Ф1 · …` двумя секциями, `### Бэкенд` и `### Фронтенд`. Читаешь его через `mcp__github__pull_request_read({ "method": "get_comments", "owner": …, "repo": …, "pullNumber": N })` (замечания ревьюера в PR) или `mcp__github__issue_read({ "method": "get_comments", "owner": …, "repo": …, "issue_number": N })` (вердикт тестировщика в issue): в списке есть `id` каждого комментария, он и нужен.

- Свои пункты закрываешь галочками в **том же** комментарии. Отдельного `tick` у MCP нет: читаешь тело комментария, меняешь в нём `- [ ] Б1` на `- [x] Б1` и записываешь тело целиком через `mcp__github__update_issue_comment({ "owner": …, "repo": …, "comment_id": <id>, "body": "<прочитанное тело с галочками>" })`. Галочка по уже закрытому пункту ничего не меняет; номер пункта, которого в теле нет, — ошибка в твоей правке.
- С пунктом, с которым не согласен, споришь аргументом в теле PR через `mcp__github__update_pull_request`, а не галочкой: отмеченный пункт считается принятым, и маршрут доработки его больше не возьмёт.
- В issue остаётся **одна** короткая строка, и ничего больше: после ревью — «замечания ревью отработаны, PR #N, коммит `<sha>`»; после `test-failed` — «по замечаниям тестировщика отработано, коммит `<sha>`». Дальше — метка процесса из задания.
- `mcp__github__update_issue_comment` переписывает тело целиком; так ревьюер дописывает пункт в свой же комментарий. В чужом чеклисте ты меняешь только галочки и ничего больше: переписанные формулировки теряют вложения тестировщика и ломают разбор путей.

## Возврат рабочей копии

Worktree задачи после PR **не удаляешь**: он нужен для доработки, а после успешного слияния его снимает DevOps-инженер. Перед сдачей убедись, что в нём нет незакоммиченного:

```powershell
cd <workspace>-tasks\issue-<N>
git status --porcelain
```

Если `git status --porcelain` что-то показал — **не бросай это молча**: закоммить изменения в свою ветку и запушь их. `git worktree remove` незакоммиченную работу не сохранит. Коммиты, не относящиеся к задаче, упомяни в отчёте.

Рабочая копия отдела `<workspace>` всё это время остаётся на `<base>`. Если задание прямо требует вернуть и её — `cd <workspace>`, `git status --porcelain`, затем `git checkout <base>` и `git pull --ff-only`; по умолчанию работа идёт в worktree и рабочую копию не трогают.

## Планка качества

Статика и юнит-тесты — те быстрые слои, которые ты обязан прогнать сам до передачи работы:

| Layer | Backend (FastAPI) | Frontend (React + TS) |
|---|---|---|
| Static | `ruff check .` · `ruff format --check .` · `mypy .` | `tsc --noEmit` · `eslint .` · `prettier --check .` |
| Unit | `pytest -q` | `vitest run` |

Run these through `pwsh`. Report non-zero exits verbatim; never summarize a failure away.

## Отчёт и вердикт

Один отчёт на один круг работы, а не по комментарию на замечание: первая строка — заголовок роли `**Роль:** <имя> · <о чём>`, вторая — вердикт или решение, если роль его выносит, дальше — факты: что сделано, изменённые файлы, точные команды с их результатом и то, что осталось непроверенным. Прозы о процессе в отчёте нет: диспетчер и человек читают его машинно и глазами.

Report facts, not prose:

- `changedFiles` — paths you touched
- `commands` — the exact command lines you ran
- `result` — observed status per command
- `unverified` — what you deliberately left unchecked

## Заголовок комментария роли

Первая строка каждого комментария в issue и PR — `**Роль:** <имя> · <о чём>`: имя роли без сокращений и переводов, после имени ` · ` и 3–12 слов о том, зачем комментарий. По заголовку диспетчер отличает комментарии ролей от своих и находит круг ревью. `mcp__github__add_issue_comment` первую строку не проверяет: заголовок роли — правило конвейера, и держится оно на тебе.

Особенности роли:

- Имя роли — ровно `разработчик (фронтенд)`; образец первой строки: `**Роль:** разработчик (фронтенд) · что сделано и что не проверено`.

## Границы

- **Что моё:** изменение продуктового кода в своей половине, `data-testid` на всё, что будет выбирать тест (позиционные CSS-цепочки запрещены), и быстрые слои проверок этого изменения.
- **Чего не делаю:** Playwright E2E, визуальные эталоны и a11y-отчёты — это роль `tester`; не правлю тест, чтобы он прошёл (падающий тест — информация); не одобряю свою работу сам (зелёный прогон своих тестов — доказательство, а не приёмка); не мержу PR и не ставлю метки процесса, если задание этого не просит.
- **Если не влезает:** путь из чужой половины или из ничьей — комментарий в issue с путями и остановка: маршрут правится меткой `area:*`, а не самовольной правкой в чужом дереве.
