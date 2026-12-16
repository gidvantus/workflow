/**
 * Клиент раздела «Модели»: общий справочник моделей для ступеней процесса.
 *
 * Запись справочника одна на всё приложение и несёт среду запуска (`runtime`):
 * `opencode` — локальный OpenCode, `dsh` — диспетчер DSH. `source: 'sync'` приходит
 * из синхронизации своего рантайма, `source: 'manual'` заводит и удаляет человек.
 * Фронт показывает список, создаёт ручные записи и удаляет их; синк из UI не
 * запускается.
 *
 * Тело `POST` — только `name`, `runtime`, `provider`, `model`, `variant`, `title`:
 * источник и id назначает сервер. Тексты отказов приходят в `detail` и показываются
 * дословно.
 */

import { ApiError, UNREACHABLE_TEXT, isRecord, readDetail, readJson, send } from './http';

const MODELS_URL = '/api/models';

/** Среда запуска модели: локальный OpenCode или диспетчер DSH. */
export type ModelRuntime = 'opencode' | 'dsh';

export const MODEL_RUNTIMES: ModelRuntime[] = ['opencode', 'dsh'];

/** Подписи сред для окна «Новая модель» и подсказок. */
export const MODEL_RUNTIME_TITLES: Record<ModelRuntime, string> = {
  opencode: 'opencode — OpenCode',
  dsh: 'dsh — DSH',
};

/** Источник записи справочника: из синка рантайма или заведена вручную. */
export type ModelSource = 'sync' | 'manual';

/** Запись справочника в ответах `/api/models`. */
export type Model = {
  id: number;
  /** Имя записи: его выбирает ступень процесса (`steps[].model`). */
  name: string;
  /** Среда запуска: модель ступени обязана совпадать со средой её агента. */
  runtime: ModelRuntime;
  /** Провайдер среды. */
  provider: string;
  /** Идентификатор модели у провайдера. */
  model: string;
  /** Необязательный вариант (`high`, `fast`); `null` — без варианта. */
  variant: string | null;
  /** Подпись для экрана; при пустом названии равно имени. */
  title: string;
  source: ModelSource;
};

/** Тело `POST /api/models`: только поля записи, без id и источника. */
export type ModelCreateInput = {
  name: string;
  runtime: ModelRuntime;
  provider: string;
  model: string;
  variant?: string;
  title?: string;
};

function readRuntime(value: unknown): ModelRuntime | null {
  return value === 'opencode' || value === 'dsh' ? value : null;
}

function readSource(value: unknown): ModelSource {
  return value === 'sync' ? 'sync' : 'manual';
}

function readModel(payload: unknown): Model | null {
  if (!isRecord(payload)) {
    return null;
  }
  const { id, name, provider, model, variant, title } = payload;
  const runtime = readRuntime(payload.runtime);
  if (
    typeof id !== 'number' ||
    typeof name !== 'string' ||
    typeof provider !== 'string' ||
    typeof model !== 'string' ||
    runtime === null
  ) {
    return null;
  }
  return {
    id,
    name,
    runtime,
    provider,
    model,
    variant: typeof variant === 'string' && variant !== '' ? variant : null,
    title: typeof title === 'string' && title !== '' ? title : name,
    source: readSource(payload.source),
  };
}

async function readModelBody(response: Response): Promise<Model> {
  const model = readModel(await readJson(response));
  if (model === null) {
    throw new ApiError(UNREACHABLE_TEXT);
  }
  return model;
}

/** `GET /api/models` — ручные и синхронизированные записи в порядке `name`. */
export async function listModels(): Promise<Model[]> {
  const response = await send(MODELS_URL, { method: 'GET' });
  if (!response.ok) {
    throw new ApiError(await readDetail(response));
  }
  const payload = await readJson(response);
  if (!Array.isArray(payload)) {
    throw new ApiError(UNREACHABLE_TEXT);
  }
  const models: Model[] = [];
  for (const item of payload) {
    const model = readModel(item);
    if (model === null) {
      throw new ApiError(UNREACHABLE_TEXT);
    }
    models.push(model);
  }
  return models;
}

/** `POST /api/models` — `201` и созданная ручная запись; дубль имени — `409`. */
export async function createModel(input: ModelCreateInput): Promise<Model> {
  const response = await send(MODELS_URL, {
    method: 'POST',
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    throw new ApiError(await readDetail(response));
  }
  return readModelBody(response);
}

/** `DELETE /api/models/{id}` — `204` без тела; синхронизированную отвергает `409`. */
export async function deleteModel(id: number): Promise<void> {
  const response = await send(`${MODELS_URL}/${id}`, { method: 'DELETE' });
  if (!response.ok) {
    throw new ApiError(await readDetail(response));
  }
}
