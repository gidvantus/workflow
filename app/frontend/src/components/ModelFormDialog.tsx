/**
 * Окно «Новая модель»: добавление ручной записи справочника.
 *
 * Поля — ровно те, что принимает `POST /api/models`: имя, среда запуска (`opencode`
 * или `dsh`), провайдер, идентификатор модели, вариант и название. Обязательные
 * (`name`, `runtime`, `provider`, `model`) проверяются до отправки текстами контракта;
 * пустые вариант и название в тело не попадают. Отказ сервера (`409` дубль имени,
 * `422` поля) показывается из `detail` дословно. Пока запрос в полёте, все поля и
 * обе кнопки выключены.
 */

import { useId, useState, type FormEvent } from 'react';

import { ApiError, UNREACHABLE_TEXT } from '../api/http';
import {
  MODEL_RUNTIMES,
  MODEL_RUNTIME_TITLES,
  createModel,
  type Model,
  type ModelRuntime,
} from '../api/models';
import Dialog from './Dialog';

const NAME_MAX_LENGTH = 120;
const VARIANT_MAX_LENGTH = 80;
const TITLE_MAX_LENGTH = 120;

type InvalidField = 'name' | 'runtime' | 'provider' | 'model' | 'variant' | 'title' | null;

function invalidFieldFor(text: string): InvalidField {
  const lower = text.toLowerCase();
  if (lower.includes('имя') || lower.includes('имен')) {
    return 'name';
  }
  if (lower.includes('сред')) {
    return 'runtime';
  }
  if (lower.includes('провайдер')) {
    return 'provider';
  }
  if (lower.includes('идентификатор')) {
    return 'model';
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
  const [runtime, setRuntime] = useState<ModelRuntime>('opencode');
  const [provider, setProvider] = useState('');
  const [model, setModel] = useState('');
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
    const trimmedProvider = provider.trim();
    const trimmedModel = model.trim();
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
        runtime,
        provider: trimmedProvider,
        model: trimmedModel,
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
            Уникальное имя записи. Им модель выбирается на ступени процесса.
          </span>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={`${formId}-runtime`}>
            Среда
          </label>
          <select
            className="field__select"
            id={`${formId}-runtime`}
            value={runtime}
            disabled={busy}
            aria-invalid={invalidField === 'runtime'}
            onChange={(event) => setRuntime(event.target.value as ModelRuntime)}
            data-testid="model-form-runtime"
          >
            {MODEL_RUNTIMES.map((option) => (
              <option key={option} value={option}>
                {MODEL_RUNTIME_TITLES[option]}
              </option>
            ))}
          </select>
          <span className="field__hint">
            Кто запускает модель: OpenCode или DSH. Ступень сможет выбрать только модели среды
            своего агента.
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
            value={provider}
            disabled={busy}
            aria-invalid={invalidField === 'provider'}
            onChange={(event) => setProvider(event.target.value)}
            data-testid="model-form-provider"
          />
          <span className="field__hint">
            Провайдер модели в выбранной среде — providerID в OpenCode или id провайдера в DSH,
            например anthropic.
          </span>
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
            value={model}
            disabled={busy}
            aria-invalid={invalidField === 'model'}
            onChange={(event) => setModel(event.target.value)}
            data-testid="model-form-model"
          />
          <span className="field__hint">
            Идентификатор модели в выбранной среде — modelID в OpenCode или id модели в DSH,
            например claude-sonnet-4-5.
          </span>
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
          <span className="field__hint">Необязательно. Пусто — вариант модели по умолчанию.</span>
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
          <span className="field__hint">
            Необязательно. Пусто — в списке показывается имя модели.
          </span>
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
