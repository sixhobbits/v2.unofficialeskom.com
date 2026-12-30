import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import type {FormEvent, ReactNode} from 'react';
import ReactECharts from 'echarts-for-react';
import {useColorMode} from '@docusaurus/theme-common';
import useBaseUrl from '@docusaurus/useBaseUrl';
import clsx from 'clsx';

import {useDashboardData, useIsMobile, type Point} from '../../lib/dashboardData';
import {METRICS, MONTHS, buildView, format, formatDate, type Grain, type Panel, type Spec} from '../../lib/explore';
import {PALETTES, calendarTickLabel, calendarTicks, type Palette} from '../Dashboard/options';
import card from '../Dashboard/styles.module.css';
import styles from './styles.module.css';

const DAY = 86_400_000;
const MAX_QUESTION = 200; // the same limit as explore-api
const DEFAULT_PERIOD = 'the last 12 months';

const iso = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Ready-made questions. Their specifications are written here, so clicking one costs nothing. */
function examples(latest: number): Array<{question: string; spec: Spec}> {
  const since = (days: number, label: string) => ({from: iso(latest - days * DAY), to: iso(latest), label});
  const year = new Date(latest).getUTCFullYear();
  return [
    {
      question: 'Where does our power come from?',
      spec: {
        metrics: ['coal', 'nuclear', 'diesel', 'hydro', 'pumped', 'imports', 'wind', 'solar', 'csp', 'other_renewables'],
        period: since(365, DEFAULT_PERIOD), chart: 'stacked', grain: 'day',
      },
    },
    {question: 'Days of loadshedding each year', spec: {metrics: ['loadshedding'], grain: 'year', ranking: true}},
    {question: 'How much diesel do we burn each winter?', spec: {metrics: ['diesel'], months: [6, 7, 8], monthsLabel: 'winter'}},
    {question: `Is Eskom more reliable than in ${year - 2}?`, spec: {metrics: ['eaf'], compareYears: [year - 2, year]}},
    {question: 'Wind vs solar since 2020', spec: {metrics: ['wind', 'solar'], period: {from: '2020-01-01', to: iso(latest), label: 'since 2020'}}},
  ];
}

const ERRORS: Record<string, string> = {
  daily_limit: 'The free questions for today are used up. They reset at midnight South African time. The examples still work.',
  visitor_limit: "You've used all your questions for today. The examples still work.",
  busy: 'Too many people are asking at once. Try again in a few seconds.',
  bad_question: `Type a question of up to ${MAX_QUESTION} characters.`,
};
const FAILED = "That question didn't get through. Try again, or pick one of the examples.";
const NO_MATCH =
  "There's no data here to answer that. Try demand, coal, nuclear, wind, solar, diesel, outages, loadshedding, imports or Eskom's finances.";

type Spend = {spentUsd: number; allTimeUsd: number; allTimeQuestions: number};

/** Questions cost about a hundredth of a cent, so small totals need more than two decimals. */
const dollars = (n: number) => `$${n.toFixed(n > 0 && n < 1 ? 4 : 2)}`;

async function ask(question: string, signal: AbortSignal): Promise<{spec: Spec | null; spend: Spend}> {
  let response: Response;
  let body: any;
  try {
    response = await fetch('/api/explore', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({question}),
      signal,
    });
    body = await response.json().catch(() => ({}));
  } catch (e) {
    if (signal.aborted) throw e;
    throw new Error(FAILED);
  }
  // nginx answers 429 itself when one visitor asks too quickly, without a JSON body.
  if (!response.ok) throw new Error(ERRORS[body.error ?? (response.status === 429 ? 'busy' : '')] ?? FAILED);
  const {spend, ...spec} = body;
  return {spec: spec.status === 'ok' ? spec : null, spend};
}

/** Break lines where data is missing, instead of drawing straight across the gap. */
function withGaps(points: Point[], grain: Grain): Point[] {
  const limit = (grain === 'day' ? 5 : 45) * DAY;
  return points.flatMap((p, i) => (i && p[0] - points[i - 1][0] > limit ? [[points[i - 1][0] + DAY, null] as Point, p] : [p]));
}

function panelOption(panel: Panel, P: Palette, isMobile: boolean) {
  const {axis, unit, grain, how, kind} = panel;
  const byCategory = (points: Point[]) => {
    const values: Array<number | null> = axis!.map(() => null);
    for (const [t, v] of points) {
      const i = axis === MONTHS ? new Date(t).getUTCMonth() : axis!.indexOf(formatDate(t, 'year', unit));
      if (i >= 0) values[i] = v;
    }
    return values;
  };
  const times = panel.lines.flatMap((l) => l.points.map((p) => p[0]));
  const [start, end] = times.length ? [times.reduce((a, b) => Math.min(a, b)), times.reduce((a, b) => Math.max(a, b))] : [0, 0];
  const lowest = panel.lines.flatMap((l) => l.points).reduce((a, [, v]) => Math.min(a, v ?? a), Infinity);
  const legend = !!panel.title && panel.lines.length > 1; // otherwise the metric list beside the chart is the legend
  const axisText = {fontSize: 11, color: P.axisLabel};

  return {
    backgroundColor: 'transparent',
    animationDuration: 300,
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: P.tooltipBg,
      borderColor: P.tooltipBorder,
      textStyle: {color: P.tooltipText, fontSize: 12},
      formatter: (items: any[]) => {
        const heading = axis ? items[0].axisValueLabel : formatDate(items[0].value[0], grain);
        const rows = items
          .map((i) => ({...i, v: axis ? i.value : i.value[1]}))
          .filter((i) => i.v != null)
          .map((i) => `${i.marker} ${i.seriesName}: <b>${format(i.v, unit, how)}</b>`);
        return [`<b>${heading}</b>`, ...rows].join('<br/>');
      },
    },
    legend: {
      show: legend, type: 'scroll', top: 0, icon: 'rect', itemWidth: 14, itemHeight: 10,
      textStyle: {fontSize: 12, color: P.legend}, pageTextStyle: {color: P.legend},
    },
    grid: {top: legend ? 36 : 14, right: 16, bottom: 28, left: isMobile ? 48 : 60},
    xAxis: {
      ...(axis
        ? {type: 'category', data: axis, boundaryGap: kind === 'bar', axisLabel: {...axisText, hideOverlap: true}}
        : {
            type: 'time',
            boundaryGap: kind === 'bar' ? ['2%', '2%'] : false,
            axisLabel: {...axisText, hideOverlap: true, formatter: calendarTickLabel, customValues: calendarTicks(start, end)},
          }),
      axisLine: {lineStyle: {color: P.axisLine}, onZero: false},
      axisTick: {show: false},
      splitLine: {show: false},
    },
    yAxis: {
      type: 'value',
      // Bars and areas start at zero. A percentage line may zoom in, or its changes are invisible.
      scale: kind === 'line' && unit === '%' && lowest > 30,
      minInterval: unit === 'stage' || how === 'count' ? 1 : 0,
      axisLabel: {...axisText, formatter: (v: number) => v.toLocaleString('en-US') + (unit === '%' ? '%' : '')},
      splitLine: {lineStyle: {color: P.splitLine, type: 'dashed'}},
    },
    series: panel.lines.map((line) => ({
      name: line.name,
      type: kind === 'bar' ? 'bar' : 'line',
      data: axis ? byCategory(line.points) : kind === 'line' ? withGaps(line.points, grain) : line.points,
      itemStyle: {color: line.color},
      lineStyle: {width: kind === 'stacked' ? 0 : 2, color: line.color},
      barMaxWidth: 44,
      showSymbol: kind === 'line' && line.points.length < 3,
      connectNulls: false,
      ...(kind === 'stacked' ? {stack: 'mix', areaStyle: {color: line.color, opacity: 0.85}} : {}),
    })),
  };
}

const RANGES: Array<{label: string; days: number | null}> = [
  {label: '3M', days: 91},
  {label: '1Y', days: 365},
  {label: '5Y', days: 1826},
  {label: 'All', days: null},
];
const GRAINS: Array<{label: string; grain: Grain}> = [
  {label: 'Day', grain: 'day'},
  {label: 'Month', grain: 'month'},
  {label: 'Year', grain: 'year'},
];

export default function Explore(): ReactNode {
  const {colorMode} = useColorMode();
  const P = PALETTES[colorMode === 'dark' ? 'dark' : 'light'];
  const isMobile = useIsMobile();
  const {data, err} = useDashboardData();

  const [input, setInput] = useState('');
  const [asked, setAsked] = useState('');
  const [spec, setSpec] = useState<Spec | null>(null);
  const [offered, setOffered] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [spend, setSpend] = useState<Spend | null>(null);
  const pending = useRef<AbortController | null>(null);
  const logo = useBaseUrl(colorMode === 'dark' ? '/img/typesafe-dark.png' : '/img/typesafe-light.png');

  useEffect(() => {
    fetch('/api/explore/status')
      .then((r) => (r.ok ? r.json() : null))
      .then((total) => total && setSpend((newer) => newer ?? total))
      .catch(() => {}); // the banner just leaves the total out
  }, []);

  const latest = data?.latestTs ?? Date.now();
  const ready = useMemo(() => examples(latest), [latest]);

  const show = useCallback((question: string, next: Spec) => {
    setAsked(question);
    setSpec(next);
    setOffered([...next.metrics, ...(next.suggestions ?? [])]);
    setProblem('');
  }, []);

  const submit = useCallback(
    async (text: string) => {
      const question = text.trim().replace(/\s+/g, ' ');
      if (!question) return;
      pending.current?.abort();
      const controller = new AbortController();
      pending.current = controller;
      setBusy(true);
      setProblem('');
      // After the #, so a shared link never puts the question in a server log.
      window.history.replaceState(null, '', `#q=${encodeURIComponent(question)}`);
      try {
        const {spec: next, spend: total} = await ask(question, controller.signal);
        setSpend(total);
        if (!next) throw new Error(NO_MATCH);
        // When Jev is unsure about every metric, start with its likeliest suggestion.
        show(question, next.metrics.length ? next : {...next, metrics: (next.suggestions ?? []).slice(0, 1)});
      } catch (e) {
        if (!controller.signal.aborted) setProblem((e as Error).message);
      } finally {
        if (pending.current === controller) setBusy(false);
      }
    },
    [show],
  );

  // Open a shared link's question, or the first example.
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !data) return;
    started.current = true;
    show(ready[0].question, ready[0].spec);
    const shared = new URLSearchParams(window.location.hash.slice(1)).get('q');
    if (shared) {
      setInput(shared.slice(0, MAX_QUESTION));
      submit(shared.slice(0, MAX_QUESTION));
    }
  }, [data, ready, show, submit]);
  useEffect(() => () => pending.current?.abort(), []);

  const view = useMemo(() => (data && spec ? buildView(spec, data) : null), [data, spec]);

  if (err) return <div className={card.loading}>Failed to load data: {err}</div>;

  const change = (patch: Partial<Spec>) => setSpec((s) => (s ? {...s, ...patch} : s));
  const toggle = (id: string) => {
    if (!spec) return;
    const metrics = spec.metrics.includes(id) ? spec.metrics.filter((m) => m !== id) : [...spec.metrics, id];
    if (metrics.length) change({metrics});
  };
  const setRange = (label: string, days: number | null) =>
    change({
      period: days ? {from: iso(latest - days * DAY), to: iso(latest), label: `last ${label}`} : null,
      compareYears: [],
      grain: null,
    });

  // Rows in the order of their figures, then metrics with no data, then the ones switched off.
  const rows = view
    ? [
        ...view.figures.map((f) => f.id),
        ...offered.filter((id) => spec!.metrics.includes(id) && !view.figures.some((f) => f.id === id)),
        ...offered.filter((id) => !spec!.metrics.includes(id)),
      ]
    : [];
  const many = (view?.panels.length ?? 0) > 1;

  return (
    <main className={styles.page}>
      <div className={styles.banner}>
        <a className={styles.sponsor} href="https://typesafe.ai" target="_blank" rel="noopener noreferrer sponsored">
          Sponsored by
          <img src={logo} alt="TypeSafe AI" width={99} height={22} />
        </a>
        {spend && (
          <span className={styles.spend} title={`${spend.allTimeQuestions.toLocaleString('en-US')} questions sent to Jev so far, at its standard price`}>
            AI spend: <b>{dollars(spend.spentUsd)}</b> today, <b>{dollars(spend.allTimeUsd)}</b> all time
          </span>
        )}
      </div>

      <div className={styles.top}>
        <h1 className={styles.heading}>Explore</h1>
        <form
          className={styles.form}
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            submit(input);
          }}>
          <input
            className={styles.input}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            maxLength={MAX_QUESTION}
            placeholder="How much diesel did we burn last winter?"
            aria-label="Your question"
            enterKeyHint="search"
            autoComplete="off"
          />
          <button className={styles.ask} type="submit" disabled={busy || !input.trim()}>
            {busy ? 'Asking…' : 'Ask'}
          </button>
        </form>
      </div>

      <div className={styles.examples}>
        {ready.map((e) => (
          <button
            key={e.question}
            type="button"
            className={styles.example}
            onClick={() => {
              pending.current?.abort();
              setBusy(false);
              setInput('');
              window.history.replaceState(null, '', window.location.pathname);
              show(e.question, e.spec);
            }}>
            {e.question}
          </button>
        ))}
      </div>

      <div aria-live="polite">{problem && <p className={styles.problem}>{problem}</p>}</div>

      {!view && <div className={card.loading}>Loading…</div>}
      {view && spec && (
        <section className={clsx(styles.result, busy && styles.stale)} aria-busy={busy} aria-label={asked}>
          <div className={styles.resultHead}>
            <div>
              <h2 className={styles.title}>{view.title || 'No data for that period'}</h2>
              {view.subtitle && <p className={styles.subtitle}>{view.subtitle}</p>}
            </div>
            <div className={styles.ranges}>
              {RANGES.map((r) => (
                <button key={r.label} type="button" className={card.rangeBtn} onClick={() => setRange(r.label, r.days)}>
                  {r.label}
                </button>
              ))}
              <span className={styles.divider} />
              {GRAINS.map((g) => {
                const on = view.panels.some((p) => p.grain === g.grain);
                return (
                  <button
                    key={g.grain}
                    type="button"
                    aria-pressed={on}
                    className={clsx(card.rangeBtn, on && styles.rangeOn)}
                    onClick={() => change({grain: g.grain})}>
                    {g.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className={styles.body}>
            <div className={styles.metrics}>
              {rows.map((id) => {
                const on = spec.metrics.includes(id);
                const f = view.figures.find((x) => x.id === id);
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={on}
                    title={on ? 'Hide' : 'Add to the chart'}
                    className={clsx(styles.metric, on && styles.metricOn)}
                    onClick={() => toggle(id)}>
                    <span className={styles.metricName}>
                      <span className={styles.swatch} style={{background: on ? METRICS[id].color : 'transparent', borderColor: METRICS[id].color}} />
                      {METRICS[id].label}
                      {f?.detail && <span className={styles.detail}>{f.detail}</span>}
                    </span>
                    {f && <b className={styles.value}>{f.value}</b>}
                    {f && <span className={styles.note}>{f.note}</span>}
                    {on && !f && <span className={styles.note}>No data for that period</span>}
                  </button>
                );
              })}
            </div>

            <div className={clsx(styles.panels, many && styles.manyPanels)}>
              {view.panels.map((panel, i) => (
                <div key={i} className={styles.panel}>
                  {many && <div className={card.chartTitle}>{panel.title ?? panel.lines.map((l) => l.name).join(', ')}</div>}
                  <ReactECharts option={panelOption(panel, P, isMobile)} notMerge className={styles.chart} style={{height: undefined}} />
                </div>
              ))}
            </div>
          </div>

          {view.ranking && (
            <div className={styles.extra}>
              <h3>{view.ranking.title}</h3>
              <ol className={styles.ranking}>
                {view.ranking.rows.map((r) => (
                  <li key={r.label}>
                    <span>{r.label}</span>
                    <b>{r.value}</b>
                  </li>
                ))}
              </ol>
            </div>
          )}

          <details className={styles.extra} open={spec.explain} key={`${asked}-${spec.explain}`}>
            <summary>What these mean</summary>
            <dl>
              {view.about.map((a) => (
                <div key={a.label}>
                  <dt>{a.label}</dt>
                  <dd>{a.text}</dd>
                </div>
              ))}
            </dl>
          </details>
        </section>
      )}

      <p className={styles.footnote}>
        Your question is sent to TypeSafe&rsquo;s Jev model, which picks the data, dates and chart. Every number comes from this site&rsquo;s
        own <a href="/eskom-source-data">Eskom data</a>, not from the model.
      </p>
    </main>
  );
}
