/**
 * Подпись агента цветом: точка палитры и название (или код, если названия нет).
 *
 * Один компонент на все места, где агент появляется рядом с чужим текстом — строка
 * журнала, сессия смены, блок карты. Цвет приходит ключом палитры и раскрашивает точку
 * классом `agent-color--<ключ>`; классы оттенков живут в `index.css`, поэтому второй
 * копии цветов в компонентах нет. Незнакомый код (агента удалили) остаётся серым — код
 * показывается как есть, а не пропадает из записи.
 */

import type { AgentColor } from '../api/agents';

type AgentBadgeProps = {
  /** Код агента: он есть у любой записи, даже если агента уже нет в справочнике. */
  code: string;
  /** Название живого агента; без него показывается код. */
  title?: string;
  /** Ключ палитры; `null`/отсутствие — нейтральный серый. */
  color?: AgentColor | null;
  /** Уменьшенный вариант для карты и плотных строк. */
  compact?: boolean;
  testId?: string;
};

export default function AgentBadge({
  code,
  title,
  color,
  compact = false,
  testId = 'agent-badge',
}: AgentBadgeProps): JSX.Element {
  const name = title === undefined || title.trim() === '' ? code : title;
  return (
    <span
      className={`agent-badge agent-color--${color ?? 'slate'}${
        compact ? ' agent-badge--compact' : ''
      }`}
      data-testid={testId}
      data-agent-code={code}
      title={`${name} (${code})`}
    >
      <span className="agent-badge__dot" aria-hidden="true" />
      <span className="agent-badge__name">{name}</span>
    </span>
  );
}
