import type {
  IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, Logical, PrimitiveHoveredItem,
  SeriesAttachedParameter, Time,
} from 'lightweight-charts';
import type { CanvasRenderingTarget2D } from 'fancy-canvas';
import type { Anchor, Drawing } from '@forexedge/common/replay-drawings';
import { fractionalLogicalToX, pointToAnchor, timeframeSeconds, type Converter, type MagnetBar, type Point, type TimeAxis } from '../../../lib/drawings/geometry';
import { drawingShape, hitTest, TEXT_LINE_HEIGHT, TEXT_PADDING, type DrawingShape, type Hit } from '../../../lib/drawings/shapes';
import type { ReplayBar } from '../../../types/replay.types';

// The drawings on the replay chart, drawn by one lightweight-charts *series primitive*.
//
// A primitive in plain words: the chart paints on a <canvas>, so there are no HTML elements
// to move around. Instead we attach an object to the candle series; every time the chart
// repaints (zoom, scroll, resize, a new bar) it asks that object for a renderer and hands it
// the canvas, and we draw our lines in the same pass as the candles. So a drawing can never
// lag behind or drift from the bars. One primitive draws every drawing.
//
// This class is fed like ChartIndicators, at the moments the candles are: load() on a new
// state, update() for a bar event. From those bars it keeps the time axis (bar start times)
// that anchors are converted with (lib/drawings/geometry). Text is drawn with fillText:
// never HTML, so a note can't inject markup.

const FONT = '12px ui-sans-serif, system-ui, sans-serif';
const COLORS: Record<Drawing['type'], string> = {
  trendLine: '#38bdf8',
  horizontalLine: '#f59e0b',
  horizontalRay: '#f59e0b',
  verticalLine: '#a78bfa',
  rectangle: '#22d3ee',
  fibRetracement: '#f472b6',
  text: '#e2e4e9',
  position: '#e2e4e9',
};
const ZONE: Record<'profit' | 'loss' | 'neutral', string> = {
  profit: 'rgba(38, 166, 154, 0.2)', loss: 'rgba(239, 83, 80, 0.2)', neutral: 'rgba(34, 211, 238, 0.08)',
};

// The lines the position tool's label shows (set by the chart; group: the position tool)
export type PositionLabel = (d: Extract<Drawing, { type: 'position' }>) => string[];

export class ChartDrawings {
  private axis: TimeAxis = { times: [], stepSeconds: 60 };
  private bars: ReplayBar[] = [];
  private magnetBars: MagnetBar[] = [];
  private decimals = 5;
  private drawings: Drawing[] = [];
  private draft: Drawing | null = null;     // a drawing being dragged or placed, shown instead of / after the saved one
  private selectedId: string | null = null;
  private size = { width: 0, height: 0 };   // the pane, from the last paint
  private requestUpdate: (() => void) | null = null;
  private measureCtx: CanvasRenderingContext2D | null = null;
  positionLabel: PositionLabel | null = null;
  readonly primitive: ISeriesPrimitive<Time>;

  constructor(private readonly chart: IChartApi, private readonly series: ISeriesApi<'Candlestick'>) {
    const view: IPrimitivePaneView = { zOrder: () => 'top', renderer: () => this.renderer() };
    this.primitive = {
      attached: (p: SeriesAttachedParameter<Time>) => { this.requestUpdate = p.requestUpdate; },
      detached: () => { this.requestUpdate = null; },
      paneViews: () => [view],
      // the mouse cursor over a drawing (the chart shows it); clicks are handled by the page
      hitTest: (x: number, y: number): PrimitiveHoveredItem | null => {
        const hit = this.hitTest({ x, y });
        return hit ? { externalId: hit.id, zOrder: 'top', cursorStyle: hit.part === 'body' ? 'move' : 'grab' } : null;
      },
    };
    series.attachPrimitive(this.primitive);
  }

  dispose(): void {
    this.series.detachPrimitive(this.primitive);
  }

  // A full state's bars (stateVersion: load, reconnect, timeframe)
  load(bars: readonly ReplayBar[], decimals: number, timeframe: string): void {
    this.decimals = decimals;
    this.bars = [...bars];
    this.axis = { times: this.bars.map(barSeconds), stepSeconds: timeframeSeconds(timeframe) };
    this.magnetBars = this.bars.map(bidBar);
    this.redraw();
  }

  // A bar event: the current bar grew (same start) or a new one began
  update(bar: ReplayBar): void {
    const t = barSeconds(bar);
    const last = this.axis.times[this.axis.times.length - 1];
    if (last === t) {
      this.bars[this.bars.length - 1] = bar;
      this.magnetBars[this.magnetBars.length - 1] = bidBar(bar);
    } else if (last === undefined || t > last) {
      this.bars.push(bar);
      this.magnetBars.push(bidBar(bar));
      this.axis = { ...this.axis, times: [...this.axis.times, t] };
    }
    this.redraw();
  }

  shownBars(): readonly ReplayBar[] {
    return this.bars;
  }

  setDrawings(list: readonly Drawing[]): void {
    this.drawings = [...list];
    this.redraw();
  }

  setDraft(d: Drawing | null): void {
    this.draft = d;
    this.redraw();
  }

  setSelected(id: string | null): void {
    this.selectedId = id;
    this.redraw();
  }

  get decimalsShown(): number {
    return this.decimals;
  }

  timeAxis(): TimeAxis {
    return this.axis;
  }

  // The chart's current scales. The library converts whole bar numbers only (a fraction would
  // come back as x = 0), so a fraction is interpolated between its two whole neighbours.
  converter(): Converter {
    const ts = this.chart.timeScale();
    return {
      logicalToX: (l) => fractionalLogicalToX((i) => ts.logicalToCoordinate(i as Logical), l),
      xToLogical: (x) => ts.coordinateToLogical(x),
      priceToY: (p) => this.series.priceToCoordinate(p),
      yToPrice: (y) => this.series.coordinateToPrice(y),
    };
  }

  // The price pane (the left price scale is hidden, so it starts at the chart's left edge)
  paneSize(): { width: number; height: number } {
    const size = this.chart.paneSize?.(0);
    return size && size.width > 0 ? { width: size.width, height: size.height } : this.size;
  }

  anchorAt(p: Point, magnet: boolean): Anchor | null {
    if (this.axis.times.length === 0) return null;
    return pointToAnchor(this.axis, this.converter(), p, { decimals: this.decimals, magnet, bars: this.magnetBars });
  }

  // What is drawn, in order: the saved list with the draft in place of its saved copy (or after it)
  visible(): Drawing[] {
    const d = this.draft;
    if (!d) return this.drawings;
    const i = this.drawings.findIndex((x) => x.id === d.id);
    return i < 0 ? [...this.drawings, d] : this.drawings.map((x) => (x.id === d.id ? d : x));
  }

  shapes(): DrawingShape[] {
    if (this.axis.times.length === 0) return [];
    const ctx = {
      axis: this.axis, conv: this.converter(), ...this.paneSize(),
      measure: (s: string) => this.measure(s), decimals: this.decimals,
    };
    return this.visible().map((d) => drawingShape(d, ctx)).filter((s): s is DrawingShape => s !== null);
  }

  hitTest(p: Point): Hit | null {
    return hitTest(this.shapes(), p);
  }

  redraw(): void {
    this.requestUpdate?.();
  }

  // A text line's width: measured with the context the chart paints with (kept from the
  // last paint); before the first paint, an estimate (hit-testing a note before it is drawn)
  private measure(text: string): number {
    return this.measureCtx ? this.measureCtx.measureText(text).width : text.length * 7;
  }

  private renderer(): IPrimitivePaneRenderer {
    return {
      draw: (target: CanvasRenderingTarget2D) => {
        target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
          this.size = { width: mediaSize.width, height: mediaSize.height };
          ctx.font = FONT;
          this.measureCtx = ctx;
          const byId = new Map(this.visible().map((d) => [d.id, d]));
          for (const s of this.shapes()) {
            const d = byId.get(s.id);
            if (d) this.paint(ctx, d, s);
          }
        });
      },
    };
  }

  private paint(ctx: CanvasRenderingContext2D, d: Drawing, s: DrawingShape): void {
    const color = COLORS[d.type];
    ctx.save();
    ctx.font = FONT;
    for (const a of s.areas) {
      ctx.fillStyle = ZONE[a.tone];
      ctx.fillRect(Math.min(a.x1, a.x2), Math.min(a.y1, a.y2), Math.abs(a.x2 - a.x1), Math.abs(a.y2 - a.y1));
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    for (const g of s.segments) {
      ctx.setLineDash(g.dashed ? [4, 4] : []);
      ctx.beginPath();
      ctx.moveTo(g.from.x, g.from.y);
      ctx.lineTo(g.to.x, g.to.y);
      ctx.stroke();
      if (g.label) {
        ctx.fillStyle = color;
        ctx.fillText(g.label, Math.min(g.from.x, g.to.x) + 4, g.from.y - 3);
      }
    }
    ctx.setLineDash([]);
    const box = s.text;
    if (box) {
      ctx.fillStyle = 'rgba(17, 19, 24, 0.85)';
      ctx.fillRect(box.x, box.y, box.width, box.height);
      ctx.fillStyle = color;
      box.lines.forEach((line, i) => ctx.fillText(line, box.x + TEXT_PADDING, box.y + TEXT_PADDING + (i + 1) * TEXT_LINE_HEIGHT - 3));
    }
    if (d.type === 'position' && this.positionLabel) {
      const lines = this.positionLabel(d);
      const entry = s.handles.find((h) => h.key === 'entry');
      if (entry && lines.length > 0) {
        const w = Math.max(...lines.map((l) => this.measure(l))) + 2 * TEXT_PADDING;
        const h = lines.length * TEXT_LINE_HEIGHT + 2 * TEXT_PADDING;
        ctx.fillStyle = 'rgba(17, 19, 24, 0.9)';
        ctx.fillRect(entry.x + 4, entry.y + 4, w, h);
        ctx.fillStyle = '#e2e4e9';
        lines.forEach((line, i) => ctx.fillText(line, entry.x + 4 + TEXT_PADDING, entry.y + 4 + TEXT_PADDING + (i + 1) * TEXT_LINE_HEIGHT - 3));
      }
    }
    if (d.id === this.selectedId) {
      for (const h of s.handles) {
        ctx.beginPath();
        ctx.arc(h.x, h.y, 4, 0, Math.PI * 2);
        ctx.fillStyle = '#111318';
        ctx.fill();
        ctx.strokeStyle = '#e2e4e9';
        ctx.stroke();
      }
    }
    ctx.restore();
  }
}

const barSeconds = (b: ReplayBar) => Date.parse(b.time) / 1000;
const bidBar = (b: ReplayBar): MagnetBar => ({
  open: Number(b.bid.open), high: Number(b.bid.high), low: Number(b.bid.low), close: Number(b.bid.close),
});
