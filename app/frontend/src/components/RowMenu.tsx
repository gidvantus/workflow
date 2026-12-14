/**
 * «⋯»-меню действий строки таблицы — тот же паттерн, что у `ProjectList`.
 *
 * Строка списка открывает страницу по клику, поэтому действия живут отдельно: клик по
 * «⋯» и по пунктам меню страницу не открывает (всплывание останавливается на
 * контейнере). Клавиатура: Enter/Space открывают меню, фокус уходит на первый пункт,
 * Escape и клик вне меню закрывают, фокус возвращается на «⋯». Перед запуском действия
 * фокус тоже возвращается на «⋯»: окно, которое откроет пункт, запомнит её как точку
 * возврата, иначе после Esc он ушёл бы на `<body>`.
 *
 * Разметка и стили — существующие `.row__actions`, `.kebab` и `.menu`; на узком экране
 * меню раскрывается вверх во всю ширину строки (см. `index.css`).
 */

import { useEffect, useRef, useState } from 'react';

/** Пункт меню: `testId` — контракт приёмки, `danger` — красный пункт удаления. */
export type RowMenuItem = {
  testId: string;
  label: string;
  danger?: boolean;
  onSelect: () => void;
};

type RowMenuProps = {
  /** `data-testid` кнопки «⋯» — по ней меню открывают. */
  testId: string;
  /** Доступное имя меню и кнопки: «Действия с ролью …». */
  label: string;
  items: RowMenuItem[];
};

export default function RowMenu({ testId, label, items }: RowMenuProps): JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);
  const kebabRef = useRef<HTMLButtonElement>(null);
  const firstItemRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!menuOpen) {
      return;
    }
    firstItemRef.current?.focus();

    function handleMouseDown(event: MouseEvent): void {
      const actions = actionsRef.current;
      if (actions === null || !(event.target instanceof Node)) {
        return;
      }
      if (!actions.contains(event.target)) {
        setMenuOpen(false);
      }
    }

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        setMenuOpen(false);
        kebabRef.current?.focus();
      }
    }

    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  return (
    <div className="row__actions" ref={actionsRef} onClick={(event) => event.stopPropagation()}>
      <button
        ref={kebabRef}
        className="kebab"
        type="button"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={label}
        data-testid={testId}
        onClick={() => setMenuOpen((open) => !open)}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <circle cx="3.5" cy="8" r="1.15" />
          <circle cx="8" cy="8" r="1.15" />
          <circle cx="12.5" cy="8" r="1.15" />
        </svg>
      </button>
      {menuOpen && (
        <div className="menu" role="menu" aria-label={label}>
          {items.map((item, index) => (
            <button
              key={item.testId}
              ref={index === 0 ? firstItemRef : undefined}
              className={item.danger === true ? 'menu__item menu__item--delete' : 'menu__item'}
              type="button"
              role="menuitem"
              data-testid={item.testId}
              onClick={() => {
                setMenuOpen(false);
                kebabRef.current?.focus();
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
