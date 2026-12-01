/**
 * Раздел «API»: все ручки сервиса из живого документа `GET /api/schema`.
 *
 * Страница ничего не знает о ручках заранее: состав, тексты, параметры, тела и ответы
 * приходят из документа OpenAPI. Рукописного здесь нет ничего, кроме подписей групп
 * (`TAG_TITLES` в `schemaView.ts`).
 *
 * Страница только читает документ: «Try it out» и живых вызовов нет. Кнопка вызова —
 * `curl`, а шаблон тела собран по схеме, а не из примеров данных: примеров в схемах нет.
 *
 * Состояния: загрузка, ошибка с текстом `ApiError` и кнопкой «Обновить», готовый
 * документ и пустая схема.
 */

import { useCallback, useEffect, useState } from 'react';

import { ApiError, UNREACHABLE_TEXT } from '../api/http';
import { loadSchema, type OpenApiDocument, type SchemaObject } from '../api/schema';
import {
  buildBodyTemplate,
  buildGroups,
  requiresToken,
  resolveFields,
  responsesView,
  type FieldView,
  type OperationEntry,
} from '../api/schemaView';

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; document: OpenApiDocument }
  | { status: 'error'; errorText: string };

/** `slug` пути для `data-testid`: без ведущего `/`, `/` → `-`, фигурные скобки убраны. */
function pathSlug(path: string): string {
  return path.replace(/^\//, '').replace(/\//g, '-').replace(/[{}]/g, '');
}

function groupAnchor(key: string): string {
  return `api-group-${key.replace(/[^a-z0-9-]/gi, '-')}`;
}

function methodClass(method: string): string {
  if (method === 'get') {
    return 'method method--read';
  }
  if (method === 'delete') {
    return 'method method--delete';
  }
  if (method === 'post') {
    return 'method method--create';
  }
  return 'method method--write';
}

/** «1 ручка», «2 ручки», «5 ручек». */
function operationsCount(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) {
    return `${count} ручка`;
  }
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return `${count} ручки`;
  }
  return `${count} ручек`;
}

function jsonBodySchema(entry: OperationEntry): SchemaObject | undefined {
  return entry.operation.requestBody?.content?.['application/json']?.schema;
}

function buildCurl(entry: OperationEntry, body: unknown, token: boolean): string {
  let command = `curl -X ${entry.method.toUpperCase()} ${window.location.origin}${entry.path}`;
  if (entry.operation.requestBody !== undefined) {
    command += ` \\\n  -H "Content-Type: application/json"`;
    command += ` \\\n  -d '${JSON.stringify(body)}'`;
  }
  if (token) {
    command += ` \\\n  -H "X-Registry-Token: <токен надстройки>"`;
  }
  return command;
}

function FieldsTable({
  fields,
  response,
}: {
  fields: FieldView[];
  response: boolean;
}): JSX.Element {
  return (
    <ul className={response ? 'api-fields api-fields--response' : 'api-fields'}>
      <li className="api-fields__head">
        <span className="api-field__name">Поле</span>
        <span className="api-field__type">Тип</span>
        {!response && <span className="api-field__req">Обязательное</span>}
      </li>
      {fields.map((field, index) => {
        const depthClass = `api-field--depth${Math.min(field.depth, 3)}`;
        const requiredClass = field.required ? 'api-field--required' : 'api-field--optional';
        return (
          <li
            className={`api-field ${depthClass} ${requiredClass}`}
            key={`${field.name}-${index}`}
          >
            <span className="api-field__name">{field.name}</span>
            <span className="api-field__type">{field.type}</span>
            {!response && (
              <span className="api-field__req">{field.required ? 'обязательное' : '—'}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function ApiEntry({ document, entry }: { document: OpenApiDocument; entry: OperationEntry }): JSX.Element {
  const slug = pathSlug(entry.path);
  const token = requiresToken(entry.operation);
  const bodySchema = jsonBodySchema(entry);
  const bodyFields = bodySchema === undefined ? [] : resolveFields(document, bodySchema);
  const bodyTemplate =
    entry.operation.requestBody === undefined ? undefined : buildBodyTemplate(document, bodySchema);
  const pathParameters = (entry.operation.parameters ?? []).filter(
    (parameter) => parameter.in === 'path',
  );
  const responses = responsesView(document, entry.operation);

  return (
    <article className="api-entry" data-testid={`api-docs-entry-${entry.method}-${slug}`}>
      <div className="api-entry__head">
        <span className={methodClass(entry.method)}>{entry.method.toUpperCase()}</span>
        <code className="api-entry__path">{entry.path}</code>
        {token && (
          <span
            className="api-entry__token"
            data-testid={`api-docs-token-${entry.method}-${slug}`}
          >
            Закрыта токеном <code>X-Registry-Token</code>
          </span>
        )}
      </div>

      {entry.operation.summary !== undefined && (
        <p className="api-entry__summary">{entry.operation.summary}</p>
      )}
      {entry.operation.description !== undefined && (
        <p className="api-entry__desc">{entry.operation.description}</p>
      )}

      {pathParameters.length > 0 && (
        <div className="api-part">
          <h3 className="api-part__title">Параметры пути</h3>
          <ul className="api-fields">
            <li className="api-fields__head">
              <span className="api-field__name">Параметр</span>
              <span className="api-field__type">Тип</span>
              <span className="api-field__req">Обязательный</span>
            </li>
            {pathParameters.map((parameter) => (
              <li
                className={
                  parameter.required === true
                    ? 'api-field api-field--required'
                    : 'api-field api-field--optional'
                }
                key={parameter.name}
              >
                <span className="api-field__name">{parameter.name}</span>
                <span className="api-field__type">
                  {parameter.schema?.type ?? 'any'}
                  {parameter.schema?.nullable === true ? ' | null' : ''}
                </span>
                <span className="api-field__req">
                  {parameter.required === true ? 'обязательный' : '—'}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {entry.operation.requestBody !== undefined && (
        <div className="api-part">
          <h3 className="api-part__title">Поля тела</h3>
          {bodyFields.length > 0 ? (
            <FieldsTable fields={bodyFields} response={false} />
          ) : (
            <p className="api-part__note">
              Поля в схеме не объявлены: тело принимается свободным объектом.
            </p>
          )}
        </div>
      )}

      {bodyTemplate !== undefined && (
        <div className="api-part">
          <h3 className="api-part__title">Шаблон тела</h3>
          <p className="api-part__note">шаблон по схеме, а не пример данных</p>
          <pre className="api-code" tabIndex={0}>{JSON.stringify(bodyTemplate, null, 2)}</pre>
        </div>
      )}

      <div className="api-part">
        <h3 className="api-part__title">Вызов</h3>
        <pre className="api-code" tabIndex={0}>{buildCurl(entry, bodyTemplate, token)}</pre>
      </div>

      <div className="api-part">
        <h3 className="api-part__title">Ответы</h3>
        <ul className="api-responses">
          {responses.map((response) => (
            <li className="api-response" key={response.status}>
              <span className="api-response__code">{response.status}</span>
              <div className="api-response__body">
                <div className="api-response__head">
                  <p className="api-response__desc">{response.description}</p>
                  {!response.hasSchema && (
                    <span className="api-response__shape">
                      схема ответа в коде не объявлена
                    </span>
                  )}
                </div>
                {response.hasSchema && <FieldsTable fields={response.fields} response />}
              </div>
            </li>
          ))}
        </ul>
      </div>
    </article>
  );
}

export default function ApiDocsPage(): JSX.Element {
  const [state, setState] = useState<LoadState>({ status: 'loading' });

  const load = useCallback(async (): Promise<void> => {
    setState({ status: 'loading' });
    try {
      const document = await loadSchema();
      setState({ status: 'ready', document });
    } catch (error) {
      setState({
        status: 'error',
        errorText: error instanceof ApiError ? error.message : UNREACHABLE_TEXT,
      });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const document = state.status === 'ready' ? state.document : null;
  const groups = document === null ? [] : buildGroups(document);
  const total = groups.reduce((sum, group) => sum + group.operations.length, 0);

  return (
    <>
      <header className="topbar">
        <p className="crumbs">
          Приложение
          <span className="crumbs__sep" aria-hidden="true">
            /
          </span>
          <span className="crumbs__current">API</span>
        </p>
      </header>

      <main className="content" data-testid="api-docs">
        <div className="page-head">
          <div>
            <h1 className="page-head__title">API</h1>
            <p className="page-head__sub">
              Все ручки сервиса из <code>GET /api/schema</code>: состав, поля и шаблоны
              вызовов.
            </p>
          </div>
          {document !== null && (
            <p className="api-meta">
              {operationsCount(total)} · {groups.length} групп · OpenAPI{' '}
              {document.openapi ?? ''}
            </p>
          )}
        </div>

        {state.status === 'loading' && (
          <section className="card">
            <div className="card__body">
              <p className="state__line" data-testid="api-docs-loading">
                Загружаем ручки…
              </p>
            </div>
          </section>
        )}

        {state.status === 'error' && (
          <section className="card">
            <div className="card__body">
              <div className="state__error">
                <p className="error" data-testid="api-docs-error" role="alert">
                  {state.errorText}
                </p>
                <button
                  className="btn"
                  type="button"
                  data-testid="api-docs-refresh"
                  onClick={() => void load()}
                >
                  Обновить
                </button>
              </div>
            </div>
          </section>
        )}

        {document !== null && groups.length === 0 && (
          <section className="card">
            <div className="card__body">
              <p className="state__line" data-testid="api-docs-empty">
                Схема пуста
              </p>
              <p className="state__hint">
                Сервер вернул документ без ручек. Обновите страницу, когда API будет готов.
              </p>
            </div>
          </section>
        )}

        {document !== null && groups.length > 0 && (
          <div className="api-layout">
            <nav className="api-groups" aria-label="Группы ручек">
              <p className="api-groups__label">Группы</p>
              <ul className="api-groups__list">
                {groups.map((group) => (
                  <li key={group.key}>
                    <a className="api-groups__item" href={`#${groupAnchor(group.key)}`}>
                      {group.title}
                      <span className="api-groups__count">{group.operations.length}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </nav>

            <div className="api-doc">
              {groups.map((group) => (
                <section
                  className="api-group"
                  id={groupAnchor(group.key)}
                  key={group.key}
                  data-testid={`api-docs-group-${group.key}`}
                >
                  <div className="api-group__head">
                    <h2 className="api-group__title">{group.title}</h2>
                    <p className="api-group__count">{operationsCount(group.operations.length)}</p>
                  </div>
                  {group.operations.map((entry) => (
                    <ApiEntry
                      document={document}
                      entry={entry}
                      key={`${entry.method}-${entry.path}`}
                    />
                  ))}
                </section>
              ))}
            </div>
          </div>
        )}
      </main>
    </>
  );
}
