import { HistogramSeries, LineSeries, LineStyle } from 'lightweight-charts';
import type {
  HistogramData, IChartApi, ISeriesApi, LineData, LineWidth, UTCTimestamp, WhitespaceData,
} from 'lightweight-charts';
import type { IndicatorConfig } from '@forexedge/common/replay-indicators';
import { IndicatorEngine, isOverlay, levels, outputLines, valueDecimals, type OutputLine } from '../../../lib/indicators/engine';
import { toPointBar, type PointBar } from '../../../lib/indicators/points';
import type { Values } from '../../../lib/indicators/stream';
import type { ReplayBar } from '../../../types/replay.types';

// Stretch factors: the candles keep most of the height, each indicator pane a share
const PRICE_PANE_STRETCH = 3;
const INDICATOR_PANE_STRETCH = 1;

interface Instance {
  key: string;            // the config as JSON: any change of settings makes a new instance
  config: IndicatorConfig;
  engine: IndicatorEngine;
  series: { line: OutputLine; api: ISeriesApi<'Line'> | ISeriesApi<'Histogram'> }[];
}

type Point = LineData<UTCTimestamp> | HistogramData<UTCTimestamp> | WhitespaceData<UTCTimestamp>;

// A blank value is a whitespace point: the time stays on the axis, nothing is drawn
function point(line: OutputLine, time: number, value: number | null): Point {
  const t = time as UTCTimestamp;
  if (value === null) return { time: t };
  if (line.kind === 'histogram') return { time: t, value, color: value >= 0 ? line.color : line.downColor };
  return { time: t, value };
}

// The indicators drawn on the replay chart, kept next to the candle series and fed at the
// same moments (ReplayChart): load() with a full state, update() with each bar event.
// Values live here and in lightweight-charts' series, never in Redux: a step changes a
// handful of numbers per indicator, and the chart only needs series.update for them.
//   overlays (SMA, EMA, BB)            pane 0, over the candles
//   RSI, MACD, ATR, Stochastic          a pane each, below, in the list's order
// A hidden indicator has no engine and no series (its pane goes too); showing it again
// computes it from the bars kept here. lightweight-charts removes a pane once its last
// series is removed, so the panes are re-laid in order whenever the pane indicators change.
export class ChartIndicators {
  private bars: PointBar[] = [];
  private decimals = 5;
  private configs: IndicatorConfig[] = [];
  private readonly overlays = new Map<string, Instance>();   // by indicator id
  private panes: Instance[] = [];                            // in pane order (pane i + 1)
  private readonly latest = new Map<string, Values>();

  constructor(private readonly chart: IChartApi, private readonly onLatest: (latest: Map<string, Values>) => void) {}

  // A full state (load, reconnect, timeframe switch): every visible indicator again
  load(bars: readonly ReplayBar[], decimals: number): void {
    this.decimals = decimals;
    this.bars = bars.map((b) => toPointBar(b, decimals));
    this.clear();
    this.setConfigs(this.configs);
    this.onLatest(new Map(this.latest));
  }

  // A bar event: the same start time redraws the current bar's values, a later one adds a bar
  update(bar: ReplayBar): void {
    const p = toPointBar(bar, this.decimals);
    const last = this.bars.at(-1);
    if (last && p.time < last.time) return; // never sent by the page (it keeps one timeframe's bars in order)
    if (last && p.time === last.time) this.bars[this.bars.length - 1] = p;
    else this.bars.push(p);
    for (const inst of this.instances()) {
      const values = inst.engine.update(p);
      for (const s of inst.series) s.api.update(point(s.line, p.time, values[s.line.key]) as never);
      this.latest.set(inst.config.id, values);
    }
    this.onLatest(new Map(this.latest));
  }

  // The saved list changed (added, edited, hidden, removed, or another session's list)
  setConfigs(configs: readonly IndicatorConfig[]): void {
    this.configs = [...configs];
    const visible = configs.filter((c) => c.visible);
    const keyOf = (c: IndicatorConfig) => JSON.stringify(c);
    let changed = false;

    // overlays: only the ones that changed
    const nextOverlays = visible.filter(isOverlay);
    for (const [id, inst] of [...this.overlays]) {
      if (!nextOverlays.some((c) => keyOf(c) === inst.key)) {
        this.remove(inst);
        this.overlays.delete(id);
        changed = true;
      }
    }
    for (const c of nextOverlays) {
      if (!this.overlays.has(c.id)) {
        this.overlays.set(c.id, this.create(c, 0));
        changed = true;
      }
    }

    // panes: re-laid in list order when the pane indicators change at all
    const nextPanes = visible.filter((c) => !isOverlay(c));
    if (nextPanes.map(keyOf).join('\n') !== this.panes.map((p) => p.key).join('\n')) {
      for (const inst of this.panes) this.remove(inst);
      this.panes = nextPanes.map((c, i) => this.create(c, i + 1));
      const panes = this.chart.panes();
      panes.forEach((pane, i) => pane.setStretchFactor(i === 0 ? PRICE_PANE_STRETCH : INDICATOR_PANE_STRETCH));
      changed = true;
    }
    if (changed) this.onLatest(new Map(this.latest));
  }

  dispose(): void {
    this.clear();
  }

  private instances(): Instance[] {
    return [...this.overlays.values(), ...this.panes];
  }

  private clear(): void {
    for (const inst of this.instances()) this.remove(inst);
    this.overlays.clear();
    this.panes = [];
  }

  private create(config: IndicatorConfig, paneIndex: number): Instance {
    const engine = new IndicatorEngine(config, this.decimals);
    const values = engine.load(this.bars);
    const precision = valueDecimals(config, this.decimals);
    const priceFormat = { type: 'price' as const, precision, minMove: Number((10 ** -precision).toFixed(precision)) };
    const lineWidth = config.settings.lineWidth as LineWidth;
    const series = outputLines(config).map((line) => {
      const common = { priceLineVisible: false, lastValueVisible: false, priceFormat, title: '' };
      const api = line.kind === 'histogram'
        ? this.chart.addSeries(HistogramSeries, { ...common, color: line.color }, paneIndex)
        : this.chart.addSeries(LineSeries, { ...common, color: line.color, lineWidth, crosshairMarkerVisible: false }, paneIndex);
      api.setData(this.bars.map((b, i) => point(line, b.time, values[line.key][i])) as never);
      return { line, api };
    });
    for (const level of levels(config)) {
      series[0]?.api.createPriceLine({
        price: level, color: '#4b5563', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: false, title: '',
      });
    }
    const last = this.bars.length - 1;
    if (last >= 0) this.latest.set(config.id, Object.fromEntries(Object.keys(values).map((k) => [k, values[k][last]])));
    else this.latest.delete(config.id);
    return { key: JSON.stringify(config), config, engine, series };
  }

  private remove(inst: Instance): void {
    for (const s of inst.series) this.chart.removeSeries(s.api);
    this.latest.delete(inst.config.id);
  }
}
