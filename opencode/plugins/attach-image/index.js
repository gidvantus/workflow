// Регистрация инструмента attach_image в OpenCode.
//
// Ядро — `attach-image-core.mjs` (перенос логики DSH `plugins/attach-image.mjs`):
// загружает локальный PNG/JPG в user-attachments GitHub и возвращает готовую
// markdown-строку. Здесь только оболочка OpenCode: имя инструмента, схема входа
// и рабочая область вызывающей сессии.
//
// Плагин лежит в `<config>/plugins/attach-image/`: OpenCode сам находит
// immediate-каталоги в глобальном `plugins/`, конфиг править не нужно.
import { Plugin } from '@opencode/plugin'
import { attachImage } from './attach-image-core.mjs'

export default Plugin.define({
  id: 'attach-image',
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: 'attach_image',
        description: [
          'Приложить локальную картинку к комментарию GitHub и вернуть готовую markdown-строку ![alt](адрес).',
          'Принимаются .png, .jpg и .jpeg до 8 МиБ; путь абсолютный или относительный от рабочей области сессии.',
          'Репозиторий определяется по рабочей области: снимок уходит в проект вызывающей роли.',
        ].join(' '),
        input: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Путь к картинке: абсолютный или относительный от рабочей области сессии.',
            },
            alt: {
              type: 'string',
              description: 'Необязательный альтернативный текст. По умолчанию — имя файла без расширения.',
            },
          },
          required: ['path'],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const raw = await ctx.session.get({ sessionID: context.sessionID })
          const session = raw && raw.data ? raw.data : raw
          const cwd = (session && session.location && session.location.directory)
            || (session && session.directory)
            || ctx.location.directory
          const content = await attachImage(
            { path: input.path, alt: input.alt },
            { cwd },
          )
          return { content }
        },
      })
    })
  },
})
