/**
 * Раздел «Модели»: общий справочник моделей ступеней процесса.
 *
 * Записи бывают двух источников: `sync` приходят из локального OpenCode машинной
 * синхронизацией, `manual` заводятся человеком. Удалять можно только ручные записи —
 * у синхронизированных кнопки нет, синк уберёт их сам, когда модель пропадёт в
 * OpenCode. Ошибки сервера показываются из `detail` дословно.
 */

import { useCallback, useEffect, useState } from 'react';

import { ApiError, UNREACHABLE_TEXT } from '../api/http';
import { deleteModel, listModels, type Model } from '../api/models';
import ConfirmDialog from './ConfirmDialog';
import ModelFormDialog from './ModelFormDialog';

/** «1 модель», «2 модели», «5 моделей». */
function modelsCount(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) {
    return `${count} модель`;
  }
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return `${count} модели`;
  }
  return `${count} моделей`;
}

type ListState =
  | { status: 'loading' }
  | { status: 'ready'; models: Model[] }
  | { status: 'error'; errorText: string };

type DialogState = { kind: 'create' } | { kind: 'delete'; model: Model } | null;

export default function ModelsPage(): JSX.Element {
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [dialog, setDialog] = useState<DialogState>(null);

  const load = useCallback(async (): Promise<void> => {
    setList({ status: 'loading' });
    try {
      const models = await listModels();
      setList({ status: 'ready', models });
    } catch (error) {
      setList({
        status: 'error',
        errorText: error instanceof ApiError ? error.message : UNREACHABLE_TEXT,
      });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function closeDialog(): void {
    setDialog(null);
  }

  const models = list.status === 'ready' ? list.models : null;
  const syncCount = models === null ? 0 : models.filter((model) => model.source === 'sync').length;
  const manualCount = models === null ? 0 : models.length - syncCount;

  return (
    <>
      <header className="topbar">
        <p className="crumbs">
          Приложение
          <span className="crumbs__sep" aria-hidden="true">
            /
          </span>
          <span className="crumbs__current">Модели</span>
        </p>
      </header>

      <main className="content" data-testid="models-page">
        <div className="page-head">
          <div>
            <h1 className="page-head__title">Модели</h1>
            <p className="page-head__sub">
              Модели для ступеней процесса: записи из OpenCode и DSH и ручные.
            </p>
          </div>
          <button
            className="btn btn--dark"
            type="button"
            data-testid="model-add"
            onClick={() => setDialog({ kind: 'create' })}
          >
            Добавить модель
          </button>
        </div>

        <section className="card" aria-label="Справочник моделей">
          <div className="card__head">
            <h2 className="card__title">Справочник моделей</h2>
            <span className="card__meta">
              {models === null
                ? ''
                : `${modelsCount(models.length)} · ${syncCount} из синхронизации, ${manualCount} вручную`}
            </span>
          </div>

          {list.status === 'loading' && (
            <div className="card__body">
              <p className="state__line" data-testid="models-state">
                Загрузка…
              </p>
            </div>
          )}

          {list.status === 'error' && (
            <div className="card__body">
              <div className="state__error">
                <p className="error" data-testid="models-error" role="alert">
                  {list.errorText}
                </p>
                <button
                  className="btn"
                  type="button"
                  data-testid="models-retry"
                  onClick={() => void load()}
                >
                  Повторить
                </button>
              </div>
            </div>
          )}

          {models !== null && models.length === 0 && (
            <div className="card__body">
              <p className="state__line" data-testid="models-empty">
                Пока нет моделей
              </p>
              <p className="state__hint">
                Синхронизация принесёт модели OpenCode и DSH в течение 5 минут. Вручную заводят
                модель с нужным вариантом или названием — кнопкой „Добавить модель“.
              </p>
            </div>
          )}

          {models !== null && models.length > 0 && (
            <>
              <div className="table__head table__head--model" role="presentation">
                <span>Модель</span>
                <span>Среда</span>
                <span>Провайдер / модель</span>
                <span>Вариант</span>
                <span>Источник</span>
                <span>Действия</span>
              </div>
              <ul className="table__body" data-testid="models-list">
                {models.map((model) => {
                  const providerModel = `${model.provider}/${model.model}`;
                  return (
                    <li
                      className="row row--model"
                      key={model.id}
                      data-testid="model-row"
                      data-model-name={model.name}
                      data-same={model.name === providerModel ? 'true' : undefined}
                    >
                      <div className="row__main">
                        <p className="row__name">{model.title}</p>
                        <p className="row__code">{model.name}</p>
                      </div>
                      <p className="model-runtime" data-testid="model-row-runtime">
                        {model.runtime}
                      </p>
                      <p className="row__repo">{providerModel}</p>
                      <p
                        className={
                          model.variant === null
                            ? 'model-variant model-variant--none'
                            : 'model-variant'
                        }
                      >
                        {model.variant ?? '—'}
                      </p>
                      <p
                        className={
                          model.source === 'manual'
                            ? 'model-source model-source--manual'
                            : 'model-source'
                        }
                        data-testid="model-source"
                      >
                        {model.source === 'manual' ? 'вручную' : 'синхронизация'}
                      </p>
                      <div className="model-actions">
                        {model.source === 'manual' ? (
                          <button
                            className="btn btn--row btn--row-danger"
                            type="button"
                            data-testid="model-delete"
                            onClick={() => setDialog({ kind: 'delete', model })}
                          >
                            Удалить
                          </button>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
              <p className="models-note">
                Синхронизация обновляет только записи своего рантайма — из OpenCode или из DSH;
                ручные она не трогает. Удалить можно только ручную модель — синхронизированная
                уйдёт, когда пропадёт в своём рантайме.
              </p>
            </>
          )}
        </section>
      </main>

      {dialog !== null && dialog.kind === 'create' && (
        <ModelFormDialog
          onClose={closeDialog}
          onSaved={() => {
            closeDialog();
            void load();
          }}
        />
      )}

      {dialog !== null && dialog.kind === 'delete' && (
        <ConfirmDialog
          testId="model-delete-confirm"
          title={`Удалить модель «${dialog.model.title}»?`}
          text={`Модель «${dialog.model.title}» (${dialog.model.name}) исчезнет из справочника. Ступени процесса, выбравшие её, при сохранении получат отказ, пока модель не выберут заново.`}
          submitLabel="Удалить"
          busyLabel="Удаляю…"
          onConfirm={async () => {
            await deleteModel(dialog.model.id);
            closeDialog();
            void load();
          }}
          onClose={closeDialog}
        />
      )}
    </>
  );
}
