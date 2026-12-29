/**
 * Карточка «Куда идёт расход» на вкладке «Расходы» — под журналом, отдельной карточкой.
 *
 * Отчёт — самостоятельный слой: он показывает токены и шаги OpenCode по категориям
 * действий, агентам (с категориями и детализацией shell) и дням и не заменяет журнал.
 * Ошибка отчёта не скрывает журнал, а ошибка журнала не скрывает отчёт: каждый запрос
 * живёт своим состоянием на странице.
 *
 * Числа приходят с сервера готовыми: итог, шаги, токены, четыре счётчика и доля строки.
 * Фронт только переводит долю в проценты (`share * 100`, один знак после запятой, запятая
 * и пробел перед `%`) и печатает количества через `formatTokens`; своих сумм долей и
 * пересчётов у него нет. Сумма четырёх счётчиков (`tokensTotal`) — только для прежних
 * `*-tokens`: сервер уже посчитал по ней `share`.
 *
 * Состояния: загрузка (`Загрузка…`), ошибка с дословным `detail` и «Повторить», пусто
 * без фильтра («Пока нет разбивки по категориям») и с активным фильтром («За выбранный
 * период разбивки нет»). `404 Проект не найден` приходит тем же текстом, что у журнала.
 */

import type { Agent } from '../api/agents';
import type {
  UsageAgentRow,
  UsageReport,
  UsageReportTokens,
} from '../api/usageReport';
import { formatSpentOn, formatTokens } from '../format';
import AgentBadge from './AgentBadge';

/** Метки категорий действий: ключи приходят из API, подписи — для человека. */
const CATEGORY_TITLES: Record<string, string> = {
  research: 'Поиск и чтение файлов',
  edit: 'Правка файлов',
  shell: 'Команды shell',
  github: 'GitHub',
  skill: 'Скиллы',
  web: 'Интернет',
  subagent: 'Субагенты',
  answer: 'Ответы и рассуждения',
  other: 'Прочее',
};

/** Метки видов shell-действий; незнакомый ключ показывается как есть. */
const SHELL_ACTION_TITLES: Record<string, string> = {
  read: 'Чтение',
  write: 'Запись',
  utility: 'Вызов утилиты',
  other: 'Прочее',
};

/** Четыре счётчика токенов: ключ ответа, подпись и суффикс `data-testid`. */
type TokenKey = keyof UsageReportTokens;
const TOKEN_FIELDS: ReadonlyArray<{
  key: TokenKey;
  label: string;
  testSuffix: string;
}> = [
  { key: 'in', label: 'Вход', testSuffix: 'in' },
  { key: 'out', label: 'Выход', testSuffix: 'out' },
  { key: 'cacheRead', label: 'Кэш-чтение', testSuffix: 'cache-read' },
  { key: 'cacheWrite', label: 'Кэш-запись', testSuffix: 'cache-write' },
];

/** Подпись категории по ключу; незнакомый ключ показывается как есть. */
function categoryTitle(category: string): string {
  return CATEGORY_TITLES[category] ?? category;
}

/** Подпись вида shell-действия по ключу; незнакомый ключ показывается как есть. */
function shellActionTitle(action: string): string {
  return SHELL_ACTION_TITLES[action] ?? action;
}

/** Сумма четырёх счётчиков для прежних `*-tokens`: сервер отдаёт готовый объём в доле. */
function tokensTotal(tokens: UsageReportTokens): number {
  return tokens.in + tokens.out + tokens.cacheRead + tokens.cacheWrite;
}

/** Доля из ответа (0..1) в проценты для показа: `0.572` → `57,2 %`. */
function formatShare(share: number): string {
  return `${(share * 100).toFixed(1).replace('.', ',')} %`;
}

/** Шапка группы колонок с подписями четырёх видов токенов. */
function TokenColumnLabels(): JSX.Element {
  return (
    <span className="usage-report__cols-tokens">
      {TOKEN_FIELDS.map((field) => (
        <span key={field.key}>{field.label}</span>
      ))}
    </span>
  );
}

/** Четыре счётчика строки или итога; `testIdPrefix` даёт `…-in`, `…-out` и кэш. */
function TokenMix({
  tokens,
  testIdPrefix,
}: {
  tokens: UsageReportTokens;
  testIdPrefix: string;
}): JSX.Element {
  return (
    <span className="usage-token-mix">
      {TOKEN_FIELDS.map((field) => (
        <span className="usage-token" key={field.key}>
          <span className="usage-token__label">{field.label}</span>
          <span className="usage-token__value" data-testid={`${testIdPrefix}-${field.testSuffix}`}>
            {formatTokens(tokens[field.key])}
          </span>
        </span>
      ))}
    </span>
  );
}

type ProjectUsageReportProps = {
  /** Готовый отчёт; `null` — ещё не прочитан или ошибка. */
  report: UsageReport | null;
  loading: boolean;
  /** Текст отказа дословно из `detail`; `null` — отказа нет. */
  errorText: string | null;
  /** Активен хотя бы один край фильтра «С/По» журнала. */
  filterActive: boolean;
  /** Живые агенты справочника: известным кодам рисуется `AgentBadge`. */
  agents: Agent[];
  onRetry: () => void;
};

export default function ProjectUsageReport({
  report,
  loading,
  errorText,
  filterActive,
  agents,
  onRetry,
}: ProjectUsageReportProps): JSX.Element {
  const agentsByCode = new Map(agents.map((agent) => [agent.code, agent]));
  const ready = !loading && errorText === null && report !== null;
  const empty = report !== null && report.by_category.length === 0;

  return (
    <section className="card usage-report" data-testid="usage-report" aria-label="Куда идёт расход">
      <div className="card__head usage-report__top">
        <div className="usage-report__titles">
          <h2 className="card__title">Куда идёт расход</h2>
          <p className="usage-report__sub">
            {`OpenCode · по категориям действий · ${
              filterActive ? 'за выбранный период' : 'за всё время'
            }`}
          </p>
        </div>
      </div>

      {loading && (
        <div className="card__body">
          <p className="state__line" data-testid="usage-report-state" aria-live="polite">
            Загрузка…
          </p>
        </div>
      )}

      {!loading && errorText !== null && (
        <div className="card__body">
          <div className="state__error">
            <p className="error" role="alert" data-testid="usage-report-error">
              {errorText}
            </p>
            <button
              className="btn"
              type="button"
              data-testid="usage-report-retry"
              onClick={onRetry}
            >
              Повторить
            </button>
          </div>
        </div>
      )}

      {ready && empty && (
        <div className="card__body" data-testid="usage-report-empty">
          {filterActive ? (
            <>
              <p className="state__line">За выбранный период разбивки нет</p>
              <p className="state__hint">Сбросьте фильтр в шапке журнала, чтобы увидеть всё время.</p>
            </>
          ) : (
            <>
              <p className="state__line">Пока нет разбивки по категориям</p>
              <p className="state__hint">
                Она появится, когда сборщик OpenCode пришлёт первый суточный снимок действий.
              </p>
            </>
          )}
        </div>
      )}

      {ready && report !== null && !empty && (
        <>
          <div className="usage-report__summary">
            <div className="usage-report__lead">
              <div className="usage-report__metric">
                <span className="usage-report__metric-label">Токенов</span>
                <span className="usage-report__value" data-testid="usage-report-total">
                  {formatTokens(tokensTotal(report.totals.tokens))}
                </span>
              </div>
              <div className="usage-report__metric">
                <span className="usage-report__metric-label">Шагов</span>
                <span
                  className="usage-report__value usage-report__value--steps"
                  data-testid="usage-report-steps"
                >
                  {formatTokens(report.totals.steps)}
                </span>
              </div>
            </div>
            <TokenMix tokens={report.totals.tokens} testIdPrefix="usage-report-total" />
            <p className="usage-report__note">
              Токены, не деньги. Объём — вход, выход и кэш; доля считается от объёма токенов,
              поэтому не сверяется с суммами журнала.
            </p>
          </div>

          <div className="usage-report__block">
            <h3 className="usage-report__block-title">По категориям действий</h3>
            <div className="usage-report__cols usage-report__cols--category" role="presentation">
              <span>Категория</span>
              <span>Шаги</span>
              <span>Всего</span>
              <span>Доля</span>
              <TokenColumnLabels />
            </div>
            <ul className="table__body">
              {report.by_category.map((row) => (
                <li
                  className="usage-row usage-row--category"
                  data-testid="usage-report-category"
                  key={row.category}
                >
                  <span className="usage-row__name" data-testid="usage-report-category-name">
                    {categoryTitle(row.category)}
                  </span>
                  <span className="usage-row__steps">
                    <span className="usage-row__label">шаги</span>
                    <span data-testid="usage-report-category-steps">
                      {formatTokens(row.steps)}
                    </span>
                  </span>
                  <span className="usage-row__tokens">
                    <span className="usage-row__label">токены</span>
                    <span data-testid="usage-report-category-tokens">
                      {formatTokens(tokensTotal(row.tokens))}
                    </span>
                  </span>
                  <span className="usage-row__share" data-testid="usage-report-category-share">
                    <span className="usage-bar" aria-hidden="true">
                      <span className="usage-bar__fill" style={{ width: `${row.share * 100}%` }} />
                    </span>
                    <span className="usage-row__share-value">{formatShare(row.share)}</span>
                  </span>
                  <TokenMix tokens={row.tokens} testIdPrefix="usage-report-category" />
                </li>
              ))}
            </ul>
          </div>

          <div className="usage-report__block">
            <h3 className="usage-report__block-title">По агентам</h3>
            <div className="usage-report__cols usage-report__cols--agent" role="presentation">
              <span>Агент</span>
              <span>Шаги</span>
              <span>Всего</span>
              <span>Доля</span>
              <TokenColumnLabels />
            </div>
            <ul className="table__body usage-report__agents">
              {report.by_agent.map((row) => (
                <AgentGroup key={row.agent} row={row} agent={agentsByCode.get(row.agent)} />
              ))}
            </ul>
          </div>

          <div className="usage-report__block">
            <h3 className="usage-report__block-title">По дням</h3>
            <div className="usage-report__cols usage-report__cols--day" role="presentation">
              <span>Дата</span>
              <span>Шаги</span>
              <span>Всего</span>
              <TokenColumnLabels />
            </div>
            <ul className="table__body">
              {report.by_day.map((row) => (
                <li
                  className="usage-row usage-row--day"
                  data-testid="usage-report-day"
                  key={row.spent_on}
                >
                  <span className="usage-row__date" data-testid="usage-report-day-date">
                    {formatSpentOn(row.spent_on)}
                  </span>
                  <span className="usage-row__steps">
                    <span className="usage-row__label">шаги</span>
                    <span data-testid="usage-report-day-steps">{formatTokens(row.steps)}</span>
                  </span>
                  <span className="usage-row__tokens">
                    <span className="usage-row__label">токены</span>
                    <span data-testid="usage-report-day-tokens">
                      {formatTokens(tokensTotal(row.tokens))}
                    </span>
                  </span>
                  <TokenMix tokens={row.tokens} testIdPrefix="usage-report-day" />
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </section>
  );
}

/** Раскрывающаяся группа агента: шапка, категории агента и детализация shell. */
function AgentGroup({
  row,
  agent,
}: {
  row: UsageAgentRow;
  agent: Agent | undefined;
}): JSX.Element {
  const hasShellCategory = row.by_category.some((category) => category.category === 'shell');
  return (
    <li className="usage-agent" data-testid="usage-report-agent">
      <details className="usage-agent__details">
        <summary
          className="usage-row usage-row--agent usage-agent__summary"
          data-testid="usage-report-agent-toggle"
        >
          <span className="usage-row__agent" data-testid="usage-report-agent-name">
            {agent === undefined ? (
              <span className="source-code">{row.agent}</span>
            ) : (
              <AgentBadge code={row.agent} title={agent.title} color={agent.color} />
            )}
          </span>
          <span className="usage-row__steps">
            <span className="usage-row__label">шаги</span>
            <span data-testid="usage-report-agent-steps">{formatTokens(row.steps)}</span>
          </span>
          <span className="usage-row__tokens">
            <span className="usage-row__label">токены</span>
            <span data-testid="usage-report-agent-tokens">
              {formatTokens(tokensTotal(row.tokens))}
            </span>
          </span>
          <span className="usage-row__share" data-testid="usage-report-agent-share">
            {formatShare(row.share)}
          </span>
          <TokenMix tokens={row.tokens} testIdPrefix="usage-report-agent" />
        </summary>
        <div className="usage-agent__content">
          {row.by_category.length > 0 && (
            <section className="usage-agent__subsection" aria-label="Категории агента">
              <h4 className="usage-agent__subtitle">Категории агента</h4>
              <div className="usage-nested">
                <div
                  className="usage-report__cols usage-report__cols--nested"
                  role="presentation"
                >
                  <span>Категория</span>
                  <span>Шаги</span>
                  <span>Всего</span>
                  <span>Доля</span>
                  <TokenColumnLabels />
                </div>
                <ul className="table__body">
                  {row.by_category.map((category) => (
                    <li
                      className="usage-row usage-row--nested"
                      data-testid="usage-report-agent-category"
                      key={category.category}
                    >
                      <span
                        className="usage-row__name"
                        data-testid="usage-report-agent-category-name"
                      >
                        {categoryTitle(category.category)}
                      </span>
                      <span className="usage-row__steps">
                        <span className="usage-row__label">шаги</span>
                        <span data-testid="usage-report-agent-category-steps">
                          {formatTokens(category.steps)}
                        </span>
                      </span>
                      <span className="usage-row__tokens">
                        <span className="usage-row__label">токены</span>
                        <span data-testid="usage-report-agent-category-tokens">
                          {formatTokens(tokensTotal(category.tokens))}
                        </span>
                      </span>
                      <span
                        className="usage-row__share"
                        data-testid="usage-report-agent-category-share"
                      >
                        {formatShare(category.share)}
                      </span>
                      <TokenMix
                        tokens={category.tokens}
                        testIdPrefix="usage-report-agent-category"
                      />
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          )}

          {row.shell_actions.length > 0 && (
            <section className="usage-agent__subsection" aria-label="Детализация shell">
              <h4 className="usage-agent__subtitle">Детализация shell</h4>
              <div className="usage-nested">
                <div
                  className="usage-report__cols usage-report__cols--nested"
                  role="presentation"
                >
                  <span>Вид действия</span>
                  <span>Шаги</span>
                  <span>Всего</span>
                  <span>Доля</span>
                  <TokenColumnLabels />
                </div>
                <ul className="table__body">
                  {row.shell_actions.map((action) => (
                    <li
                      className="usage-row usage-row--nested"
                      data-testid="usage-report-shell-action"
                      key={action.action}
                    >
                      <span
                        className="usage-row__name"
                        data-testid="usage-report-shell-action-name"
                      >
                        {shellActionTitle(action.action)}
                      </span>
                      <span className="usage-row__steps">
                        <span className="usage-row__label">шаги</span>
                        <span data-testid="usage-report-shell-action-steps">
                          {formatTokens(action.steps)}
                        </span>
                      </span>
                      <span className="usage-row__tokens">
                        <span className="usage-row__label">токены</span>
                        <span data-testid="usage-report-shell-action-tokens">
                          {formatTokens(tokensTotal(action.tokens))}
                        </span>
                      </span>
                      <span className="usage-row__share" data-testid="usage-report-shell-action-share">
                        {formatShare(action.share)}
                      </span>
                      <TokenMix
                        tokens={action.tokens}
                        testIdPrefix="usage-report-shell-action"
                      />
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          )}

          {row.shell_actions.length === 0 && hasShellCategory && (
            <p className="usage-agent__empty-shell" data-testid="usage-report-shell-empty">
              Детализации shell пока нет
            </p>
          )}
        </div>
      </details>
    </li>
  );
}
