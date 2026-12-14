/**
 * График расходов по дням для обзора «Расходы» (#134).
 *
 * Один SVG без chart-библиотеки: дни из `daily` ставятся по календарю (`min…max`),
 * поэтому день без строк даёт пропуск, а не сдвигает соседей. Высота столбика
 * пропорциональна сумме дня. Цвет — один (`--ink`): смысл несёт высота и текст, а не
 * оттенок.
 *
 * Текст живёт не только в картинке: у каждого столбика есть `<title>` «10 дек 2026 —
 * 96,40 $», у SVG — `aria-label` с периодом, итогом и максимумом, подписи оси — HTML-
 * строка под картинкой (в SVG они ломались бы при сжатии).
 */

import type { DailyTotal } from '../api/expenses';
import { formatCost, formatSpentOn } from '../format';

type ExpensesChartProps = {
  /** Суммы по дням: только дни со строками, по возрастанию. */
  daily: DailyTotal[];
  /** Итог периода — для `aria-label`. */
  periodTotal: string;
};

const VIEW_WIDTH = 900;
const VIEW_HEIGHT = 132;
const BASELINE = 131.5;
const MAX_BAR_HEIGHT = 120;
const DAY_MS = 86_400_000;

/** День `ГГГГ-ММ-ДД` в миллисекундах UTC или `null`, если строка не разобрана. */
function dayMs(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (match === null) {
    return null;
  }
  const [, year = '', month = '', day = ''] = match;
  const time = Date.UTC(Number(year), Number(month) - 1, Number(day));
  return Number.isFinite(time) ? time : null;
}

/** Короткая подпись оси: `10 дек 2026` → `10 дек`. */
function shortDate(value: string): string {
  return formatSpentOn(value).replace(/ \d{4}$/, '');
}

export default function ExpensesChart({ daily, periodTotal }: ExpensesChartProps): JSX.Element {
  const amounts = daily.map((item) => {
    const parsed = Number(item.amount);
    return Number.isFinite(parsed) ? parsed : 0;
  });
  const maximum = Math.max(...amounts, 0);
  const scale = maximum > 0 ? maximum : 1;
  const first = daily[0];
  const last = daily[daily.length - 1];

  // Дни ставим по календарю, когда все даты разобраны: так пропущенный день оставляет
  // пустое место. Неразборчивая дата — запасной вариант «по порядку», лишь бы не падать.
  const times = daily.map((item) => dayMs(item.date));
  const parseable = times.every((time): time is number => time !== null);
  const minTime = parseable ? Math.min(...times) : 0;
  const span = parseable ? Math.max(...times) - minTime : 0;
  const slots = parseable ? Math.round(span / DAY_MS) + 1 : daily.length;
  const slotWidth = VIEW_WIDTH / slots;

  const bars = daily.map((item, index) => {
    const amount = amounts[index] ?? 0;
    const offset = parseable ? Math.round(((times[index] ?? minTime) - minTime) / DAY_MS) : index;
    const width = Math.max(2, Math.min(36, slotWidth * 0.48));
    const height = (amount / scale) * MAX_BAR_HEIGHT;
    const x = slotWidth * offset + (slotWidth - width) / 2;
    const y = BASELINE - height;
    return { key: item.date, x, y, width, height, amount: item.amount, date: item.date };
  });

  const peak = daily.reduce<DailyTotal | null>(
    (best, item) => (best === null || Number(item.amount) > Number(best.amount) ? item : best),
    null,
  );

  const spanLabel =
    parseable && slots === 1
      ? `за ${formatSpentOn(first?.date ?? '')}`
      : `с ${formatSpentOn(first?.date ?? '')} по ${formatSpentOn(last?.date ?? '')}`;
  const ariaLabel = `Расходы по дням ${spanLabel}: всего ${formatCost(periodTotal)}${
    peak === null ? '' : `, максимум ${formatCost(peak.amount)} — ${formatSpentOn(peak.date)}`
  }`;

  return (
    <div className="daily">
      <div className="daily__head">
        <h2 className="daily__title">По дням</h2>
        {peak !== null && (
          <p className="daily__peak">
            Максимум {formatCost(peak.amount)} — {shortDate(peak.date)}
          </p>
        )}
      </div>
      <svg
        className="daily__plot"
        viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={ariaLabel}
      >
        <line x1="0" y1={BASELINE} x2={VIEW_WIDTH} y2={BASELINE} />
        {bars.map((bar) => (
          <rect
            key={bar.key}
            x={bar.x}
            y={bar.y}
            width={bar.width}
            height={Math.max(bar.height, 0)}
            rx="2"
          >
            <title>
              {formatSpentOn(bar.date)} — {formatCost(bar.amount)}
            </title>
          </rect>
        ))}
      </svg>
      <div className="daily__axis" aria-hidden="true">
        {first !== undefined && <span>{shortDate(first.date)}</span>}
        {last !== undefined && last.date !== first?.date && <span>{shortDate(last.date)}</span>}
      </div>
    </div>
  );
}
