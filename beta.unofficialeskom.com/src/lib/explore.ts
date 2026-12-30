/**
 * Turns a chart specification from explore-api into numbers to draw.
 *
 * The specification only names metrics, dates and a layout. Every value on the
 * Explore page is worked out here from dashboard-data.json. No React and no
 * ECharts in this file, so the tests run it directly (see explore.test.ts).
 */
import type {DashboardData, Point} from './dashboardData';

export type Spec = {
  metrics: string[];
  suggestions?: string[];
  period?: {from: string; to: string; label: string} | null;
  months?: number[];
  monthsLabel?: string | null;
  compareYears?: number[];
  grain?: Grain | null;
  value?: 'typical' | 'highest' | 'lowest' | 'latest';
  chart?: 'line' | 'bar' | 'stacked' | null;
  ranking?: boolean;
  explain?: boolean;
};
export type Grain = 'day' | 'month' | 'year';
type How = 'mean' | 'max' | 'min' | 'count';

type Metric = {
  label: string;
  unit: string;
  color: string;
  about: string;
  /** The finest detail the data has. */
  native: Grain;
  series: (d: DashboardData) => Point[];
  /** The daily peak, where the site has one: used when the question asks for the highest value. */
  peak?: (d: DashboardData) => Point[];
  /** Part of the generation mix, so it can be stacked with the others. */
  source?: boolean;
  /** Months and years count the days above zero instead of averaging. */
  countDays?: boolean;
};

const DAY = 86_400_000;
const utc = (y: number, m = 0, d = 1) => Date.UTC(y, m, d);
const year = (t: number) => new Date(t).getUTCFullYear();
const month = (t: number) => new Date(t).getUTCMonth();

/** Add or subtract daily series, for days where every one of them has a value. */
function combine(series: Point[][], fn: (values: number[]) => number): Point[] {
  const [first, ...rest] = series;
  const maps = rest.map((s) => new Map(s));
  const out: Point[] = [];
  for (const [t, v] of first ?? []) {
    const values = [v, ...maps.map((m) => m.get(t) ?? null)];
    if (values.every((x) => x != null)) out.push([t, fn(values as number[])]);
  }
  return out;
}

// Financial years end on 31 March, so FY2026 is April 2025 to March 2026.
const rand = (key: string, sign = 1) => (d: DashboardData): Point[] => {
  const f = d.annualFinancials;
  return (f?.years ?? []).map((y: number, i: number) => {
    const v = f?.[key]?.[i];
    return [utc(y), v == null ? null : (sign * v) / 1000];
  });
};
const money = (label: string, color: string, about: string, series: Metric['series']): Metric => ({
  label, unit: 'R billion', color, about: `${about} Financial years end on 31 March.`, native: 'year', series,
});
const mw = (label: string, color: string, about: string, series: Metric['series'], more: Partial<Metric> = {}): Metric => ({
  label, unit: 'MW', color, about, native: 'day', series, ...more,
});
const pct = (label: string, color: string, about: string, series: Metric['series']): Metric => ({
  label, unit: '%', color, about, native: 'day', series,
});

/** Every id here has a matching question in explore-api/server.py. */
export const METRICS: Record<string, Metric> = {
  demand: mw('Demand', '#d32f2f', 'The power Eskom has to supply to the grid, after wind and solar.', (d) => d.demandAvg, {peak: (d) => d.demandMax}),
  generation: mw('Total generation', '#1976d2', 'Power generated from all sources together.', (d) => d.genAvg, {peak: (d) => d.genMax}),
  capacity: mw('Available capacity', '#43a047', "What Eskom's plants could supply after outages.", (d) => d.availableCapacityAvg),
  headroom: mw('Headroom', '#8e24aa', 'Available capacity minus demand. Below zero means demand was higher than the plants could supply.', (d) => d.headroomAvg),
  coal: mw('Coal', '#6d4c41', "Power from Eskom's coal stations.", (d) => d.thermalAvg, {peak: (d) => d.thermalMax, source: true}),
  nuclear: mw('Nuclear', '#ab47bc', "Power from Koeberg, South Africa's only nuclear station.", (d) => d.nuclearAvg, {source: true}),
  diesel: mw('Diesel (OCGT)', '#ef6c00', 'Open-cycle gas turbines that burn diesel, run by Eskom and private producers. They are expensive and mostly run when supply is tight.', (d) => d.ocgtTotalAvg, {source: true}),
  wind: mw('Wind', '#26c6da', 'Power from wind farms.', (d) => d.windAvg, {source: true}),
  solar: mw('Solar PV', '#f9c22e', 'Power from large solar farms. Rooftop solar is counted separately.', (d) => d.pvAvg, {source: true}),
  csp: mw('Concentrated solar', '#ff8f00', 'Plants that use mirrors to heat a fluid and can keep generating after sunset.', (d) => d.cspAvg, {source: true}),
  other_renewables: mw('Other renewables', '#9ccc65', 'Small sources such as biomass and landfill gas.', (d) => d.otherReAvg, {source: true}),
  hydro: mw('Hydro', '#26a69a', "Power from Eskom's river stations.", (d) => d.hydroAvg, {source: true}),
  pumped: mw('Pumped storage', '#5c6bc0', 'Water pumped uphill when power is plentiful and released at peak times.', (d) => d.pumpedAvg, {source: true}),
  imports: mw('Imports', '#90a4ae', 'Power bought from neighbouring countries, mainly Mozambique.', (d) => d.importsAvg, {source: true}),
  exports: mw('Exports', '#ec407a', 'Power sold to neighbouring countries.', (d) => d.exportsAvg),
  eaf: pct('Energy availability factor', '#2e9e4f', "The share of Eskom's capacity that was available to generate. Higher is better.", (d) =>
    combine([d.pclfAvg, d.uclfAvg, d.oclfAvg], ([p, u, o]) => 100 - p - u - o)),
  planned_outages: pct('Planned outages', '#d4a900', 'Share of capacity switched off for planned maintenance (PCLF).', (d) => d.pclfAvg),
  unplanned_outages: pct('Unplanned outages', '#e53935', 'Share of capacity lost to breakdowns (UCLF).', (d) => d.uclfAvg),
  other_outages: pct('Other outages', '#4f9fe0', "Share of capacity lost for reasons outside the plant's control (OCLF).", (d) => d.oclfAvg),
  loadshedding: {
    label: 'Loadshedding', unit: 'stage', color: '#b71c1c', native: 'day', countDays: true,
    about: 'Rolling power cuts. Daily charts show the highest stage that day; months and years count the days with any loadshedding.',
    series: (d) => (d.loadshedding?.days ?? []).map(([day, stage]: [string, number]) => [Date.parse(day), stage]),
  },
  curtailment: mw('Demand reduction', '#5e35b1', 'Power that large customers were asked to stop using.', (d) => d.totalReductionAvg, {peak: (d) => d.totalReductionMax}),
  rooftop_solar: mw('Rooftop solar', '#fb8c00', 'Estimated capacity of solar panels on homes and businesses, for all nine provinces.', (d) => {
    const provinces = Object.values(d.rooftopSeries);
    return provinces.length ? combine(provinces, (v) => v.reduce((a, b) => a + b, 0)) : [];
  }, {native: 'month'}),
  renewable_capacity: mw('Installed renewables', '#43a047', 'Capacity of the renewable plants connected to the grid.', (d) => d.reInstalledMonthly, {native: 'month'}),
  revenue: money('Revenue', '#1976d2', "Eskom's income from selling electricity.", rand('revenue')),
  profit: money('Net profit', '#2e9e4f', "Eskom's profit after tax. Below zero is a loss.", rand('net_profit')),
  fuel_cost: money('Fuel costs', '#ef6c00', 'What Eskom spent on coal, diesel, nuclear fuel and bought-in power.', rand('primary_energy', -1)),
  staff_cost: money('Staff costs', '#8e24aa', 'What Eskom spent on employees.', rand('employee_costs', -1)),
};

export type Line = {id: string; name: string; color: string; points: Point[]};
export type Panel = {
  /** Set when the panel's lines are years, so the metric needs naming. */
  title?: string;
  unit: string;
  grain: Grain;
  how: How;
  kind: 'line' | 'bar' | 'stacked';
  /** With an axis, lines are positioned by category; without one, by time. */
  axis: string[] | null;
  lines: Line[];
};
/** The headline number for one metric. `detail` says which number it is, such as "average". */
export type Figure = {id: string; detail: string; value: string; note: string};
export type Ranking = {title: string; superlative: string; rows: Array<{label: string; value: string}>};
export type View = {
  title: string;
  subtitle: string;
  panels: Panel[];
  figures: Figure[];
  ranking: Ranking | null;
  about: Array<{label: string; text: string; color: string}>;
  /** Metrics that have no data for the period asked about. */
  missing: string[];
};

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const HOW: Record<How, string> = {mean: 'average', max: 'highest', min: 'lowest', count: 'days'};
const YEAR_COLORS = ['#1976d2', '#ef6c00', '#2e9e4f', '#ab47bc', '#26a69a', '#d4a900', '#8d6e63', '#78909c', '#ec407a', '#5c6bc0'];

const bucketOf = (t: number, grain: Grain) => (grain === 'day' ? t : grain === 'month' ? utc(year(t), month(t)) : utc(year(t)));

/** Group points by month or year. */
export function group(points: Point[], grain: Grain, how: How): Point[] {
  const buckets = new Map<number, number[]>();
  for (const [t, v] of points) {
    if (v == null) continue;
    const key = bucketOf(t, grain);
    const values = buckets.get(key);
    if (values) values.push(v);
    else buckets.set(key, [v]);
  }
  return [...buckets].sort((a, b) => a[0] - b[0]).map(([t, v]) => [t, reduce(v, how)]);
}

function reduce(values: number[], how: How): number {
  if (how === 'count') return values.filter((v) => v > 0).length;
  if (how === 'mean') return values.reduce((a, b) => a + b, 0) / values.length;
  return values.reduce((a, b) => (how === 'max' ? Math.max(a, b) : Math.min(a, b)));
}

export function format(value: number, unit: string, how?: How): string {
  if (how === 'count') return `${Math.round(value)} day${Math.round(value) === 1 ? '' : 's'}`;
  if (unit === 'stage') return value === 0 ? 'None' : `Stage ${Math.round(value)}`;
  const decimals = unit === 'MW' ? 0 : 1;
  const text = value.toLocaleString('en-US', {minimumFractionDigits: decimals, maximumFractionDigits: decimals});
  return unit === '%' ? `${text}%` : unit === 'R billion' ? `R${text} billion`.replace('R-', '-R') : `${text} ${unit}`;
}

export function formatDate(t: number, grain: Grain, unit = ''): string {
  if (grain === 'year') return unit === 'R billion' ? `FY${year(t)}` : String(year(t));
  const m = `${MONTHS[month(t)]} ${year(t)}`;
  return grain === 'month' ? m : `${new Date(t).getUTCDate()} ${m}`;
}

const list = (items: string[]) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

/** The data each metric needs for this question, cut to its dates and months. */
function select(spec: Spec, data: DashboardData, id: string): Point[] {
  const metric = METRICS[id];
  const source = spec.value === 'highest' && metric.peak ? metric.peak(data) : metric.series(data);
  const from = spec.period ? Date.parse(spec.period.from) : -Infinity;
  const to = spec.period ? Date.parse(spec.period.to) : Infinity;
  const years = spec.compareYears ?? [];
  const months = spec.months ?? [];
  return source.filter(([t, v]) => {
    if (v == null) return false;
    if (years.length) return years.includes(year(t)) && (metric.native === 'year' || !months.length || months.includes(month(t) + 1));
    // A monthly or yearly figure is stamped on its first day but covers the whole bucket.
    if (t > to || (metric.native === 'day' ? t < from : bucketOf(t, metric.native) < (spec.period ? bucketOf(from, metric.native) : -Infinity))) return false;
    return metric.native === 'year' || !months.length || months.includes(month(t) + 1);
  });
}

function pickGrain(spec: Spec, native: Grain, points: Point[]): Grain {
  const order: Grain[] = ['day', 'month', 'year'];
  const span = points.length ? (points[points.length - 1][0] - points[0][0]) / DAY : 0;
  let grain: Grain = span <= 190 ? 'day' : 'month';
  if (spec.months?.length) grain = 'year';
  if (spec.grain) grain = spec.grain;
  return order[Math.max(order.indexOf(grain), order.indexOf(native))];
}

const howFor = (metric: Metric, spec: Spec, grain: Grain): How =>
  metric.countDays && grain !== 'day' ? 'count' : spec.value === 'highest' ? 'max' : spec.value === 'lowest' ? 'min' : 'mean';

/** Drop the newest month if the data stops partway through it: a few days isn't a comparable average. */
function dropPartMonth(points: Point[], raw: Point[], grain: Grain, how: How): Point[] {
  if (grain !== 'month' || how === 'count' || points.length < 2 || !raw.length) return points;
  const last = raw[raw.length - 1][0];
  return month(last + DAY) === month(last) ? points.slice(0, -1) : points;
}

export function buildView(spec: Spec, data: DashboardData): View {
  const ids = spec.metrics.filter((id) => METRICS[id]);
  const selected = new Map(ids.map((id) => [id, select(spec, data, id)]));
  const present = ids.filter((id) => selected.get(id)!.length);
  const comparing = (spec.compareYears?.length ?? 0) > 1;

  // One panel per unit, so MW and % never share an axis. Financial and monthly-only
  // data sit apart from daily data for the same reason.
  const groups = new Map<string, string[]>();
  for (const id of present) {
    const key = `${METRICS[id].unit}|${METRICS[id].native}`;
    groups.set(key, [...(groups.get(key) ?? []), id]);
  }

  const panels: Panel[] = [];
  for (const members of groups.values()) {
    const {native, unit} = METRICS[members[0]];
    if (comparing && native !== 'year') {
      for (const id of members) panels.push(comparePanel(spec, id, selected.get(id)!));
      continue;
    }
    const all = members.flatMap((id) => selected.get(id)!).sort((a, b) => a[0] - b[0]);
    const grain = pickGrain(spec, native, all);
    const how = howFor(METRICS[members[0]], spec, grain);
    const lines = members.map((id) => {
      const raw = selected.get(id)!;
      const points = grain === native ? raw : dropPartMonth(group(raw, grain, how), raw, grain, how);
      return {id, name: METRICS[id].label, color: METRICS[id].color, points};
    });
    const mix = members.length > 1 && members.every((id) => METRICS[id].source);
    const stacked = mix && how === 'mean' && (spec.chart === 'stacked' || (!spec.chart && members.length >= 4));
    // Pumped storage goes slightly negative while it refills, which would tear holes in a stack.
    if (stacked) for (const l of lines) l.points = l.points.map(([t, v]) => [t, Math.max(0, v!)]);
    const longest = Math.max(...lines.map((l) => l.points.length));
    const bars = spec.chart ? spec.chart === 'bar' : grain === 'year' || how === 'count' || longest <= 2;
    panels.push({
      unit, grain, how, lines,
      kind: stacked ? 'stacked' : bars ? 'bar' : 'line',
      axis: grain === 'year' ? [...new Set(all.map(([t]) => formatDate(t, 'year', unit)))] : null,
    });
  }

  const {title, subtitle} = titles(spec, present, panels);
  const ranking = spec.ranking && present.length ? rank(spec, present[0], selected.get(present[0])!) : null;
  const figures = panels.some((p) => p.kind === 'stacked')
    ? shares(present, selected)
    : present.map((id) => figure(spec, id, selected.get(id)!));
  // "Which month was worst?" is answered by the month, not by a value.
  if (ranking) figures[0] = {...figures[0], detail: ranking.superlative, value: ranking.rows[0].label, note: ranking.rows[0].value};
  return {
    title,
    subtitle,
    panels,
    figures,
    ranking,
    about: ids.map((id) => ({label: METRICS[id].label, text: METRICS[id].about, color: METRICS[id].color})),
    missing: ids.filter((id) => !present.includes(id)).map((id) => METRICS[id].label),
  };
}

/** For a stacked mix: how much of the total each source supplied, largest first. */
function shares(ids: string[], selected: Map<string, Point[]>): Figure[] {
  const averages = ids.map((id) => ({id, average: Math.max(0, reduce(selected.get(id)!.map((p) => p[1]!), 'mean'))}));
  const total = averages.reduce((a, b) => a + b.average, 0);
  return averages
    .sort((a, b) => b.average - a.average)
    .map(({id, average}) => ({
      id, detail: '',
      value: `${((average / total) * 100).toFixed(1)}%`,
      note: `${format(average, METRICS[id].unit)} on average`,
    }));
}

/** When the newest year isn't over, cut the others at the same day so the years are comparable. */
function sameSpan(points: Point[]): {points: Point[]; until: string} {
  const last = points[points.length - 1][0];
  const dayOfYear = (t: number) => month(t) * 100 + new Date(t).getUTCDate();
  const newest = year(last);
  const others = points.filter(([t]) => year(t) !== newest);
  if (!others.some(([t]) => dayOfYear(t) > dayOfYear(last))) return {points, until: ''};
  return {
    points: points.filter(([t]) => dayOfYear(t) <= dayOfYear(last)),
    until: `, up to ${new Date(last).getUTCDate()} ${MONTHS[month(last)]} each year`,
  };
}

/** One metric with a line for each year on a shared January to December axis. */
function comparePanel(spec: Spec, id: string, points: Point[]): Panel {
  const metric = METRICS[id];
  const years = [...new Set(points.map(([t]) => year(t)))].sort();
  const months = spec.months ?? [];
  // A few months, or an explicit "by year", compares as one bar per year.
  if (months.length || spec.grain === 'year') {
    const how = howFor(metric, spec, 'year');
    return {
      unit: metric.unit, grain: 'year', how, kind: 'bar', axis: years.map(String),
      lines: [{id, name: metric.label, color: metric.color, points: group(sameSpan(points).points, 'year', how)}],
    };
  }
  const how = howFor(metric, spec, 'month');
  const monthly = metric.native === 'month' ? points : dropPartMonth(group(points, 'month', how), points, 'month', how);
  return {
    title: metric.label, unit: metric.unit, grain: 'month', how, axis: MONTHS,
    kind: spec.chart === 'bar' || how === 'count' ? 'bar' : 'line',
    lines: years.map((y, i) => ({
      id: `${id}-${y}`,
      name: String(y),
      color: YEAR_COLORS[i % YEAR_COLORS.length],
      // Stamped in one reference year so that the same month lines up.
      points: monthly.filter(([t]) => year(t) === y).map(([t, v]) => [utc(2000, month(t)), v] as Point),
    })),
  };
}

function figure(spec: Spec, id: string, points: Point[]): Figure {
  const metric = METRICS[id];
  const at = ([t]: Point) => formatDate(t, metric.native, metric.unit);
  const years = spec.compareYears ?? [];
  const last = points[points.length - 1];

  if (years.length > 1) {
    const how = howFor(metric, spec, 'year');
    const span = metric.native === 'year' ? {points, until: ''} : sameSpan(points);
    const totals = group(span.points, 'year', how);
    if (totals.length > 1) {
      const [a, b] = [totals[0], totals[totals.length - 1]];
      const difference = b[1]! - a[1]!;
      const change = metric.unit === '%' ? `${Math.abs(difference).toFixed(1)} points`
        : a[1]! > 0 && how !== 'count' ? `${Math.abs((difference / a[1]!) * 100).toFixed(0)}%`
        : format(Math.abs(difference), metric.unit, how);
      return {
        id,
        detail: `${year(a[0])} to ${year(b[0])}`,
        value: difference === 0 ? 'No change' : `${difference > 0 ? 'Up' : 'Down'} ${change}`,
        note: `${format(a[1]!, metric.unit, how)} to ${format(b[1]!, metric.unit, how)}${span.until}`,
      };
    }
  }
  if (spec.value === 'latest') return {id, detail: 'latest', value: format(last[1]!, metric.unit), note: at(last)};
  if (metric.countDays && spec.value !== 'highest') {
    const days = points.filter(([, v]) => v! > 0);
    return {
      id, detail: 'days', value: format(days.length, metric.unit, 'count'),
      note: days.length ? `Most recent: ${at(days[days.length - 1])}` : `None in ${points.length.toLocaleString('en-US')} days`,
    };
  }
  if (spec.value === 'highest' || spec.value === 'lowest') {
    const high = spec.value === 'highest';
    const best = points.reduce((a, b) => ((high ? b[1]! > a[1]! : b[1]! < a[1]!) ? b : a));
    return {id, detail: spec.value, value: format(best[1]!, metric.unit), note: at(best)};
  }
  if (metric.native !== 'day') return {id, detail: 'latest', value: format(last[1]!, metric.unit), note: at(last)};
  return {
    id, detail: 'average',
    value: format(reduce(points.map((p) => p[1]!), 'mean'), metric.unit),
    note: `Latest: ${format(last[1]!, metric.unit)} on ${at(last)}`,
  };
}

function rank(spec: Spec, id: string, points: Point[]): Ranking {
  const metric = METRICS[id];
  const grain: Grain = spec.grain === 'year' || spec.months?.length || metric.native === 'year' ? 'year' : 'month';
  const how = howFor(metric, spec, grain);
  const rows = grain === metric.native ? [...points] : dropPartMonth(group(points, grain, how), points, grain, how);
  const lowest = spec.value === 'lowest';
  // Months with the same number of loadshedding days are ordered by how severe the stages were.
  const severity = new Map(how === 'count' ? group(points, grain, 'mean') : []);
  const by = ([t, v]: Point) => v! + (severity.get(t) ?? 0) / 100;
  rows.sort((a, b) => (lowest ? by(a) - by(b) : by(b) - by(a)));
  return {
    title: `${metric.label}: ${lowest ? 'lowest' : 'highest'} ${grain}s`,
    superlative: `${lowest ? 'lowest' : 'highest'} ${grain}`,
    rows: rows.slice(0, 5).map(([t, v]) => ({label: formatDate(t, grain, metric.unit), value: format(v!, metric.unit, how)})),
  };
}

function titles(spec: Spec, ids: string[], panels: Panel[]): {title: string; subtitle: string} {
  const names = ids.map((id) => METRICS[id].label);
  const what = panels.some((p) => p.kind === 'stacked') && names.length > 4 ? 'Power by source' : list(names);
  const years = spec.compareYears ?? [];
  const when = years.length ? (years.length > 1 ? years.join(' vs ') : String(years[0])) : (spec.period?.label ?? '').replace(/^only /, '');
  const season = spec.monthsLabel ? `${spec.monthsLabel} only` : '';
  const units = panels.map((p) =>
    p.how === 'count' ? `days per ${p.grain}` :
    p.unit === 'stage' ? 'highest stage each day' :
    p.unit === 'R billion' ? 'R billion per financial year' :
    p.grain === 'day' ? `daily ${spec.value === 'highest' ? 'peak' : 'average'}, ${p.unit}` :
    `${p.grain === 'month' ? 'monthly' : 'yearly'} ${HOW[p.how]}, ${p.unit}`);
  return {
    title: [what, when].filter(Boolean).join(', '),
    subtitle: [season, ...new Set(units)].filter(Boolean).join(' · '),
  };
}
