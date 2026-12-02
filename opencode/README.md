# Синхронизация проектов в OpenCode

> Инструмент: `opencode/sync.mjs`.
> Приёмник: `projects.json` в каталоге конфигурации OpenCode
> (по умолчанию `~/.config/opencode/projects.json`).

Каталог `opencode/` — отдельно от DSH-плагина: `plugins/` остаётся бандлом DSH,
а здесь только интеграция с OpenCode. Общий модуль формы реестра
(`parseRegistry`, `overlay`, `writeRegistryFile`) берётся из `plugins/registry.mjs`,
чтобы форма документа не расползалась на две копии.

Состав:

- `sync.mjs` — сам процесс синхронизации;
- `sync.test.mjs` — набор проверок на поддельном HTTP-сервере;
- `sync-skills.mjs` — синхронизация скиллов ролей в каталог OpenCode;
- `skills.mjs` — план и запись `SKILL.md` (без CLI);
- `skills.test.mjs` — проверки синхронизации скиллов на поддельном API;
- `poller.mjs` — тик поллера: задачи из GitHub по репозиториям реестра;
- `poller.test.mjs` — проверки решений поллера (окно, метки, выбор, счётчики);
- `expenses.mjs` — суточный расход сессий OpenCode в журнал проекта;
- `expenses.test.mjs` — проверки календаря, разложения токенов и записи в журнал;
- `plugins/attach-image/` — инструмент `attach_image` для OpenCode (перенос из DSH);
- `attach-image.test.mjs` — проверки загрузки картинки без сети;
- `plugins/telegram-bridge/` — удалённые разрешения и вопросы агентов в Telegram;
- `telegram-bridge.test.mjs` — проверки моста без сети;
- `deploy.mjs` — раскладка кода в рабочую копию OpenCode и глобальные плагины;
- `install.mjs` — регистрация автоматизаций `Pipeline: registry`, `Pipeline: skills`,
  `Pipeline: poller` и `Pipeline: expenses`;
- `README.md` — этот файл.

## Зачем

У отдела один источник правды по проектам — база веба (`GET /api/registry`,
документ v2). DSH забирает его в свой кеш на тике диспетчера. Этот инструмент
делает то же для OpenCode: те же проекты, та же склейка с локальными ключами,
та же защита от потери. Отдельного списка проектов в OpenCode нет, поэтому
`projects.json` — машиночитаемый кеш, который читают агенты, команды и скиллы.

## Команды

```bash
# один цикл: забрать из веба и записать кеш
node opencode/sync.mjs

# показать, что изменилось бы, ничего не записывая
node opencode/sync.mjs --dry-run

# машинный вывод: одна строка JSON на цикл
node opencode/sync.mjs --json

# процесс: повторять каждые 5 минут (как тик DSH)
node opencode/sync.mjs --watch --interval 300

# другой каталог конфигурации OpenCode
node opencode/sync.mjs --config-dir D:\opencode-config
```

Коды возврата: `0` — кеш в порядке (в том числе «изменений нет»), `1` — кеш не
переписан (сеть, токен, битый документ, несовпадение проектов), `2` — ошибка
запуска.

## Откуда адрес и токен

По старшинству:

1. ключи `--api-url` и `--token`;
2. окружение `WORKFLOW_API_URL` и `WORKFLOW_REGISTRY_TOKEN`;
3. блок `registry` из настроек DSH
   (`<DSH_HOME>/profiles/<профиль>/dsh-dev-department/dev-department.json`);
4. адрес по умолчанию `http://127.0.0.1:8092/api/registry`.

Токен в вывод не попадает — ни в человеческий, ни в `--json`.

## Правила записи

- Источник правды — веб. Документ из API накладывается поверх локального кеша:
  ключи, которых веб не отдаёт (`default`, `frontendPort`, `apiPort`, `areas`,
  `telegram.projects`, `voiceLang`, …), сохраняются.
- Реестр агентов DSH (`agents`) едет в кеш без heartbeat: у каждого агента снимается
  только `status` (он меняется на каждом тике), а `code`, `title`, `runtime` и `enabled`
  остаются. Гость отличает «я выключен» от «я владелец ступени», а файл не переписывается
  впустую из-за `seen_at`.
- Запись атомарная, только при изменении содержимого. Предыдущая версия
  остаётся в `projects.json.bak`.
- Ошибка сети, `401`, `404`, битый JSON и документ не v2 файл не трогают:
  OpenCode продолжает работать на прошлом кеше, причина видна в выводе.
- Локальный кеш не разобран — поверх не пишем.
- Проект или отдел из файла, которого в вебе нет, тоже блокирует запись: его
  локальным ключам некуда лечь. Осознанно выбросить их — `--prune`.
- Пустой реестр в вебе (`projects: []`) — ошибка, а не очистка кеша: так же
  ведёт себя DSH.

## Пайплайн отдела

`poller.mjs` — тик поллера. Он читает `<config>/projects.json`, берёт
включённые отделы `kind: development` и смотрит их документ процесса
(`process.steps`). Работает поллер только по ступеням, закреплённым за ним:
`agent: "opencode"` и `enabled: true`. Входящие метки ступени (`when`/`unless`,
имена — из `process.tags`) и есть статусы, которые поллер забирает в работу;
репозиторий без единой такой ступени не опрашивается.

Дальше — рабочее окно `windows` и `https://api.github.com/repos/<repo>/issues`.
Готовую задачу поллер отдаёт роли ступени (`role`) дочерней сессией диспетчера
проекта; роль-резолвер `by-area`/`by-findings` маршрутизирует по `area:*`.
Метки, которые ступень велит снять (`drop`), убираются из задания. Когда лимит
возвратов исчерпан — поллер снимает метки и зовёт человека комментарием.

Сессия запускается агентом OpenCode: описание роли берётся из
`<config>/agents/<role>.md` (system prompt и права), а скиллы, которые агент
разрешает (`permissions: action: skill, effect: allow`) и которые разложены в
`<config>/skills/<id>/SKILL.md`, прикрепляются к первому сообщению через
`skills` в `/api/session/{id}/prompt`. Если файла агента нет — поллер не
запускает задачу и называет путь в ошибке; неразложенные скиллы (встроенные
OpenCode) просто не прикрепляются.

Если у отдела процесса нет, поллер репозиторий не трогает: «опкод не выбран ни
в одной ступени» — это и есть сигнал, что отдел обслуживает DSH.

Раскладка:

| Где | Что |
|---|---|
| `opencode/` этого репозитория | источник кода и логики |
| `<config>/workflow/opencode/` | рабочая копия, её пишет `deploy.mjs` |
| `<config>/projects.json` | кеш реестра, его обновляет `sync.mjs` |
| `<config>/skills/<id>/SKILL.md` | скиллы ролей, их обновляет `sync-skills.mjs` |
| `<config>/agents/<role>.md` | агенты ролей; `sync-skills.mjs` обновляет их `description` |
| `<config>/workflow/opencode/poller.json` | состояние поллера: паузы по задачам, рядом с кодом |
| `<config>/workflow/opencode/expenses.json` | последние записанные сутки расхода |
| `<config>/plugins/attach-image/` | инструмент `attach_image`, его находит сам OpenCode |
| `<config>/plugins/telegram-bridge/` | разрешения и вопросы агентов в Telegram |
| `<config>/telegram-bridge.json` | ожидающие ответа разрешения и формы |

Рабочую копию руками не правят: правка в ней теряется при следующем deploy.
Состояние поллера (`poller.json`) лежит рядом с ним; другой путь задаётся
ключом `--state`.
Цикл обновления:

```bash
node opencode/deploy.mjs          # разложить код в <config>/workflow и <config>/plugins
node opencode/install.mjs         # зарегистрировать Pipeline: registry, skills, poller и expenses
```

Автоматизации — shell, раз в 5 минут, каждая в своей сессии в каталоге
конфигурации; команды указывают на рабочую копию, а не на репозиторий. Ручной
прогон без записи: `node <config>/workflow/opencode/poller.mjs --dry-run --force`
(`--force` игнорирует рабочее окно).

## Суточный расход OpenCode

`expenses.mjs` раз в сутки собирает токены **всех** сессий OpenCode и пишет по
одной строке журнала на проект: `POST /api/projects/{id}/expenses`.

Источник — локальный сервер OpenCode: `/api/session` даёт сессии и их
`projectID`, `/api/session/{id}/message` — ходы с `tokens` и временем. Ход
относится к тому дню, в котором создан (локальное время машины); сессия,
прожившая несколько суток, даёт вклад в каждый день.

Привязка сессии к проекту:

1. `projectID` → каталог проекта OpenCode (`/api/project`);
2. `git remote get-url origin` каталога → `repo_url` проекта в вебе;
3. проект — строка `GET /api/projects` с тем же репозиторием.

Так сессии в worktree попадают в свой проект: OpenCode держит у них projectID
корневого репозитория.

Что пишется:

- `in` — входные токены;
- `out` — выходные плюс `reasoning` (отдельной цены у рассуждений нет);
- `cacheRead` / `cacheWrite` — кэш;
- `spent_on` — прошедшие локальные сутки.

Сумму строки считает сервер по ценам проекта; процесс их не знает и не считает.
Если все четыре цены нулевые, проект за этот день пропускается без `POST`
(сервер такую запись всё равно отверг бы `422`), день закрывается.

Защита от двойной записи:

- состояние `<config>/workflow/opencode/expenses.json` помнит последние
  записанные сутки, поэтому тик раз в 5 минут обычно ничего не делает;
- перед записью читается журнал проекта: если за этот день уже есть **ручная**
  запись, проект пропускается — человек уже учёл день сам;
- если ход сессии, начатый до конца суток, ещё не закрыт, день ждёт: иначе его
  токены не попадут уже никуда;
- день закрывается только когда по всем проектам получен окончательный ответ;
  сеть, `401` и `5xx` оставляют его на следующий тик;
- первый запуск берёт только вчерашний день: история до установки процесса не
  переписывается. Догон после простоя ограничен `--max-days` (по умолчанию 7).

```bash
node opencode/expenses.mjs                    # один тик
node opencode/expenses.mjs --dry-run          # показать, что записалось бы
node opencode/expenses.mjs --day 2026-11-30   # один конкретный день
node opencode/expenses.mjs --json
```

Адрес и токен веба — те же, что у `sync.mjs` (ключи, окружение, блок `registry`
DSH). Адрес сервера OpenCode — `~/.local/state/opencode/service.json`, другой
путь задаётся `--service`.

## Инструмент attach_image

Плагин OpenCode `<config>/plugins/attach-image/` переносит из DSH инструмент
`attach_image`: загружает локальный PNG/JPG в user-attachments GitHub и
возвращает готовую markdown-строку `![alt](https://github.com/user-attachments/assets/<uuid>)`.
Её роль вставляет в комментарий к issue или PR.

Почему плагин, а не скилл: роли вызывают именно инструмент, а MCP-сервер GitHub
вложений не умеет. OpenCode сам находит immediate-каталоги в глобальном
`<config>/plugins/`, поэтому `opencode.jsonc` править не нужно.

- Вход: `path` (абсолютный или относительный от рабочей области сессии) и
  необязательный `alt`; принимаются `.png`, `.jpg`, `.jpeg` до 8 МиБ.
- Репозиторий — рабочий области вызывающей сессии: сначала
  `git remote get-url origin`, затем `<config>/projects.json` (workspace,
  humanClone и `<workspace>-worktrees`). Так снимок уходит в свой проект, а не
  в соседний.
- Токен: `<config>/github.env` (тот же, что у MCP-сервера GitHub), затем
  окружение `GITHUB_PERSONAL_ACCESS_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN`, затем
  файл токена DSH. В ответ токен не попадает.
- Отказ называет причину: файла нет, не картинка, больше 8 МиБ, нет токена,
  нет `repository_id`, GitHub ответил `401`/`404`/`422`.

Ядро — `opencode/plugins/attach-image/attach-image-core.mjs`, оболочка OpenCode —
`index.js`. Раскладка — `node opencode/deploy.mjs`; проверка без сети —
`node opencode/attach-image.test.mjs`.

## Разрешения и вопросы в Telegram

`<config>/plugins/telegram-bridge/` слушает события OpenCode и присылает в чат
проекта то, что раньше ждало человека в GUI:

- `permission.asked` — агент просит разрешение (`shell`, `edit`, …): в Telegram
  уходит действие и ресурсы, кнопки «Разрешить», «Всегда» и «Отклонить»;
- `form.created` — агент задаёт вопрос формой (`question`): кнопки вариантов,
  мультивыбор и текстовый ответ на сообщение.

Ответ возвращается в OpenCode: разрешение — `permission.reply`, форма —
`POST /api/session/{id}/form/{id}/reply`. Отвечать можно из любого места, где
открыт Telegram; GUI OpenCode для этого не нужен.

Адрес бота и чат берутся из `<config>/projects.json` у отдела `development`:

```json
"telegram": { "token": "…", "chatId": 294292338 }
```

Состояние ожидающих ответов — `<config>/telegram-bridge.json` (токенов там нет).
Бот один на токен: Telegram отдаёт `getUpdates` только одному потребителю,
поэтому одновременно работающий DSH-мост на том же боте надо выключить, иначе
придёт `409 Conflict`. Пока конфликт есть, мост продолжает присылать
уведомления, но без кнопок и с пометкой «реши в OpenCode»: нажатие всё равно не
дойдёт до OpenCode. Как только DSH-мост выключен, кнопки возвращаются сами.

Файлы: `index.js` — события и опрос Telegram, `telegram-core.mjs` — проекты,
тексты и кнопки. Проверка без сети — `node opencode/telegram-bridge.test.mjs`.

## Скиллы ролей из веба

`sync-skills.mjs` забирает `GET /api/presets` и документы ролей, собирает
`SKILL.md` тем же рендером, что DSH (`plugins/presets.mjs`), и кладёт их в
глобальный источник скиллов OpenCode:

```text
<config>/skills/<code>/SKILL.md
```

Там же синхронизируются пресеты ролей — Markdown-агенты OpenCode. У каждого
`<config>/agents/<code>.md` обновляется только `description` из документа роли;
тело (system prompt), `mode` и `permissions` остаются из конфига. Файла агента
нет — роль попадает в `missing`, новый файл не создаётся: системный промт роли
человек ведёт руками.

Адрес и токен те же, что у `sync.mjs` (ключи, окружение, блок `registry` DSH).
Скилл адресуется каталогом: ID — имя каталога, поэтому агенты OpenCode
(`agents/*.md`) продолжают ссылаться на привычные `dev-workflow`,
`role-boundaries` и остальные.

Правила:

- пустой манифест ролей каталог не стирает;
- список разложенного — `<config>/skills/.opencode-skills.json`; удаляются
  только скиллы из этого списка и только если файл не правили руками (hash);
- чужие каталоги в `skills/` (например `project-work-rules`) не трогаются;
- один ID живёт один раз. Если роли дают разные тела (так у `dev-workflow` и
  `role-boundaries`), побеждает первая роль манифеста, а расхождение печатается;
- у агентов обновляется только `description`; тело и права не трогаются, а
  отсутствующий файл агента не создаётся;
- пока ревизия манифеста та же и файлы на месте, документы ролей не перечитываются.

```bash
node opencode/sync-skills.mjs --dry-run
node opencode/sync-skills.mjs --json
node opencode/sync-skills.mjs --force      # перечитать документы ролей
```

## Постоянный процесс

Штатный способ — `node opencode/install.mjs`: он снимает старые автоматизации
пайплайна и заводит `Pipeline: registry`, `Pipeline: skills`, `Pipeline: poller`
и `Pipeline: expenses` раз в 5 минут.

Варианты:

- `--watch` — обычный долгоживущий процесс: его можно держать в отдельном окне.
- автоматизация OpenCode — shell-команда `node opencode/sync.mjs` раз в 5 минут;
  работает, пока OpenCode открыт.
- планировщик Windows (Task Scheduler) или `systemd`/`cron` — один цикл по
  расписанию; переживает перезагрузку и не зависит от OpenCode.

Один цикл без `--watch` удобен для запуска по расписанию: процесс не висит, а код
возврата говорит, всё ли в порядке.

Пример задания планировщика Windows (запуск раз в 5 минут):

```powershell
schtasks /Create /TN "OpenCode projects sync" /SC MINUTE /MO 5 `
  /TR "node D:\Agents\OpenCode\Workflow\opencode\sync.mjs"
```

## Проверка

```bash
node opencode/sync.test.mjs
node opencode/skills.test.mjs
node opencode/poller.test.mjs
node opencode/expenses.test.mjs
node opencode/attach-image.test.mjs
node opencode/telegram-bridge.test.mjs
```

`sync.test.mjs` поднимает поддельный HTTP-сервер на loopback и проверяет удачный
цикл, идемпотентность, `401`, `404`, битый JSON, чужую версию документа, защиту
от потери локальных проектов, `--prune`, `--dry-run` и запасные настройки DSH.
`skills.test.mjs` проверяет план скиллов, запись `SKILL.md`, удаление только
своего, защиту правок руками и отказ API без порчи каталога.
`poller.test.mjs` проверяет выбор задачи по меткам и стадиям,
`expenses.test.mjs` — календарь суток, разложение ходов по дням, привязку
сессии к проекту и запись в журнал без сети, `attach-image.test.mjs` — путь,
токен, выбор проекта и загрузку картинки на поддельном GitHub, а
`telegram-bridge.test.mjs` — ботов, проект по рабочей области, тексты, кнопки и
разбор ответа формы.
