/**
 * Модель страницы «API»: чистые функции над документом OpenAPI, без React.
 *
 * Состав страницы не хардкодится: ручки, их тексты, параметры, тела и ответы приходят
 * только из `GET /api/schema`. Рукописное здесь ровно одно — `TAG_TITLES`, подписи
 * одиннадцати тегов бэкенда; неизвестный тег печатается своим кодом, операция без тегов
 * попадает в группу «Прочее».
 *
 * Предел раскрытия — шесть уровней и защита от циклов: `DepartmentResponse` и подобные
 * схемы без предела дали бы лавину полей. На пределе и на цикле поле печатается типом,
 * но его внутренность не раскрывается.
 */

import type { Operation, OpenApiDocument, ResponseObject, SchemaObject } from './schema';

/** Подписи тегов бэкенда; единственный рукописный перевод страницы. */
export const TAG_TITLES: Record<string, string> = {
  agents: 'Агенты',
  departments: 'Отделы',
  'department-kinds': 'Виды отделов',
  expenses: 'Расходы',
  presets: 'Пресеты для harness',
  projects: 'Проекты',
  registry: 'Реестр проектов',
  roles: 'Роли',
  skills: 'Скиллы ролей',
  tasks: 'Задачи',
  usage: 'Журнал смен',
};

/** Заголовок группы для операций без тегов. */
const OTHER_KEY = 'other';
const OTHER_TITLE = 'Прочее';

/** Методы в порядке показа внутри группы. */
const METHOD_ORDER = ['get', 'post', 'put', 'patch', 'delete'];

/** Предел раскрытия вложенности: глубже страница печатает только тип. */
const MAX_DEPTH = 6;

/** Ручка в группе: путь, метод в нижнем регистре и сама операция. */
export type OperationEntry = {
  path: string;
  method: string;
  operation: Operation;
};

/** Группа ручек по первому тегу операции. */
export type ApiGroup = {
  key: string;
  title: string;
  operations: OperationEntry[];
};

/** Поле схемы: имя, тип, обязательность и глубина вложенности. */
export type FieldView = {
  name: string;
  type: string;
  required: boolean;
  depth: number;
};

/** Ответ операции по коду. */
export type ResponseView = {
  status: string;
  description: string;
  fields: FieldView[];
  hasSchema: boolean;
};

function methodRank(method: string): number {
  const index = METHOD_ORDER.indexOf(method);
  return index === -1 ? METHOD_ORDER.length : index;
}

function titleFor(tag: string): string {
  return TAG_TITLES[tag] ?? tag;
}

/** Имя схемы из `$ref` вида `#/components/schemas/Name`. */
function refName(schema: SchemaObject): string | null {
  const ref = schema.$ref;
  if (typeof ref !== 'string') {
    return null;
  }
  const prefix = '#/components/schemas/';
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
}

/** Развернуть `$ref` по `components.schemas`; прямой цикл ссылок останавливается. */
function deref(doc: OpenApiDocument, schema: SchemaObject): SchemaObject {
  let current = schema;
  const seen = new Set<string>();
  for (;;) {
    const name = refName(current);
    if (name === null) {
      return current;
    }
    const target = doc.components?.schemas?.[name];
    if (target === undefined || seen.has(name)) {
      return current;
    }
    seen.add(name);
    current = target;
  }
}

/** Схема объекта после разворота ссылок: `properties` и `required` вместе с `allOf`. */
type ObjectShape = {
  properties: Array<[string, SchemaObject]>;
  required: Set<string>;
};

function mergeObjectShape(
  doc: OpenApiDocument,
  schema: SchemaObject,
  visited: Set<string>,
): ObjectShape | null {
  const name = refName(schema);
  if (name !== null && visited.has(name)) {
    return null;
  }
  if (name !== null) {
    visited = new Set(visited).add(name);
  }
  const resolved = deref(doc, schema);

  const anyBranch = resolved.anyOf ?? resolved.oneOf;
  if (anyBranch !== undefined && anyBranch.length > 0) {
    for (const branch of anyBranch) {
      const shape = mergeObjectShape(doc, branch, visited);
      if (shape !== null) {
        return shape;
      }
    }
    return null;
  }

  const properties: Array<[string, SchemaObject]> = [];
  const required = new Set<string>();

  if (resolved.allOf !== undefined) {
    for (const part of resolved.allOf) {
      const shape = mergeObjectShape(doc, part, visited);
      if (shape === null) {
        continue;
      }
      for (const item of shape.properties) {
        properties.push(item);
      }
      for (const key of shape.required) {
        required.add(key);
      }
    }
  }

  if (resolved.properties !== undefined) {
    for (const [key, value] of Object.entries(resolved.properties)) {
      properties.push([key, value]);
    }
  }
  for (const key of resolved.required ?? []) {
    required.add(key);
  }

  if (properties.length === 0 && resolved.type !== 'object') {
    return null;
  }
  return { properties, required };
}

/** Тип значения схемы строкой: примитив, `X[]`, объединение через ` | `. */
function typeOf(doc: OpenApiDocument, schema: SchemaObject | undefined, visited: Set<string>): string {
  if (schema === undefined) {
    return 'any';
  }
  const name = refName(schema);
  if (name !== null) {
    if (visited.has(name)) {
      return 'object';
    }
    return typeOf(doc, deref(doc, schema), new Set(visited).add(name));
  }
  const union = schema.anyOf ?? schema.oneOf;
  if (union !== undefined && union.length > 0) {
    const parts: string[] = [];
    for (const branch of union) {
      const text = typeOf(doc, branch, visited);
      if (!parts.includes(text)) {
        parts.push(text);
      }
    }
    return addNullable(parts.join(' | '), schema);
  }
  if (schema.allOf !== undefined && schema.allOf.length > 0) {
    const parts: string[] = [];
    for (const branch of schema.allOf) {
      const text = typeOf(doc, branch, visited);
      if (!parts.includes(text)) {
        parts.push(text);
      }
    }
    return addNullable(parts.join(' | '), schema);
  }
  if (schema.type === 'array') {
    const items = schema.items === undefined ? 'any' : typeOf(doc, schema.items, visited);
    return addNullable(items.endsWith('[]') ? items.slice(0, -2) + '[][]' : `${items}[]`, schema);
  }
  if (schema.type !== undefined) {
    return addNullable(schema.type, schema);
  }
  if (schema.properties !== undefined) {
    return addNullable('object', schema);
  }
  return 'any';
}

function addNullable(type: string, schema: SchemaObject): string {
  if (schema.nullable !== true || type.split(' | ').includes('null')) {
    return type;
  }
  return `${type} | null`;
}

/** Имя поля с префиксом: вложенность читается точкой, элемент массива — `[]`. */
function fieldName(prefix: string, name: string): string {
  return prefix === '' ? name : `${prefix}.${name}`;
}

function expandObject(
  doc: OpenApiDocument,
  shape: ObjectShape,
  depth: number,
  prefix: string,
  visited: Set<string>,
): FieldView[] {
  const fields: FieldView[] = [];
  for (const [name, property] of shape.properties) {
    const fullName = fieldName(prefix, name);
    fields.push({
      name: fullName,
      type: typeOf(doc, property, visited),
      required: shape.required.has(name),
      depth,
    });
    if (depth + 1 >= MAX_DEPTH) {
      continue;
    }
    const propertyName = refName(property);
    if (propertyName !== null && visited.has(propertyName)) {
      continue;
    }
    const nextVisited =
      propertyName === null ? visited : new Set(visited).add(propertyName);

    const resolved = deref(doc, property);
    if (resolved.type === 'array') {
      const items = resolved.items === undefined ? null : deref(doc, resolved.items);
      if (items !== null) {
        const itemShape = mergeObjectShape(doc, items, nextVisited);
        if (itemShape !== null) {
          fields.push(
            ...expandObject(doc, itemShape, depth + 1, `${fullName}[]`, nextVisited),
          );
        }
      }
      continue;
    }
    const nested = mergeObjectShape(doc, property, nextVisited);
    if (nested !== null) {
      fields.push(...expandObject(doc, nested, depth + 1, fullName, nextVisited));
    }
  }
  return fields;
}

/** Поля схемы: развернуть `$ref`, массив, `anyOf`/`oneOf`/`allOf` и `nullable`. */
export function resolveFields(
  doc: OpenApiDocument,
  schema: SchemaObject | undefined,
): FieldView[] {
  if (schema === undefined) {
    return [];
  }
  const name = refName(schema);
  const visited = new Set<string>();
  const resolved = deref(doc, schema);
  if (resolved.type === 'array') {
    const items = resolved.items === undefined ? null : deref(doc, resolved.items);
    if (items === null) {
      return [];
    }
    const itemName = refName(items);
    const expandVisited = itemName === null ? new Set<string>() : new Set<string>([itemName]);
    const shape = mergeObjectShape(doc, items, visited);
    return shape === null ? [] : expandObject(doc, shape, 1, '[]', expandVisited);
  }
  const expandVisited = name === null ? new Set<string>() : new Set<string>([name]);
  const shape = mergeObjectShape(doc, schema, visited);
  return shape === null ? [] : expandObject(doc, shape, 0, '', expandVisited);
}

/** Шаблон тела по схеме: конкретное JSON-значение, а не пример данных. */
export function buildBodyTemplate(
  doc: OpenApiDocument,
  schema: SchemaObject | undefined,
): unknown {
  return templateOf(doc, schema, 0, new Set<string>());
}

function templateOf(
  doc: OpenApiDocument,
  schema: SchemaObject | undefined,
  depth: number,
  visited: Set<string>,
): unknown {
  if (schema === undefined || depth >= MAX_DEPTH) {
    return null;
  }
  const name = refName(schema);
  if (name !== null) {
    if (visited.has(name)) {
      return null;
    }
    return templateOf(doc, deref(doc, schema), depth + 1, new Set(visited).add(name));
  }
  if (schema.enum !== undefined && schema.enum.length > 0) {
    return schema.enum[0];
  }
  const union = schema.anyOf ?? schema.oneOf;
  if (union !== undefined && union.length > 0) {
    for (const branch of union) {
      if (branch.type !== 'null') {
        return templateOf(doc, branch, depth + 1, visited);
      }
    }
    return null;
  }
  if (schema.allOf !== undefined && schema.allOf.length > 0) {
    const merged: Record<string, unknown> = {};
    for (const part of schema.allOf) {
      const value = templateOf(doc, part, depth + 1, visited);
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        Object.assign(merged, value);
      }
    }
    if (schema.properties !== undefined) {
      for (const [key, property] of Object.entries(schema.properties)) {
        merged[key] = templateOf(doc, property, depth + 1, visited);
      }
    }
    return Object.keys(merged).length === 0 ? null : merged;
  }
  if (schema.type === 'array') {
    return [templateOf(doc, schema.items, depth + 1, visited)];
  }
  if (schema.type === 'object' || schema.properties !== undefined) {
    if (schema.properties === undefined || Object.keys(schema.properties).length === 0) {
      return null;
    }
    const value: Record<string, unknown> = {};
    for (const [key, property] of Object.entries(schema.properties)) {
      value[key] = templateOf(doc, property, depth + 1, visited);
    }
    return value;
  }
  switch (schema.type) {
    case 'string':
      return 'string';
    case 'integer':
    case 'number':
      return 0;
    case 'boolean':
      return false;
    default:
      return null;
  }
}

/** Схема ответа или тела по контенту `application/json`. */
function jsonSchema(content: ResponseObjectContent | undefined): SchemaObject | undefined {
  return content?.['application/json']?.schema;
}

type ResponseObjectContent = ResponseObject['content'];

/** Объявлена ли схема: `dict[str, Any]`, пустой `content` и `{title}` — не схема. */
function isDeclaredSchema(schema: SchemaObject | undefined): boolean {
  if (schema === undefined) {
    return false;
  }
  if (
    schema.$ref !== undefined ||
    schema.items !== undefined ||
    (schema.properties !== undefined && Object.keys(schema.properties).length > 0) ||
    (schema.anyOf?.length ?? 0) > 0 ||
    (schema.oneOf?.length ?? 0) > 0 ||
    (schema.allOf?.length ?? 0) > 0 ||
    (schema.enum?.length ?? 0) > 0
  ) {
    return true;
  }
  return schema.type !== undefined && schema.type !== 'object';
}

function sortedStatuses(operation: Operation): string[] {
  return Object.keys(operation.responses ?? {}).sort((left, right) => {
    const leftCode = Number(left);
    const rightCode = Number(right);
    if (Number.isNaN(leftCode) || Number.isNaN(rightCode)) {
      return left.localeCompare(right);
    }
    return leftCode - rightCode;
  });
}

/** Ответы операции по возрастанию кода; `hasSchema: false` — схемы в коде нет. */
export function responsesView(doc: OpenApiDocument, operation: Operation): ResponseView[] {
  return sortedStatuses(operation).map((status) => {
    const response = operation.responses?.[status] ?? {};
    const schema = jsonSchema(response.content);
    const hasSchema = isDeclaredSchema(schema);
    return {
      status,
      description: response.description ?? '',
      fields: hasSchema ? resolveFields(doc, schema) : [],
      hasSchema,
    };
  });
}

/** Пометка токена — единственное правило: у операции объявлен ответ `401`. */
export function requiresToken(operation: Operation): boolean {
  return operation.responses?.['401'] !== undefined;
}

/** Группы ручек по первому тегу: порядок групп по названию, «Прочее» последней. */
export function buildGroups(doc: OpenApiDocument): ApiGroup[] {
  const groups = new Map<string, ApiGroup>();
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    for (const method of METHOD_ORDER) {
      const operation = item[method];
      if (operation === undefined) {
        continue;
      }
      const tag = operation.tags?.[0];
      const key = tag === undefined || tag === '' ? OTHER_KEY : tag;
      const group = groups.get(key) ?? {
        key,
        title: key === OTHER_KEY ? OTHER_TITLE : titleFor(key),
        operations: [],
      };
      group.operations.push({ path, method, operation });
      groups.set(key, group);
    }
  }
  const ordered = [...groups.values()];
  for (const group of ordered) {
    group.operations.sort(
      (left, right) =>
        left.path.localeCompare(right.path) || methodRank(left.method) - methodRank(right.method),
    );
  }
  return ordered.sort((left, right) => {
    if (left.key === OTHER_KEY) {
      return 1;
    }
    if (right.key === OTHER_KEY) {
      return -1;
    }
    return left.title.localeCompare(right.title, 'ru');
  });
}
