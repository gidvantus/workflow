/**
 * Окно «Новая модель»: добавление ручной записи справочника.
 *
 * Поля — ровно те, что принимает `POST /api/models`: имя, провайдер, идентификатор,
 * вариант и название. Обязательные (`name`, `providerID`, `modelID`) проверяются до
 * отправки текстами контракта; пустые вариант и название в тело не попадают.
 * Отказ сервера (`409` дубль имени, `422` поля) показывается из `detail` дословно.
 * Пока запрос в полёте, все поля и обе кнопки выключены.
 */

import { useId, useState, type FormEvent } from 'react';

import { ApiError, UNREACHABLE_TEXT } from '../api/http';
import { createModel, type Model } from '../api/models';
import Dialog from './Dialog';

const NAME_MAX_LENGTH = 120;
const VARIANT_MAX_LENGTH = 80;
const TITLE_MAX_LENGTH = 120;

type InvalidField = 'name' | 'providerID' | 'modelID' | 'variant' | 'title' | null;

function invalidFieldFor(text: string): InvalidField {
  const lower = text.toLowerCase();
  if (lower.includes('имя') || lower.includes('имен')) {
    return 'name';
  }
  if (lower.includes('провайдер')) {
    return 'providerID';
  }
  if (lower.includes('идентификатор')) {
    return 'modelID';
  }
  if (lower.includes('вариант')) {
    return 'variant';
  }
  if (lower.includes('назван')) {
    return 'title';
  }
  return null;
}

type ModelFormDialogProps = {
  onClose: () => void;
  /** Успешное создание: окно закрывается, список перечитывается. */
  onSaved: (model: Model) => void;
};

export default function ModelFormDialog({ onClose, onSaved }: ModelFormDialogProps): JSX.Element {
  const formId = useId();
  const [name, setName] = useState('');
  const [providerID, setProviderID] = useState('');
  const [modelID, setModelID] = useState('');
  const [variant, setVariant] = useState('');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const invalidField = errorText === null ? null : invalidFieldFor(errorText);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) {
      return;
    }
    const trimmedName = name.trim();
    const trimmedProvider = providerID.trim();
    const trimmedModel = modelID.trim();
    if (trimmedName === '') {
      setErrorText('Укажите имя модели');
      return;
    }
    if (trimmedProvider === '') {
      setErrorText('Укажите провайдера модели');
      return;
    }
    if (trimmedModel === '') {
      setErrorText('Укажите идентификатор модели');
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
      const trimmedVariant = variant.trim();
      const trimmedTitle = title.trim();
      const saved = await createModel({
        name: trimmedName,
        providerID: trimmedProvider,
        modelID: trimmedModel,
        ...(trimmedVariant !== '' ? { variant: trimmedVariant } : {}),
        ...(trimmedTitle !== '' ? { title: trimmedTitle } : {}),
      });
      onSaved(saved);
    } catch (error) {
      setErrorText(error instanceof ApiError ? error.message : UNREACHABLE_TEXT);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      testId="model-form"
      title="Новая модель"
      onClose={onClose}
      busy={busy}
      actions={
        <>
          <button
            className="btn"
            type="button"
            data-testid="model-form-cancel"
            onClick={onClose}
            disabled={busy}
          >
            Отмена
          </button>
          <button
            className="btn btn--dark"
            type="submit"
            form={formId}
            data-testid="model-form-submit"
            disabled={busy}
          >
            {busy ? 'Добавляю…' : 'Добавить модель'}
          </button>
        </>
      }
    >
      <form className="dialog__form" id={formId} onSubmit={(event) => void handleSubmit(event)}>
        <div className="field field--machine">
          <label className="field__label" htmlFor={`${formId}-name`}>
            Имя модели
          </label>
          <input
            className="field__input"
            id={`${formId}-name`}
            type="text"
            autoComplete="off"
            required
            maxLength={NAME_MAX_LENGTH}
            value={name}
            disabled={busy}
            aria-invalid={invalidField === 'name'}
            onChange={(event) => setName(event.target.value)}
            data-testid="model-form-name"
          />
          <span className="field__hint">
            Имя, по которому модель выбирается на ступени процесса; уникально в справочнике.
          </span>
        </div>

        <div className="field field--machine">
          <label className="field__label" htmlFor={`${formId}-provider`}>
            Провайдер
          </label>
          <input
            className="field__input"
            id={`${formId}-provider`}
            type="text"
            autoComplete="off"
            required
            value={providerID}
            disabled={busy}
            aria-invalid={invalidField === 'providerID'}
            onChange={(event) => setProviderID(event.target.value)}
            data-testid="model-form-provider"
          />
        </div>

        <div className="field field--machine">
          <label className="field__label" htmlFor={`${formId}-model`}>
            Идентификатор модели
          </label>
          <input
            className="field__input"
            id={`${formId}-model`}
            type="text"
            autoComplete="off"
            required
            value={modelID}
            disabled={busy}
            aria-invalid={invalidField === 'modelID'}
            onChange={(event) => setModelID(event.target.value)}
            data-testid="model-form-model"
          />
        </div>

        <div className="field field--machine">
          <label className="field__label" htmlFor={`${formId}-variant`}>
            Вариант
          </label>
          <input
            className="field__input"
            id={`${formId}-variant`}
            type="text"
            autoComplete="off"
            maxLength={VARIANT_MAX_LENGTH}
            value={variant}
            disabled={busy}
            aria-invalid={invalidField === 'variant'}
            onChange={(event) => setVariant(event.target.value)}
            data-testid="model-form-variant"
          />
          <span className="field__hint">Необязательно: например fast или high.</span>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={`${formId}-title`}>
            Название
          </label>
          <input
            className="field__input"
            id={`${formId}-title`}
            type="text"
            autoComplete="off"
            maxLength={TITLE_MAX_LENGTH}
            value={title}
            disabled={busy}
            aria-invalid={invalidField === 'title'}
            onChange={(event) => setTitle(event.target.value)}
            data-testid="model-form-title"
          />
          <span className="field__hint">Подпись для экрана; пусто — берётся имя модели.</span>
        </div>
      </form>

      {errorText !== null && (
        <p className="error" data-testid="model-form-error" role="alert">
          {errorText}
        </p>
      )}
    </Dialog>
  );
}
