'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createChart, createSeriesMarkers, CandlestickSeries } from 'lightweight-charts';
import type {
  CandlestickData, IChartApi, ISeriesApi, ISeriesMarkersPluginApi, MouseEventParams, Time, UTCTimestamp,
} from 'lightweight-charts';
import { useAppSelector } from '../../store';
import { useReplayIndicators } from '../../hooks/useReplayIndicators';
import type { Values } from '../../lib/indicators/stream';
import { selectReplayCalendarEvents } from '../../store/slices/replay.slice';
import { CANDLE_OPTIONS, CHART_OPTIONS } from '../charts/chart-options';
import type { CalendarEvent, ReplayBar } from '../../types/replay.types';
import { calendarMarkers, CalendarHoverCard, ReplayCalendarBar, shownCalendarEvents } from './ReplayCalendar';
import { ChartIndicators } from './indicators/chart-indicators';
import { IndicatorLegend, IndicatorPicker } from './indicators/ReplayIndicators';
import { useReplayDrawings } from '../../hooks/useReplayDrawings';
import { ChartDrawings } from './drawings/chart-drawings';
import { DrawingToolbar, NoteEditor, useDrawingTools, useReplayChartLinks } from './drawings/ReplayDrawings';
import { positionLabelLines, PositionToolPanel, usePositionContext } from './drawings/PositionTool';

// Bars shown when a state loads; the rest of the 500 are a scroll to the left away
const VISIBLE_BARS = 150;

// Bid candles, as MetaTrader draws them: exact prices (a mid can fall between two
// points), and the side a long's stop loss is checked on. The ask is in the order panel.
export function toReplayCandle(bar: ReplayBar): CandlestickData<UTCTimestamp> {
  return {
    time: (Date.parse(bar.time) / 1000) as UTCTimestamp, // a branded number, so the cast is required
    open: Number(bar.bid.open),
    high: Number(bar.bid.high),
    low: Number(bar.bid.low),
    close: Number(bar.bid.close),
  };
}

// The replay chart. lightweight-charts keeps its own copy of the bars, so React only
// tells it what changed:
//   a new full state (stateVersion: load, reconnect, timeframe) -> setData, all bars
//   the current bar changed -> update(bar): same start time redraws that candle in
//   place (the partial bar grows); a later start time adds a candle
// Calendar events the clock has reached (the server sends no later one) are markers on
// the bar that holds them; hovering that bar shows their card.
// Indicators (ChartIndicators) follow the candles at the same two moments: right after
// setData they load from the same bars, right after update they take the same bar. Their
// settings come from the server (useReplayIndicators), their values never enter Redux.
// Drawings (ChartDrawings, a series primitive) take the same bars at the same moments, so
// their anchors convert on the bars drawn; the list comes from the server (useReplayDrawings).
export function ReplayChart() {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const stateVersion = useAppSelector((s) => s.replay.stateVersion);
  const bars = useAppSelector((s) => s.replay.bars);
  const currentBar = useAppSelector((s) => s.replay.currentBar);
  const priceDecimals = useAppSelector((s) => s.replay.priceDecimals);
  const calendar = useAppSelector(selectReplayCalendarEvents);
  const covered = useAppSelector((s) => s.replay.calendar.covered);
  const [showMedium, setShowMedium] = useState(false);
  const shown = useMemo(() => shownCalendarEvents(calendar, showMedium), [calendar, showMedium]);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const [hover, setHover] = useState<{ events: CalendarEvent[]; x: number; y: number } | null>(null);
  const sessionId = useAppSelector((s) => s.replay.session?.id ?? null);
  const indicatorState = useReplayIndicators(sessionId);
  const indicatorsRef = useRef<ChartIndicators | null>(null);
  const [latestValues, setLatestValues] = useState<Map<string, Values>>(new Map());
  const timeframe = useAppSelector((s) => s.replay.session?.timeframe ?? '1m');
  const drawingsRef = useRef<ChartDrawings | null>(null);
  const drawingStore = useReplayDrawings(sessionId);
  const links = useReplayChartLinks();
  const localBusy = useRef(false);
  const tools = useDrawingTools({
    containerRef, chartRef, drawingsRef, store: drawingStore, busyRef: links?.drawingBusy ?? localBusy, lots: 0.1,
  });
  // the position tool's label on the canvas: its numbers and its outcome on the bars shown
  // (read at each paint through a ref, so the label follows every bar)
  const position = usePositionContext();
  const positionRef = useRef(position);
  positionRef.current = position;
  useEffect(() => {
    const layer = drawingsRef.current;
    if (!layer) return;
    layer.positionLabel = (d) => positionLabelLines(d, positionRef.current.contract, positionRef.current.outcome(d));
    layer.redraw();
  }, [position.contract]);
  // read by the crosshair handler, which is subscribed once
  const shownRef = useRef(shown);
  shownRef.current = shown;
  // read by the reload effect, which must run on a new state only, not on every bar
  const latest = useRef({ bars, currentBar, priceDecimals, timeframe });
  latest.current = { bars, currentBar, priceDecimals, timeframe };

  // The chart is created in a layout effect: React runs every layout effect of a commit before
  // any passive effect, so the chart and its layers exist when the effects that feed them run.
  // Those include useDrawingTools' (the saved list, the selection) and the position label's,
  // which are declared above this one (hooks run in order). As a passive effect declared here,
  // the chart was created after them: a list already in RTK Query's cache at mount (reopening
  // a session, the ended view) was handed to a layer that didn't exist yet, and never again.
  useLayoutEffect(() => {
    if (!containerRef.current) return;
    const chart = createChart(containerRef.current, {
      ...CHART_OPTIONS,
      width: containerRef.current.clientWidth,
      height: containerRef.current.clientHeight,
    });
    const series = chart.addSeries(CandlestickSeries, CANDLE_OPTIONS);
    chartRef.current = chart;
    seriesRef.current = series;
    markersRef.current = createSeriesMarkers(series, []);
    indicatorsRef.current = new ChartIndicators(chart, setLatestValues);
    drawingsRef.current = new ChartDrawings(chart, series);
    const onCrosshair = (param: MouseEventParams<Time>) => {
      const here = param.time === undefined || !param.point ? []
        : shownRef.current.filter((e) => Date.parse(e.barTime) / 1000 === param.time);
      setHover(here.length > 0 && param.point ? { events: here, x: param.point.x, y: param.point.y } : null);
    };
    chart.subscribeCrosshairMove(onCrosshair);
    const ro = new ResizeObserver(() => {
      if (containerRef.current) {
        chart.applyOptions({ width: containerRef.current.clientWidth, height: containerRef.current.clientHeight });
      }
    });
    ro.observe(containerRef.current);
    return () => {
      ro.disconnect();
      chart.unsubscribeCrosshairMove(onCrosshair);
      markersRef.current = null;
      indicatorsRef.current?.dispose();
      indicatorsRef.current = null;
      drawingsRef.current?.dispose();
      drawingsRef.current = null;
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, []);

  // EUR/USD and GBP/USD 5 decimals, USD/JPY and XAU/USD 3 (the server's priceDecimals)
  useEffect(() => {
    seriesRef.current?.applyOptions({
      priceFormat: { type: 'price', precision: priceDecimals, minMove: Number((10 ** -priceDecimals).toFixed(priceDecimals)) },
    });
  }, [priceDecimals]);

  // Declared before the bar effect: on a new state, setData runs first
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    const { bars: history, currentBar: current, priceDecimals: decimals, timeframe: tf } = latest.current;
    const all = current ? [...history, current] : history;
    const data = all.map(toReplayCandle);
    series.setData(data);
    indicatorsRef.current?.load(all, decimals);
    drawingsRef.current?.load(all, decimals, tf);
    if (data.length > 0) {
      chartRef.current?.timeScale().setVisibleLogicalRange({ from: data.length - VISIBLE_BARS, to: data.length + 5 });
    }
  }, [stateVersion]);

  useEffect(() => {
    if (!currentBar) return;
    seriesRef.current?.update(toReplayCandle(currentBar));
    indicatorsRef.current?.update(currentBar);
    drawingsRef.current?.update(currentBar);
  }, [currentBar]);

  // The saved list changed (or another session's arrived): only what changed is redrawn
  useEffect(() => {
    indicatorsRef.current?.setConfigs(indicatorState.indicators);
  }, [indicatorState.indicators]);

  // After the bars (declared later): a new state's markers land on its new bars
  useEffect(() => {
    markersRef.current?.setMarkers(calendarMarkers(shown));
  }, [shown, stateVersion]);

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="flex items-center border-b border-terminal-border shrink-0">
        <div className="flex-1 min-w-0 [&>div]:border-b-0">
          <ReplayCalendarBar covered={covered} shown={shown.length} showMedium={showMedium}
            onToggleMedium={() => setShowMedium((v) => !v)} />
        </div>
        <div className="px-3"><IndicatorPicker state={indicatorState} /></div>
      </div>
      {/* the hover card is placed in the chart pane's own coordinates */}
      <div className="flex-1 min-h-0 flex">
        <DrawingToolbar tools={tools} disabled={!drawingStore.loaded} />
        <div className="relative flex-1 min-h-0 flex">
          <div ref={containerRef} data-testid="replay-chart" className="flex-1 min-h-0"
            style={{ cursor: tools.tool === 'select' ? undefined : 'crosshair' }} />
          <IndicatorLegend state={indicatorState} latest={latestValues} priceDecimals={priceDecimals} />
          {hover && <CalendarHoverCard events={hover.events} x={hover.x} y={hover.y} />}
          <NoteEditor tools={tools} />
          {tools.selected?.type === 'position' && (
            <PositionToolPanel tool={tools.selected} onChange={tools.update} />
          )}
          {tools.problem && (
            <p role="alert" data-testid="replay-drawings-problem"
              className="absolute left-2 bottom-8 z-10 rounded bg-terminal-surface border border-accent-red/40 px-2 py-1 text-[11px] text-accent-red">
              {tools.problem}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
