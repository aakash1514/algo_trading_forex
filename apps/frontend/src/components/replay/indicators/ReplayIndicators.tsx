'use client';

import { useState, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  defaultIndicator, INDICATOR_SPECS, INDICATOR_TYPES, indicatorTitle, MAX_INDICATORS, PRICE_SOURCES,
  type FieldSpec, type IndicatorConfig, type IndicatorType,
} from '@forexedge/common/replay-indicators';
import { outputLines, valueDecimals } from '../../../lib/indicators/engine';
import type { Values } from '../../../lib/indicators/stream';
import type { ReplayIndicators } from '../../../hooks/useReplayIndicators';

const OVERLAYS = INDICATOR_TYPES.filter((t) => INDICATOR_SPECS[t].pane === 'price');
const PANES = INDICATOR_TYPES.filter((t) => INDICATOR_SPECS[t].pane === 'own');

// A random v4 uuid for a new instance. getRandomValues works on every page (randomUUID
// needs a secure context).
export function newIndicatorId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const dialogClass = 'fixed left-1/2 top-1/2 z-50 w-[min(26rem,calc(100vw-2rem))] max-h-[85vh] overflow-y-auto '
  + '-translate-x-1/2 -translate-y-1/2 rounded-lg border border-terminal-border bg-terminal-surface p-4 space-y-3 text-[12px] text-[#e2e4e9]';
const smallButton = 'px-1.5 py-0.5 rounded border border-terminal-border text-[10px] text-terminal-muted hover:text-[#e2e4e9] disabled:opacity-40';

// "Indicators": a picker of the built-in types. Picking one adds it with its defaults and
// saves the list (the server keeps it with the session).
export function IndicatorPicker({ state }: { state: ReplayIndicators }) {
  const [open, setOpen] = useState(false);
  const full = state.indicators.length >= MAX_INDICATORS;

  async function add(type: IndicatorType) {
    if (await state.save([...state.indicators, defaultIndicator(type, newIndicatorId())])) setOpen(false);
  }

  const group = (title: string, types: IndicatorType[]) => (
    <div className="space-y-1">
      <p className="text-[10px] uppercase tracking-wider text-terminal-muted">{title}</p>
      {types.map((t) => (
        <button key={t} type="button" onClick={() => void add(t)} disabled={full || state.saving || !state.loaded}
          data-testid={`indicator-add-${t}`}
          className="w-full text-left px-2 py-1.5 rounded border border-terminal-border hover:bg-white/5 disabled:opacity-40">
          {INDICATOR_SPECS[t].label}
        </button>
      ))}
    </div>
  );

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button type="button" data-testid="replay-indicators-button" disabled={!state.loaded}
          className="px-2 py-0.5 rounded border border-terminal-border text-[11px] text-[#e2e4e9] hover:bg-white/5 disabled:opacity-40">
          Indicators
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/60 z-40" />
        <Dialog.Content data-testid="replay-indicator-picker" className={dialogClass}>
          <Dialog.Title className="text-[13px] font-medium">Add an indicator</Dialog.Title>
          <Dialog.Description className="text-terminal-muted">
            Computed from the bars on the chart only (up to the replay clock), on its timeframe. Up to {MAX_INDICATORS} per replay.
          </Dialog.Description>
          {group('On the price', OVERLAYS)}
          {group('In a pane below', PANES)}
          {full && <p className="text-amber-300">This replay has {MAX_INDICATORS} indicators already; remove one first.</p>}
          {state.problem && <p role="alert" className="text-accent-red">{state.problem}</p>}
          <div className="flex justify-end">
            <Dialog.Close asChild>
              <button type="button" className="px-3 py-1.5 rounded border border-terminal-border text-terminal-muted hover:text-[#e2e4e9]">
                Close
              </button>
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// The latest values of an instance, as text in its lines' colours; '—' while warming up
function LegendValues({ config, values, priceDecimals }: { config: IndicatorConfig; values?: Values; priceDecimals: number }) {
  const decimals = valueDecimals(config, priceDecimals);
  return (
    <>
      {outputLines(config).map((line) => {
        const v = values?.[line.key];
        return (
          <span key={line.key} style={{ color: line.color }} className="tabular-nums">
            {v === null || v === undefined ? '—' : v.toFixed(decimals)}
          </span>
        );
      })}
    </>
  );
}

// The list of indicators over the chart's top left: name, latest values, and hide/show,
// settings and remove. Every change saves the whole list.
export function IndicatorLegend({ state, latest, priceDecimals }: {
  state: ReplayIndicators;
  latest: Map<string, Values>;
  priceDecimals: number;
}) {
  const [editing, setEditing] = useState<IndicatorConfig | null>(null);
  if (state.indicators.length === 0 && !state.problem) return null;
  const replace = (id: string, next: IndicatorConfig | null) =>
    state.save(state.indicators.flatMap((c) => (c.id !== id ? [c] : next ? [next] : [])));

  return (
    <div data-testid="replay-indicator-legend"
      className="absolute left-2 top-2 z-10 max-w-[calc(100%-6rem)] space-y-0.5 rounded bg-terminal-bg/80 px-1.5 py-1 text-[11px]">
      {state.indicators.map((c) => (
        <div key={c.id} data-testid="replay-indicator-row" className="flex flex-wrap items-center gap-1.5">
          <span className={c.visible ? 'text-[#e2e4e9]' : 'text-terminal-muted line-through'}>
            {indicatorTitle(c)}
            {INDICATOR_SPECS[c.type].pane === 'own' && <span className="text-terminal-muted"> · pane</span>}
          </span>
          {c.visible && <LegendValues config={c} values={latest.get(c.id)} priceDecimals={priceDecimals} />}
          <button type="button" className={smallButton} disabled={state.saving}
            aria-label={`${c.visible ? 'Hide' : 'Show'} ${indicatorTitle(c)}`}
            onClick={() => void replace(c.id, { ...c, visible: !c.visible } as IndicatorConfig)}>
            {c.visible ? 'Hide' : 'Show'}
          </button>
          <button type="button" className={smallButton} disabled={state.saving}
            aria-label={`Settings of ${indicatorTitle(c)}`} onClick={() => setEditing(c)}>
            Settings
          </button>
          <button type="button" className={smallButton} disabled={state.saving}
            aria-label={`Remove ${indicatorTitle(c)}`} onClick={() => void replace(c.id, null)}>
            Remove
          </button>
        </div>
      ))}
      {state.problem && !editing && <p role="alert" data-testid="replay-indicator-error" className="text-accent-red">{state.problem}</p>}
      {editing && (
        <IndicatorSettingsDialog config={editing} state={state} onClose={() => setEditing(null)}
          onApply={(next) => replace(editing.id, next)} />
      )}
    </div>
  );
}

// One field of the settings form, from the shared spec (the server checks the same ranges)
function Field({ name, spec, value, onChange }: {
  name: string; spec: FieldSpec; value: string; onChange: (v: string) => void;
}) {
  const id = `indicator-field-${name}`;
  const input = 'w-full rounded border border-terminal-border bg-terminal-bg px-2 py-1 text-[12px]';
  return (
    <label htmlFor={id} className="grid grid-cols-[1fr_9rem] items-center gap-2">
      <span className="text-terminal-muted">
        {spec.label}
        {(spec.kind === 'int' || spec.kind === 'decimal') && <span className="text-[10px]"> ({spec.min}-{spec.max})</span>}
      </span>
      {spec.kind === 'source' ? (
        <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className={input}>
          {PRICE_SOURCES.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      ) : spec.kind === 'color' ? (
        <input id={id} type="color" value={value} onChange={(e) => onChange(e.target.value)} className="h-7 w-full" />
      ) : (
        <input id={id} type="number" inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)}
          min={spec.min} max={spec.max} step={spec.kind === 'decimal' ? spec.step : 1} className={input} />
      )}
    </label>
  );
}

// The settings of one instance. The draft stays in this dialog until Apply, which saves
// (the server's checks come back as the error below the form); Cancel or Esc drops it.
function IndicatorSettingsDialog({ config, state, onClose, onApply }: {
  config: IndicatorConfig;
  state: ReplayIndicators;
  onClose: () => void;
  onApply: (next: IndicatorConfig) => Promise<boolean>;
}) {
  const fields = INDICATOR_SPECS[config.type].fields as Record<string, FieldSpec>;
  const [draft, setDraft] = useState<Record<string, string>>(
    () => Object.fromEntries(Object.entries(config.settings).map(([k, v]) => [k, String(v)])));

  async function apply(e: FormEvent) {
    e.preventDefault();
    // numbers as typed: an empty or partial number becomes NaN, which the checks refuse
    const settings = Object.fromEntries(Object.entries(fields).map(([k, spec]) => [
      k, spec.kind === 'int' || spec.kind === 'decimal' ? (draft[k].trim() === '' ? Number.NaN : Number(draft[k])) : draft[k],
    ]));
    // the shape is checked by validateIndicatorsRequest before it is saved (useReplayIndicators)
    if (await onApply({ ...config, settings } as unknown as IndicatorConfig)) onClose();
  }

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open && !state.saving) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/60 z-40" />
        <Dialog.Content data-testid="replay-indicator-settings" className={dialogClass}>
          <Dialog.Title className="text-[13px] font-medium">{INDICATOR_SPECS[config.type].label}</Dialog.Title>
          <Dialog.Description className="text-terminal-muted">{indicatorTitle(config)}</Dialog.Description>
          {/* noValidate: the shared rules (useReplayIndicators) check and word every error, not the browser */}
          <form onSubmit={apply} noValidate className="space-y-2">
            {Object.entries(fields).map(([name, spec]) => (
              <Field key={name} name={name} spec={spec} value={draft[name]}
                onChange={(v) => setDraft((d) => ({ ...d, [name]: v }))} />
            ))}
            {state.problem && <p role="alert" className="text-accent-red">{state.problem}</p>}
            <div className="flex justify-end gap-2 pt-1">
              <Dialog.Close asChild>
                <button type="button" disabled={state.saving}
                  className="px-3 py-1.5 rounded border border-terminal-border text-terminal-muted hover:text-[#e2e4e9]">
                  Cancel
                </button>
              </Dialog.Close>
              <button type="submit" disabled={state.saving}
                className="px-3 py-1.5 rounded bg-accent-blue text-white font-medium disabled:opacity-40">
                {state.saving ? 'Saving…' : 'Apply'}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
