'use client';

import { createContext, useCallback, useContext, useEffect, useEffectEvent, useRef, useState, type RefObject } from 'react';
import type { IChartApi } from 'lightweight-charts';
import { MAX_DRAWINGS, normalizeNoteText, TEXT_MAX_CHARS, type Anchor, type Drawing } from '@forexedge/common/replay-drawings';
import { clicksNeeded, createDrawing, dragDrawing, type ActiveTool, type DrawingTool } from '../../../lib/drawings/edit';
import type { Point } from '../../../lib/drawings/geometry';
import type { HandleKey } from '../../../lib/drawings/shapes';
import { keyBelongsElsewhere } from '../../../lib/keys';
import { decimalToPoints } from '../../../lib/replay';
import { cn } from '../../../lib/cn';
import type { ReplayDrawings } from '../../../hooks/useReplayDrawings';
import type { OrderPanelHandle } from '../ReplayOrderPanel';
import { newIndicatorId as newDrawingId } from '../indicators/ReplayIndicators';
import type { ChartDrawings } from './chart-drawings';

// What the replay screen shares with its chart: a flag the keyboard shortcuts read (a
// drawing tool is active or a note is being edited), and the order form the position tool
// may fill. The ended view provides none (no shortcuts, no order form).
export interface ReplayChartLinks {
  drawingBusy: RefObject<boolean>;
  orderPanel: RefObject<OrderPanelHandle | null> | null;
}
export const ReplayChartLinksContext = createContext<ReplayChartLinks | null>(null);
export const useReplayChartLinks = () => useContext(ReplayChartLinksContext);

export const TOOLS: { tool: ActiveTool; label: string; glyph: string }[] = [
  { tool: 'select', label: 'Select', glyph: '↖' },
  { tool: 'trendLine', label: 'Trend line', glyph: '╱' },
  { tool: 'horizontalLine', label: 'Horizontal line', glyph: '─' },
  { tool: 'horizontalRay', label: 'Horizontal ray', glyph: '→' },
  { tool: 'verticalLine', label: 'Vertical line', glyph: '│' },
  { tool: 'rectangle', label: 'Rectangle', glyph: '▭' },
  { tool: 'fibRetracement', label: 'Fibonacci retracement', glyph: 'F' },
  { tool: 'text', label: 'Text note', glyph: 'T' },
  { tool: 'long', label: 'Long position', glyph: 'L' },
  { tool: 'short', label: 'Short position', glyph: 'S' },
];

interface NoteDraft { id: string; at: Anchor; text: string; existing: boolean; x: number; y: number }

interface DragState {
  id: string;
  part: HandleKey | 'body';
  magnet: boolean;
  from: Anchor;
  original: Drawing;
  current: Drawing;
}

export interface DrawingTools {
  tool: ActiveTool;
  setTool: (t: ActiveTool) => void;
  magnet: boolean;
  toggleMagnet: () => void;
  selectedId: string | null;
  note: NoteDraft | null;
  setNoteText: (text: string) => void;
  commitNote: () => void;
  cancelNote: () => void;
  noteProblem: string | null;
  problem: string | null;
  // the selected drawing, and a change to it saved (the position tool's lots)
  selected: Drawing | null;
  update: (d: Drawing) => void;
}

// A new position tool's stop distance: the mean bid range of the last 20 bars, in points
function typicalRangePoints(bars: ReturnType<ChartDrawings['shownBars']>, decimals: number): number {
  const recent = bars.slice(-20);
  if (recent.length === 0) return 10;
  const ranges = recent.map((b) => (decimalToPoints(b.bid.high, decimals) ?? 0) - (decimalToPoints(b.bid.low, decimals) ?? 0));
  return Math.max(10, Math.round(ranges.reduce((a, b) => a + b, 0) / ranges.length));
}

// The drawing tools on the chart: the active tool, the selection, the pointer flow and the
// Delete/Esc keys. Pointer flow in plain words:
//   pointerdown (capture phase, before the chart sees it): with a tool, the click becomes an
//     anchor; in Select, our hit-test asks which drawing (and which handle) is under the
//     pointer. On a hit we keep the event from the chart, switch the chart's own scroll and
//     zoom off for the drag and capture the pointer; on nothing, the chart pans as usual.
//   pointermove: the drag updates a draft copy of the drawing (the primitive redraws it),
//     or a two-click tool shows the shape between its first anchor and the pointer.
//   pointerup: the draft is committed and saved; scroll and zoom come back on.
export function useDrawingTools(opts: {
  containerRef: RefObject<HTMLDivElement | null>;
  chartRef: RefObject<IChartApi | null>;
  drawingsRef: RefObject<ChartDrawings | null>;
  store: ReplayDrawings;
  busyRef: RefObject<boolean>;
  lots: number;
}): DrawingTools {
  const { containerRef, chartRef, drawingsRef, store, busyRef } = opts;
  const [tool, setToolState] = useState<ActiveTool>('select');
  const [magnet, setMagnet] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [note, setNote] = useState<NoteDraft | null>(null);
  const [noteProblem, setNoteProblem] = useState<string | null>(null);
  const [localProblem, setLocalProblem] = useState<string | null>(null);
  const pending = useRef<Anchor[]>([]);
  const drag = useRef<DragState | null>(null);
  const busy = tool !== 'select' || note !== null;
  useEffect(() => {
    busyRef.current = busy;
    return () => { busyRef.current = false; };
  }, [busy, busyRef]);

  useEffect(() => { drawingsRef.current?.setDrawings(store.drawings); }, [store.drawings, drawingsRef]);
  useEffect(() => { drawingsRef.current?.setSelected(selectedId); }, [selectedId, drawingsRef]);
  // a selection whose drawing is gone (deleted, or another tab's list arrived)
  useEffect(() => {
    if (selectedId && !store.drawings.some((d) => d.id === selectedId)) setSelectedId(null);
  }, [store.drawings, selectedId]);

  const setTool = useCallback((t: ActiveTool) => {
    pending.current = [];
    drawingsRef.current?.setDraft(null);
    setLocalProblem(null);
    setToolState(t);
  }, [drawingsRef]);

  const add = useCallback((d: Drawing) => {
    if (store.drawings.length >= MAX_DRAWINGS) {
      setLocalProblem(`At most ${MAX_DRAWINGS} drawings per session`);
      return false;
    }
    const next = [...store.drawings, d];
    drawingsRef.current?.setDrawings(next);
    store.save(next);
    setSelectedId(d.id);
    return true;
  }, [store, drawingsRef]);

  const replace = useCallback((d: Drawing) => {
    const next = store.drawings.map((x) => (x.id === d.id ? d : x));
    drawingsRef.current?.setDrawings(next);
    store.save(next);
  }, [store, drawingsRef]);

  const pointOf = (e: PointerEvent | MouseEvent): Point | null => {
    const el = containerRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const p = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    const size = drawingsRef.current?.paneSize();
    if (size && size.width > 0 && (p.x < 0 || p.y < 0 || p.x > size.width || p.y > size.height)) return null;
    return p;
  };

  const setChartScroll = (on: boolean) => chartRef.current?.applyOptions({ handleScroll: on, handleScale: on });

  const onPointerDown = useEffectEvent((e: PointerEvent) => {
    const layer = drawingsRef.current;
    if (e.button !== 0 || !layer || !store.loaded || note) return;
    const p = pointOf(e);
    if (!p) return;
    if (tool !== 'select') {
      const anchor = layer.anchorAt(p, magnet);
      if (!anchor) return;
      e.preventDefault();
      e.stopPropagation();
      if (tool === 'text') {
        pending.current = [];
        setNoteProblem(null);
        setNote({ id: newDrawingId(), at: anchor, text: '', existing: false, x: p.x, y: p.y });
        return;
      }
      pending.current = [...pending.current, anchor];
      if (pending.current.length < clicksNeeded(tool)) return;
      const created = createDrawing(tool as DrawingTool, pending.current, null, {
        id: newDrawingId(), axis: layer.timeAxis(), decimals: layer.decimalsShown,
        riskPoints: typicalRangePoints(layer.shownBars(), layer.decimalsShown), lots: opts.lots,
      });
      pending.current = [];
      layer.setDraft(null);
      if (created && add(created)) setToolState('select');
      return;
    }
    const hit = layer.hitTest(p);
    if (!hit) {
      setSelectedId(null);
      return;
    }
    const original = store.drawings.find((d) => d.id === hit.id);
    const useMagnet = magnet && hit.part !== 'body';
    const from = layer.anchorAt(p, useMagnet);
    e.preventDefault();
    e.stopPropagation();
    setSelectedId(hit.id);
    if (!original || !from) return;
    drag.current = { id: hit.id, part: hit.part, magnet: useMagnet, from, original, current: original };
    setChartScroll(false);
    containerRef.current?.setPointerCapture?.(e.pointerId);
  });

  const onPointerMove = useEffectEvent((e: PointerEvent) => {
    const layer = drawingsRef.current;
    if (!layer) return;
    const d = drag.current;
    const p = pointOf(e);
    if (d) {
      e.stopPropagation();
      const to = p && layer.anchorAt(p, d.magnet);
      if (!to) return;
      d.current = dragDrawing(d.original, d.part, d.from, to, { axis: layer.timeAxis(), decimals: layer.decimalsShown });
      layer.setDraft(d.current);
      return;
    }
    if (tool !== 'select' && tool !== 'text' && pending.current.length === 1 && clicksNeeded(tool) === 2 && p) {
      const to = layer.anchorAt(p, magnet);
      const preview = to && createDrawing(tool, [pending.current[0], to], null, {
        id: 'draft', axis: layer.timeAxis(), decimals: layer.decimalsShown, riskPoints: 10, lots: opts.lots,
      });
      layer.setDraft(preview ?? null);
    }
  });

  const onPointerUp = useEffectEvent((e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    e.stopPropagation();
    drag.current = null;
    setChartScroll(true);
    containerRef.current?.releasePointerCapture?.(e.pointerId);
    if (d.current !== d.original && JSON.stringify(d.current) !== JSON.stringify(d.original)) replace(d.current);
    drawingsRef.current?.setDraft(null);
  });

  // the mouse events the browser derives from a pointer we took (the chart listens to them too)
  const onMouseDown = useEffectEvent((e: MouseEvent) => {
    if (drag.current || tool !== 'select') e.stopPropagation();
  });

  const onDoubleClick = useEffectEvent((e: MouseEvent) => {
    const layer = drawingsRef.current;
    const p = layer && pointOf(e);
    const hit = p && layer.hitTest(p);
    const d = hit ? store.drawings.find((x) => x.id === hit.id) : undefined;
    if (!d || d.type !== 'text' || !p) return;
    e.stopPropagation();
    setNoteProblem(null);
    setNote({ id: d.id, at: d.at, text: d.text, existing: true, x: p.x, y: p.y });
  });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const down = (e: PointerEvent) => onPointerDown(e);
    const move = (e: PointerEvent) => onPointerMove(e);
    const up = (e: PointerEvent) => onPointerUp(e);
    const mouse = (e: MouseEvent) => onMouseDown(e);
    const dbl = (e: MouseEvent) => onDoubleClick(e);
    el.addEventListener('pointerdown', down, true);
    el.addEventListener('pointermove', move, true);
    el.addEventListener('pointerup', up, true);
    el.addEventListener('pointercancel', up, true);
    el.addEventListener('mousedown', mouse, true);
    el.addEventListener('dblclick', dbl, true);
    return () => {
      el.removeEventListener('pointerdown', down, true);
      el.removeEventListener('pointermove', move, true);
      el.removeEventListener('pointerup', up, true);
      el.removeEventListener('pointercancel', up, true);
      el.removeEventListener('mousedown', mouse, true);
      el.removeEventListener('dblclick', dbl, true);
    };
  }, [containerRef]);

  // Delete removes the selected drawing; Esc cancels a tool (and its first anchor), else
  // clears the selection. Never while typing (the note's text box is a textarea) or in a dialog.
  const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    if (keyBelongsElsewhere(e)) return;
    if (e.key === 'Escape') {
      if (tool !== 'select') {
        e.preventDefault();
        setTool('select');
      } else if (selectedId) {
        setSelectedId(null);
      }
      return;
    }
    if (e.key === 'Delete' && selectedId && !drag.current) {
      e.preventDefault();
      const next = store.drawings.filter((d) => d.id !== selectedId);
      drawingsRef.current?.setDrawings(next);
      store.save(next);
      setSelectedId(null);
    }
  });
  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKeyDown(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  const commitNote = useCallback(() => {
    if (!note) return;
    const checked = normalizeNoteText(note.text);
    if ('error' in checked) {
      setNoteProblem(`A note ${checked.error}`);
      return;
    }
    const d: Drawing = { id: note.id, type: 'text', at: note.at, text: checked.text };
    if (note.existing) replace(d);
    else if (!add(d)) return;
    setNote(null);
    setNoteProblem(null);
    setToolState('select');
  }, [note, add, replace]);
  const cancelNote = useCallback(() => {
    setNote(null);
    setNoteProblem(null);
    setToolState('select');
  }, []);
  const setNoteText = useCallback((text: string) => setNote((n) => (n ? { ...n, text } : n)), []);

  return {
    tool, setTool, magnet, toggleMagnet: () => setMagnet((m) => !m), selectedId, note, setNoteText, commitNote, cancelNote,
    noteProblem, problem: localProblem ?? store.problem,
    selected: store.drawings.find((d) => d.id === selectedId) ?? null, update: replace,
  };
}

// The toolbar on the chart's left edge
export function DrawingToolbar({ tools, disabled }: { tools: DrawingTools; disabled: boolean }) {
  return (
    <div role="toolbar" aria-label="Drawing tools" aria-orientation="vertical" data-testid="replay-drawing-toolbar"
      className="w-9 shrink-0 flex flex-col items-center gap-1 py-2 border-r border-terminal-border bg-terminal-surface">
      {TOOLS.map(({ tool, label, glyph }) => (
        <button key={tool} type="button" title={label} aria-label={label} aria-pressed={tools.tool === tool} disabled={disabled}
          onClick={() => tools.setTool(tool)}
          className={cn('w-7 h-7 rounded text-[13px] leading-none disabled:opacity-40',
            tools.tool === tool ? 'bg-accent-blue/20 text-[#e2e4e9]' : 'text-terminal-muted hover:text-[#e2e4e9]',
            tool === 'long' && 'text-accent-green', tool === 'short' && 'text-accent-red')}>
          {glyph}
        </button>
      ))}
      <div className="w-5 border-t border-terminal-border my-1" />
      <button type="button" title="Magnet: snap to the bar's open, high, low or close" aria-label="Magnet"
        aria-pressed={tools.magnet} disabled={disabled} onClick={tools.toggleMagnet}
        className={cn('w-7 h-7 rounded text-[12px] disabled:opacity-40',
          tools.magnet ? 'bg-amber-400/20 text-amber-200' : 'text-terminal-muted hover:text-[#e2e4e9]')}>
        U
      </button>
    </div>
  );
}

// The note's text box, at the note on the chart: Enter saves, Shift+Enter adds a line, Esc cancels
export function NoteEditor({ tools }: { tools: DrawingTools }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const note = tools.note;
  useEffect(() => { ref.current?.focus(); }, [note?.id]);
  if (!note) return null;
  const length = [...note.text.trim()].length;
  return (
    <div className="absolute z-20 w-56" style={{ left: note.x, top: note.y }} data-testid="replay-note-editor">
      <textarea ref={ref} aria-label="Note text" value={note.text} rows={3}
        onChange={(e) => tools.setNoteText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); tools.commitNote(); }
          if (e.key === 'Escape') { e.preventDefault(); tools.cancelNote(); }
        }}
        className="w-full bg-terminal-elevated border border-accent-blue rounded px-2 py-1 text-[12px] text-[#e2e4e9] focus:outline-none" />
      <div className="flex justify-between text-[10px] text-terminal-muted">
        <span>Enter saves · Esc cancels</span>
        <span className={length > TEXT_MAX_CHARS ? 'text-accent-red' : ''}>{length}/{TEXT_MAX_CHARS}</span>
      </div>
      {tools.noteProblem && <p role="alert" className="text-[11px] text-accent-red">{tools.noteProblem}</p>}
    </div>
  );
}
