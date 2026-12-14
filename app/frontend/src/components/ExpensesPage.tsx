/**
 * Раздел «Расходы»: обзор журнала всех живых проектов (#134).
 *
 * Один серверный запрос `GET /api/expenses` отдаёт обе половины журнала (ручные записи
 * и смены) с итогами и суммами по дням; фронт деньги не считает и строки не
 * пересортировывает. Управление расходами (запись, цены, пересчёт, удаление, «Сессии»)
 * остаётся на вкладке «Расходы» страницы проекта — здесь только чтение.
 *
 * Фильтр проекта и периода перечитывает данные с сервера. Быстрая смена фильтров не
 * должна перетирать новый ответ старым: у каждого запроса есть номер, и результат
 * применяется, только если он последний (`requestRef`).
 *
 * Состояния: загрузка, пусто без фильтра и с фильтром, ошибка с дословным `detail` и
 * «Повторить». В загрузке и ошибке итогов, счётчика и графика нет; ошибка
 * `GET /api/projects` показывается тем же блоком, а фильтр не рисуется.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { listAgents, type Agent } from '../api/agents';
import {
  listOverviewExpenses,
  type DailyTotal,
  type JournalTokens,
  type OverviewExpenseJournal,
  type OverviewJournalEntry,
} from '../api/expenses';
import { ApiError, UNREACHABLE_TEXT } from '../api/http';
import { listProjects, type Project } from '../api/projects';
import { formatCost, formatSpentOn, formatTokens } from '../format';
import AgentBadge from './AgentBadge';
import ExpensesChart from './ExpensesChart';

type ProjectsState =
  | { status: 'loading' }
  | { status: 'ready'; projects: Project[] }
  | { status: 'error'; errorText: string };

type JournalState =
  | { status: 'loading' }
  | { status: 'ready'; journal: OverviewExpenseJournal }
  | { status: 'error'; errorText: string };

type Filter = { projectId: number | null; from: string; to: string };

const EMPTY_FILTER: Filter = { projectId: null, from: '', to: '' };

/** Запись в русском счёте: «1 запись», «2 записи», «7 записей». */
function entriesLabel(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) {
    return `${count} запись`;
  }
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return `${count} записи`;
  }
  return `${count} записей`;
}

/** Сессия в русском счёте: «1 сессия», «3 сессии», «8 сессий». */
function sessionsLabel(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) {
    return `${count} сессия`;
  }
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return `${count} сессии`;
  }
  return `${count} сессий`;
}

/** Сумма четырёх видов токенов — только для показа, сумма денег остаётся серверной. */
function tokensTotal(tokens: JournalTokens): number {
  return tokens.in + tokens.out + tokens.cacheRead + tokens.cacheWrite;
}

type OverviewRowProps = {
  entry: OverviewJournalEntry;
  agentsByCode: Map<string, Agent>;
};

/** Строка обзора: дата, проект, источник, токены и сумма. Действий в строке нет. */
function OverviewRow({ entry, agentsByCode }: OverviewRowProps): JSX.Element {
  const isShift = entry.kind === 'shift';
  const sourceAgent = entry.agent_code === undefined ? undefined : agentsByCode.get(entry.agent_code);
  return (
    <li className="journal-row journal-row--overview" data-testid="expenses-page-item">
      <div className="journal-row__when">
        <p className="journal-row__date" data-testid="expenses-page-item-date">
          {formatSpentOn(entry.spent_on)}
        </p>
      </div>
      <div className="journal-row__project">
        <p className="journal-row__project-name" data-testid="expenses-page-item-project">
          {entry.project_name}
        </p>
      </div>
      <div className="journal-row__source">
        <p className="journal-row__source-label" data-testid="expenses-page-item-source">
          {isShift ? (
            'смена'
          ) : entry.agent_code === undefined ? (
            'ручная запись'
          ) : (
            <AgentBadge
              code={entry.agent_code}
              title={sourceAgent?.title}
              color={sourceAgent?.color ?? null}
              compact
            />
          )}
        </p>
        {isShift && entry.sessions_count !== undefined && (
          <p className="journal-row__source-note">{sessionsLabel(entry.sessions_count)}</p>
        )}
      </div>
      <p className="journal-row__tokens" data-testid="expenses-page-item-tokens">
        <span className="tok">
          <span className="tok__label">токенов</span>
          <span className="tok__value">{formatTokens(tokensTotal(entry.tokens))}</span>
        </span>
      </p>
      <p className="journal-row__amount" data-testid="expenses-page-item-amount">
        {formatCost(entry.amount)}
      </p>
    </li>
  );
}

export default function ExpensesPage(): JSX.Element {
  const [projects, setProjects] = useState<ProjectsState>({ status: 'loading' });
  const [journal, setJournal] = useState<JournalState>({ status: 'loading' });
  const [filter, setFilter] = useState<Filter>(EMPTY_FILTER);
  const [agents, setAgents] = useState<Agent[]>([]);
  const requestRef = useRef(0);

  const loadProjects = useCallback(async (): Promise<void> => {
    setProjects({ status: 'loading' });
    try {
      const loaded = await listProjects();
      setProjects({ status: 'ready', projects: loaded });
    } catch (error) {
      setProjects({
        status: 'error',
        errorText: error instanceof ApiError ? error.message : UNREACHABLE_TEXT,
      });
    }
  }, []);

  const loadJournal = useCallback(async (current: Filter): Promise<void> => {
    const request = requestRef.current + 1;
    requestRef.current = request;
    setJournal({ status: 'loading' });
    try {
      const loaded = await listOverviewExpenses({
        projectId: current.projectId ?? undefined,
        from: current.from,
        to: current.to,
      });
      if (requestRef.current === request) {
        setJournal({ status: 'ready', journal: loaded });
      }
    } catch (error) {
      if (requestRef.current === request) {
        setJournal({
          status: 'error',
          errorText: error instanceof ApiError ? error.message : UNREACHABLE_TEXT,
        });
      }
    }
  }, []);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  useEffect(() => {
    void loadJournal(filter);
  }, [filter, loadJournal]);

  // Справочник агентов нужен только подписи источника: без него строка покажет код.
  useEffect(() => {
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        const loaded = await listAgents();
        if (!cancelled) {
          setAgents(loaded);
        }
      } catch {
        // Журнал важнее подписи: без агентов он остаётся читаемым.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const agentsByCode = new Map(agents.map((agent) => [agent.code, agent]));
  const filterActive = filter.projectId !== null || filter.from !== '' || filter.to !== '';
  const projectsError = projects.status === 'error' ? projects.errorText : null;
  const journalError = journal.status === 'error' ? journal.errorText : null;
  const pageError = projectsError ?? journalError;
  const ready = projects.status === 'ready' && journal.status === 'ready';

  const retry = useCallback((): void => {
    void loadProjects();
    void loadJournal(filter);
  }, [filter, loadJournal, loadProjects]);

  const entries = journal.status === 'ready' ? journal.journal.items : [];
  const daily: DailyTotal[] = journal.status === 'ready' ? journal.journal.daily : [];
  const total = journal.status === 'ready' ? journal.journal.total : null;
  const periodTotal = journal.status === 'ready' ? journal.journal.period_total : null;

  return (
    <>
      <header className="topbar">
        <p className="crumbs">
          Приложение
          <span className="crumbs__sep" aria-hidden="true">
            /
          </span>
          <span className="crumbs__current">Расходы</span>
        </p>
      </header>

      <main className="content" data-testid="expenses-page">
        <div className="page-head">
          <div>
            <h1 className="page-head__title">Расходы</h1>
            <p className="page-head__sub">Смены и ручные записи всех живых проектов</p>
          </div>

          {projects.status === 'ready' && (
            <div className="page-head__tools">
              <div className="filters">
                <div className="filters__field filters__field--project">
                  <label className="sr-only" htmlFor="expenses-page-project">
                    Проект
                  </label>
                  <select
                    className="field__select filters__select"
                    id="expenses-page-project"
                    value={filter.projectId === null ? '' : String(filter.projectId)}
                    data-testid="expenses-page-filter-project"
                    onChange={(event) =>
                      setFilter({
                        ...filter,
                        projectId: event.target.value === '' ? null : Number(event.target.value),
                      })
                    }
                  >
                    <option value="">Все проекты</option>
                    {projects.projects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="filters__field">
                  <label className="filters__word" htmlFor="expenses-page-from">
                    с
                  </label>
                  <input
                    className="field__input filters__input"
                    id="expenses-page-from"
                    type="date"
                    value={filter.from}
                    aria-label="Начало периода"
                    data-testid="expenses-page-filter-from"
                    onChange={(event) => setFilter({ ...filter, from: event.target.value })}
                  />
                </div>
                <div className="filters__field">
                  <label className="filters__word" htmlFor="expenses-page-to">
                    по
                  </label>
                  <input
                    className="field__input filters__input"
                    id="expenses-page-to"
                    type="date"
                    value={filter.to}
                    aria-label="Конец периода"
                    data-testid="expenses-page-filter-to"
                    onChange={(event) => setFilter({ ...filter, to: event.target.value })}
                  />
                </div>
                <button
                  className="btn btn--row filters__reset"
                  type="button"
                  data-testid="expenses-page-filter-reset"
                  disabled={!filterActive}
                  onClick={() => setFilter(EMPTY_FILTER)}
                >
                  Сбросить
                </button>
              </div>
            </div>
          )}
        </div>

        {ready && total !== null && periodTotal !== null && (
          <section className="statement" aria-label="Итоги">
            <div className="statement__cell">
              <p className="statement__label">
                {filter.projectId === null ? 'Всего по проектам' : 'Всего по проекту'}
              </p>
              <p className="statement__value" data-testid="expenses-page-total-all">
                {formatCost(total)}
              </p>
            </div>
            <div className="statement__cell">
              <p className="statement__label">Итого за период</p>
              <p className="statement__value" data-testid="expenses-page-total-period">
                {formatCost(periodTotal)}
              </p>
            </div>
            <p className="statement__note" data-testid="expenses-page-count">
              <span className="statement__count">{entriesLabel(entries.length)}</span>
              <br />
              {filter.from !== '' || filter.to !== '' ? 'за период' : 'за всё время'}
            </p>
          </section>
        )}

        {(journal.status === 'loading' || pageError !== null) && (
          <section className="card" aria-label="Журнал расходов">
            <div className="card__body">
              {pageError !== null ? (
                <div className="state__error">
                  <p className="error" role="alert" data-testid="expenses-page-error">
                    {pageError}
                  </p>
                  <button className="btn" type="button" data-testid="expenses-page-retry" onClick={retry}>
                    Повторить
                  </button>
                </div>
              ) : (
                <p className="state__line" data-testid="expenses-page-state" aria-live="polite">
                  Загрузка…
                </p>
              )}
            </div>
          </section>
        )}

        {ready && pageError === null && (
          <section className="card" aria-label="Журнал расходов">
            {entries.length > 0 && (
              <div data-testid="expenses-page-chart">
                <ExpensesChart daily={daily} periodTotal={periodTotal ?? '0'} />
              </div>
            )}

            {entries.length === 0 ? (
              <div className="card__body" data-testid="expenses-page-empty">
                {filterActive ? (
                  <>
                    <p className="state__line">За выбранный период расходов нет</p>
                    <p className="state__hint">Измените период или выберите другой проект.</p>
                  </>
                ) : (
                  <>
                    <p className="state__line">Пока нет расходов</p>
                    <p className="state__hint">
                      Ручная запись добавляется на вкладке «Расходы» проекта, смены приходят сами,
                      когда отдел закрывает смену.
                    </p>
                  </>
                )}
              </div>
            ) : (
              <ul className="table__body" data-testid="expenses-page-list">
                {entries.map((entry) => (
                  <OverviewRow
                    key={`${entry.kind}-${entry.project_id}-${entry.id}`}
                    entry={entry}
                    agentsByCode={agentsByCode}
                  />
                ))}
              </ul>
            )}
          </section>
        )}
      </main>
    </>
  );
}
