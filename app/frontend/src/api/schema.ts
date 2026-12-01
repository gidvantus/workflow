/**
 * Клиент документа API: `GET /api/schema`.
 *
 * Страница «API» не держит своего списка ручек: она читает документ OpenAPI, который
 * отдаёт бэкенд, и печатает его. Здесь только типы формы документа и сама загрузка;
 * разбор документа в модели страницы — `schemaView.ts`.
 *
 * Сбой загрузки — обычный `ApiError`: текст отказа сервера как есть, а сетевой сбой и
 * таймаут — «Сервер не отвечает», как у остальных клиентов.
 */

import { ApiError, UNREACHABLE_TEXT, isRecord, readDetail, readJson, send } from './http';

const SCHEMA_URL = '/api/schema';

/** Схема значения OpenAPI: набор известных ключей, остальное не требуется. */
export type SchemaObject = {
  $ref?: string;
  type?: string;
  format?: string;
  title?: string;
  description?: string;
  nullable?: boolean;
  enum?: unknown[];
  items?: SchemaObject;
  properties?: Record<string, SchemaObject>;
  required?: string[];
  anyOf?: SchemaObject[];
  oneOf?: SchemaObject[];
  allOf?: SchemaObject[];
  additionalProperties?: boolean | SchemaObject;
};

/** Параметр операции; странице нужны только параметры пути. */
export type Parameter = {
  name: string;
  in?: string;
  required?: boolean;
  description?: string;
  schema?: SchemaObject;
};

/** Тело запроса операции. */
export type RequestBody = {
  required?: boolean;
  content?: Record<string, { schema?: SchemaObject }>;
};

/** Ответ операции: описание и, если объявлена, схема тела. */
export type ResponseObject = {
  description?: string;
  content?: Record<string, { schema?: SchemaObject }>;
};

/** Операция одной ручки в документе. */
export type Operation = {
  tags?: string[];
  summary?: string;
  description?: string;
  parameters?: Parameter[];
  requestBody?: RequestBody;
  responses?: Record<string, ResponseObject>;
};

/** Полный документ OpenAPI, как его отдаёт `app.openapi()`. */
export type OpenApiDocument = {
  openapi?: string;
  info?: { title?: string; version?: string };
  paths?: Record<string, Record<string, Operation>>;
  components?: { schemas?: Record<string, SchemaObject> };
};

/** `GET /api/schema` — документ OpenAPI для страницы «API». */
export async function loadSchema(): Promise<OpenApiDocument> {
  const response = await send(SCHEMA_URL, { method: 'GET' });
  if (!response.ok) {
    throw new ApiError(await readDetail(response));
  }
  const payload = await readJson(response);
  if (!isRecord(payload)) {
    throw new ApiError(UNREACHABLE_TEXT);
  }
  return payload as OpenApiDocument;
}
