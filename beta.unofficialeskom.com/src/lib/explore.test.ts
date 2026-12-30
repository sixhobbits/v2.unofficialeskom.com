/**
 * Run with: node --test src/lib/explore.test.ts   (Node 22.18 or later)
 * Uses static/dashboard-data.json too when it's there, to check every metric against real data.
 */
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {test} from 'node:test';
import {METRICS, buildView, format, type Spec} from './explore.ts';

const DAY = 86_400_000;
const daily = (from: string, to: string, value: (t: number) => number): Array<[number, number]> => {
  const out: Array<[number, number]> = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += DAY) out.push([t, value(t)]);
  return out;
};
const yearOf = (t: number) => new Date(t).getUTCFullYear();
const monthOf = (t: number) => new Date(t).getUTCMonth() + 1;

const data: any = {
  ocgtTotalAvg: daily('2023-01-01', '2026-12-10', (t) => (yearOf(t) - 2022) * (monthOf(t) === 7 ? 1000 : 100)),
  demandAvg: daily('2023-01-01', '2026-12-10', () => 20000),
  demandMax: daily('2023-01-01', '2026-12-10', (t) => (t === Date.parse('2024-06-18') ? 31000 : 25000)),
  pclfAvg: daily('2026-01-01', '2026-01-31', () => 10),
  uclfAvg: daily('2026-01-01', '2026-01-31', () => 20),
  oclfAvg: daily('2026-01-01', '2026-01-30', () => 5),
  loadshedding: {days: daily('2023-01-01', '2024-12-31', (t) => (yearOf(t) === 2023 && monthOf(t) <= 2 ? 4 : 0)).map(([t, v]) => [new Date(t).toISOString().slice(0, 10), v])},
  rooftopSeries: {A: [[Date.parse('2026-01-01'), 5]], B: [[Date.parse('2026-01-01'), 7]]},
  annualFinancials: {years: [2025, 2026], net_profit: [-55015, 30345], primary_energy: [-150207, -151896], employee_costs: [], revenue: [1, 2]},
};
const view = (spec: Partial<Spec>) => buildView({metrics: ['diesel'], ...spec}, data);

test('a season filter gives one bar per year, averaged over those months only', () => {
  const v = view({months: [7], monthsLabel: 'July'});
  assert.deepEqual(v.panels[0].axis, ['2023', '2024', '2025', '2026']);
  assert.deepEqual(v.panels[0].lines[0].points.map((p) => p[1]), [1000, 2000, 3000, 4000]);
  assert.equal(v.panels[0].kind, 'bar');
});

test('comparing years lines up the months and drops a part month', () => {
  const [panel] = view({compareYears: [2024, 2026]}).panels;
  assert.deepEqual(panel.lines.map((l) => l.name), ['2024', '2026']);
  assert.equal(panel.lines[0].points.length, 12);
  assert.equal(panel.lines[1].points.length, 11); // the data stops on 10 December
  assert.equal(panel.lines[0].points[6][0], panel.lines[1].points[6][0]);
});

test('comparison figure states the change', () => {
  const [figure] = view({compareYears: [2024, 2025], months: [7]}).figures;
  assert.equal(figure.value, 'Up 50%');
  assert.equal(figure.note, '2,000 MW to 3,000 MW');
});

test('an unfinished year is compared over the same dates', () => {
  const v = view({compareYears: [2025, 2026], grain: 'year'});
  // Both years stop at 10 December: 313 days at the base level and 31 in July.
  assert.deepEqual(v.panels[0].lines[0].points.map((p) => Math.round(p[1]!)), [0, 1].map((i) => Math.round(((313 * 100 + 31 * 1000) * (i + 3)) / 344)));
  assert.match(v.figures[0].note, /up to 10 Dec each year/);
});

test('a stacked mix shows shares and never goes below zero', () => {
  const mix: any = {thermalAvg: [[0, 90], [DAY, 90]], nuclearAvg: [[0, 10], [DAY, 10]], hydroAvg: [[0, 0], [DAY, 0]], pumpedAvg: [[0, -5], [DAY, 5]]};
  const v = buildView({metrics: ['coal', 'nuclear', 'hydro', 'pumped']}, mix);
  assert.equal(v.panels[0].kind, 'stacked');
  assert.equal(v.panels[0].lines[3].points[0][1], 0);
  assert.deepEqual([v.figures[0].id, v.figures[0].value], ['coal', '90.0%']);
});

test('periods include both ends', () => {
  const v = view({period: {from: '2024-06-01', to: '2024-06-30', label: 'June 2024'}});
  assert.equal(v.panels[0].lines[0].points.length, 30);
  assert.equal(v.panels[0].grain, 'day');
});

test('highest demand uses the daily peak and dates it', () => {
  const [figure] = view({metrics: ['demand'], value: 'highest'}).figures;
  assert.deepEqual([figure.value, figure.note], ['31,000 MW', '18 Jun 2024']);
});

test('loadshedding counts days', () => {
  const v = view({metrics: ['loadshedding'], grain: 'year', ranking: true});
  assert.deepEqual(v.panels[0].lines[0].points.map((p) => p[1]), [59, 0]);
  assert.deepEqual(v.ranking!.rows[0], {label: '2023', value: '59 days'});
  assert.deepEqual(v.figures[0], {id: 'loadshedding', detail: 'highest year', value: '2023', note: '59 days'});
});

test('EAF is what is left after all three losses, only on days with all three', () => {
  const points = view({metrics: ['eaf']}).panels[0].lines[0].points;
  assert.equal(points.length, 30);
  assert.equal(points[0][1], 65);
});

test('different units get separate charts', () => {
  assert.deepEqual(view({metrics: ['diesel', 'eaf', 'profit']}).panels.map((p) => p.unit), ['MW', '%', 'R billion']);
});

test('losses keep their sign and costs are positive', () => {
  const v = view({metrics: ['profit', 'fuel_cost']});
  assert.deepEqual(v.panels[0].lines.map((l) => l.points[0][1]), [-55.015, 150.207]);
  assert.equal(format(-55.015, 'R billion'), '-R55.0 billion');
});

test('a year covers its financial and monthly figures', () => {
  const period = {from: '2025-03-01', to: '2025-12-31', label: 'x'};
  assert.equal(view({metrics: ['profit'], period}).panels[0].lines[0].points.length, 1);
  assert.equal(view({metrics: ['rooftop_solar']}).panels[0].lines[0].points[0][1], 12);
});

test('no data for the period is reported, not a crash', () => {
  const v = view({period: {from: '2015-01-01', to: '2015-12-31', label: '2015'}, ranking: true});
  assert.deepEqual([v.panels.length, v.figures.length, v.ranking, v.missing], [0, 0, null, ['Diesel (OCGT)']]);
});

test('every metric survives empty and stale data', () => {
  const stale: any = {annualFinancials: null, loadshedding: null, rooftopSeries: {}};
  for (const key of ['demandAvg', 'demandMax', 'genAvg', 'genMax', 'availableCapacityAvg', 'headroomAvg', 'thermalAvg', 'thermalMax', 'nuclearAvg', 'ocgtTotalAvg', 'windAvg', 'pvAvg', 'cspAvg', 'otherReAvg', 'hydroAvg', 'pumpedAvg', 'importsAvg', 'exportsAvg', 'pclfAvg', 'uclfAvg', 'oclfAvg', 'totalReductionAvg', 'totalReductionMax', 'reInstalledMonthly']) stale[key] = [];
  assert.equal(buildView({metrics: Object.keys(METRICS), ranking: true}, stale).missing.length, Object.keys(METRICS).length);
});

test('the metrics match the ones explore-api asks about', () => {
  const source = readFileSync(new URL('../../../explore-api/server.py', import.meta.url), 'utf8');
  const block = source.slice(source.indexOf('METRICS = {'), source.indexOf('\n}\n', source.indexOf('METRICS = {')));
  assert.deepEqual([...block.matchAll(/^ {4}"(\w+)":/gm)].map((m) => m[1]).sort(), Object.keys(METRICS).sort());
});

const real = new URL('../../static/dashboard-data.json', import.meta.url);
test('every metric draws from the real data in every layout', {skip: !existsSync(real)}, () => {
  const live = JSON.parse(readFileSync(real, 'utf8'));
  for (const id of Object.keys(METRICS))
    for (const extra of [{}, {grain: 'day'}, {grain: 'year'}, {compareYears: [2024, 2025]}, {months: [6, 7, 8]}, {compareYears: [2023, 2025], months: [7]}, {value: 'highest', ranking: true}, {value: 'latest'}] as Partial<Spec>[]) {
      const v = buildView({metrics: [id], ...extra}, live);
      const numbers = v.panels.flatMap((p) => p.lines.flatMap((l) => l.points.map((x) => x[1])));
      assert.ok(numbers.length > 0 && numbers.every((n) => Number.isFinite(n)), `${id} ${JSON.stringify(extra)}`);
      assert.ok(v.figures.every((f) => !/NaN|undefined|Infinity/.test(JSON.stringify(f))), `${id} ${JSON.stringify(v.figures)}`);
    }
});
