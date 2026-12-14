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
 * Направление меню выбирается по месту: вниз, а если до низа карточки его не хватает —
 * вверх. Пока меню открыто, карточка получает `data-menu-open` и не обрезает его по своим
 * границам, поэтому пункты видны и доступны мышью у любой строки, а не только у последней.
 * На узком экране правило `index.css` всё равно раскрывает меню вверх во всю ширину строки.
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
  // Направление меню выбирается по замеру: снизу до низа карточки места может не хватить
  // не только у последней строки — правило `.row:last-child` спасало лишь её, и меню
  // предпоследней строки обрезалось `overflow: hidden` карточки.
  const [menuUp, setMenuUp] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);
  const kebabRef = useRef<HTMLButtonElement>(null);
  const firstItemRef = useRef<HTMLButtonElement>(null);

  // Карточка обрезает содержимое по своим границам, поэтому пока меню открыто, она
  // показывает его наружу (`.card[data-menu-open='true']` в `index.css`). Атрибут снимается
  // при закрытии: карточка снова обрезает, как и раньше.
  useEffect(() => {
    const card = actionsRef.current?.closest('.card');
    if (!(card instanceof HTMLElement)) {
      return;
    }
    if (menuOpen) {
      card.dataset.menuOpen = 'true';
    } else {
      delete card.dataset.menuOpen;
    }
    return () => {
      delete card.dataset.menuOpen;
    };
  }, [menuOpen]);

  /** Открыть меню вверх, если до низа карточки места меньше, чем до её верха. */
  function toggleMenu(): void {
    if (menuOpen) {
      setMenuOpen(false);
      return;
    }
    const actions = actionsRef.current;
    if (actions !== null) {
      const rect = actions.getBoundingClientRect();
      const cardRect = actions.closest('.card')?.getBoundingClientRect();
      const boundaryTop = cardRect?.top ?? 0;
      const boundaryBottom = cardRect?.bottom ?? window.innerHeight;
      // Высота пункта с отступами меню: оценка нужна до отрисовки, замер после открытия
      // потребовал бы второго кадра и дал бы мигание направления.
      const height = items.length * 29 + 8;
      const spaceBelow = boundaryBottom - rect.bottom;
      const spaceAbove = rect.top - boundaryTop;
      setMenuUp(spaceBelow < height && spaceAbove > spaceBelow);
    }
    setMenuOpen(true);
  }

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
        onClick={toggleMenu}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <circle cx="3.5" cy="8" r="1.15" />
          <circle cx="8" cy="8" r="1.15" />
          <circle cx="12.5" cy="8" r="1.15" />
        </svg>
      </button>
      {menuOpen && (
        <div className={menuUp ? 'menu menu--up' : 'menu'} role="menu" aria-label={label}>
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
