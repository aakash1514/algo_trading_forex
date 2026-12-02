'use client';

import { useEffect, useState } from 'react';
import { isValidLots, type DrawingOf } from '@forexedge/common/replay-drawings';
import { useAppSelector } from '../../../store';
import { useGetReplayContractQuery } from '../../../store/api/replay.api';
import { positionNumbers, type PositionNumbers, type ReplayContract } from '../../../lib/drawings/position-math';
import { OUTCOME_TEXT, positionOutcome, type Outcome } from '../../../lib/drawings/outcome';
import { formatReplayTime, formatUsd, validateOrder } from '../../../lib/replay';
import type { ReplayBar } from '../../../types/replay.types';
import type { PreparedOrder } from '../ReplayOrderPanel';
import { useReplayChartLinks } from './ReplayDrawings';

type Position = DrawingOf<'position'>;

const usd = (v: number) => formatUsd(v.toFixed(2));
const pips = (v: number) => v.toFixed(1);

export function outcomeText(o: Outcome): string {
  return o.at && o.kind !== 'open' ? `${OUTCOME_TEXT[o.kind]} (${formatReplayTime(o.at)})` : OUTCOME_TEXT[o.kind];
}

// The lines drawn on the chart next to the tool's entry (canvas text)
export function positionLabelLines(p: Position, contract: ReplayContract | undefined, outcome: Outcome): string[] {
  if (!contract) return [p.side === 'LONG' ? 'Long' : 'Short', outcomeText(outcome)];
  const n = positionNumbers(p, contract);
  return [
    `${p.side === 'LONG' ? 'Long' : 'Short'} ${p.lots.toFixed(2)} lots · R:R 1 : ${n.rewardRisk.toFixed(2)}`,
    `Target ${pips(n.targetPips)} pips · ≈ ${usd(n.netGainUsd)} net`,
    `Stop ${pips(n.stopPips)} pips · ≈ -${usd(n.netRiskUsd)} net`,
    outcomeText(outcome),
  ];
}

// What the chart needs to label and judge a position tool: the contract (from replay-service)
// and the bars shown, up to the clock
export function usePositionContext() {
  const sessionId = useAppSelector((s) => s.replay.session?.id ?? null);
  const { data: contract } = useGetReplayContractQuery(sessionId ?? '', { skip: !sessionId });
  const bars = useAppSelector((s) => s.replay.bars);
  const currentBar = useAppSelector((s) => s.replay.currentBar);
  const clockTime = useAppSelector((s) => s.replay.session?.clockTime ?? null);
  const decimals = useAppSelector((s) => s.replay.priceDecimals);
  const shown: ReplayBar[] = currentBar ? [...bars, currentBar] : bars;
  const outcome = (p: Position): Outcome =>
    (clockTime ? positionOutcome(p, shown, clockTime, decimals) : { kind: 'notEnoughBars', at: null });
  return { contract, outcome, decimals, currentBar };
}

// The order the tool describes, as the order form's fields: a market order of the tool's
// side, lots, stop loss and take profit (the entry is the market's, not the drawn one)
export function preparedOrder(p: Position, decimals: number): PreparedOrder {
  return {
    side: p.side === 'LONG' ? 'BUY' : 'SELL',
    lots: p.lots.toFixed(2),
    stopLoss: p.stopLoss.toFixed(decimals),
    takeProfit: p.takeProfit.toFixed(decimals),
  };
}

function Row({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return (
    <div className="flex justify-between gap-3">
      <span className="text-terminal-muted">{label}</span>
      <span data-testid={testId} className="tabular-nums text-[#e2e4e9]">{value}</span>
    </div>
  );
}

// The selected position tool's numbers, its outcome so far, its lots, and "Place order from
// this": the order form gets the side, lots, stop loss and take profit and the cursor goes to
// Lots; nothing is submitted (the user still clicks the form's own button).
export function PositionToolPanel({ tool, onChange }: { tool: Position; onChange: (next: Position) => void }) {
  const { contract, outcome, decimals, currentBar } = usePositionContext();
  const links = useReplayChartLinks();
  const session = useAppSelector((s) => s.replay.session);
  const readOnly = useAppSelector((s) => s.replay.readOnly);
  const switchedAway = useAppSelector((s) => s.replay.switchedAway);
  const [lots, setLots] = useState(tool.lots.toFixed(2));
  const [lotsProblem, setLotsProblem] = useState<string | null>(null);
  useEffect(() => { setLots(tool.lots.toFixed(2)); setLotsProblem(null); }, [tool.id, tool.lots]);

  const n: PositionNumbers | null = contract ? positionNumbers(tool, contract) : null;
  const result = outcome(tool);
  const side = tool.side === 'LONG' ? 'BUY' : 'SELL';
  const marketEntry = currentBar ? (side === 'BUY' ? currentBar.ask.close : currentBar.bid.close) : null;
  const ended = readOnly || session?.status === 'ENDED';
  const whyDisabled = !links?.orderPanel || ended ? 'Read-only session: no orders'
    : switchedAway ? 'This replay is paused because you opened another one'
      : session?.endOfData ? 'End of the historical data: no later minute to fill an order' : null;
  const order = preparedOrder(tool, decimals);
  const check = currentBar
    ? validateOrder(order, { bid: currentBar.bid.close, ask: currentBar.ask.close, decimals })
    : null;

  const applyLots = () => {
    const v = Number(lots);
    if (!/^\d+(\.\d{1,2})?$/.test(lots.trim()) || !isValidLots(v)) {
      setLotsProblem('Lots must be between 0.01 and 100, with at most 2 decimals');
      return;
    }
    setLotsProblem(null);
    if (v !== tool.lots) onChange({ ...tool, lots: v });
  };

  return (
    <section aria-label="Position tool" data-testid="replay-position-tool"
      className="absolute right-2 top-2 z-10 w-72 rounded border border-terminal-border bg-terminal-surface p-3 shadow-lg text-[11px] space-y-1.5">
      <p className="text-[10px] font-medium uppercase tracking-wider text-terminal-muted">
        {tool.side === 'LONG' ? 'Long' : 'Short'} position tool
      </p>
      <Row label="Entry (drawn)" value={tool.entry.toFixed(decimals)} />
      <Row label="Stop loss" value={tool.stopLoss.toFixed(decimals)} />
      <Row label="Take profit" value={tool.takeProfit.toFixed(decimals)} />
      <div className="flex items-center justify-between gap-3">
        <label htmlFor="replay-position-lots" className="text-terminal-muted">Lots</label>
        <input id="replay-position-lots" inputMode="decimal" value={lots} onChange={(e) => setLots(e.target.value)}
          onBlur={applyLots} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); applyLots(); } }}
          className="w-20 bg-terminal-elevated border border-terminal-border rounded px-2 py-0.5 text-right tabular-nums text-[#e2e4e9] focus:outline-none focus:border-accent-blue" />
      </div>
      {lotsProblem && <p role="alert" className="text-accent-red">{lotsProblem}</p>}
      {n ? (
        <div className="space-y-1 border-t border-terminal-border pt-1.5">
          <Row label="Pips to target / stop" value={`${pips(n.targetPips)} / ${pips(n.stopPips)}`} testId="replay-position-pips" />
          <Row label="Reward : risk" value={`${n.rewardRisk.toFixed(2)} : 1`} testId="replay-position-rr" />
          <Row label="To gain at TP" value={`≈ ${usd(n.gainUsd)}`} testId="replay-position-gain" />
          <Row label="At risk at SL" value={`≈ ${usd(n.riskUsd)}`} testId="replay-position-risk" />
          <Row label={`Commission (round trip, ${n.commissionPips.toFixed(1)} pips)`}
            value={`≈ ${usd(n.commissionAtTargetUsd)} / ${usd(n.commissionAtStopUsd)}`} testId="replay-position-commission" />
          <Row label="Net at TP / at SL" value={`≈ ${usd(n.netGainUsd)} / -${usd(n.netRiskUsd)}`} testId="replay-position-net" />
          <p className="text-[10px] text-terminal-muted">
            Pip value as the order service computes it, each leg at its own level; ≈ because a USD/JPY pip value is
            rounded to 4 decimals.
          </p>
        </div>
      ) : (
        <p className="text-terminal-muted">Loading the contract…</p>
      )}
      <p data-testid="replay-position-outcome" className="border-t border-terminal-border pt-1.5 text-[12px] text-amber-200">
        {outcomeText(result)}
      </p>
      <p className="text-[10px] text-terminal-muted">
        From the bars shown only; a {tool.side === 'LONG' ? 'long is checked on the bid' : 'short is checked on the ask'}.
      </p>
      <div className="border-t border-terminal-border pt-1.5 space-y-1">
        <button type="button" data-testid="replay-position-prepare" disabled={whyDisabled !== null}
          onClick={() => links?.orderPanel?.current?.prepareFrom(order)}
          className="w-full py-1.5 rounded border border-accent-blue/40 text-[12px] text-[#e2e4e9] hover:bg-accent-blue/10 disabled:opacity-40 disabled:cursor-not-allowed">
          Place order from this
        </button>
        {whyDisabled ? (
          <p data-testid="replay-position-disabled" className="text-terminal-muted">{whyDisabled}</p>
        ) : (
          <p data-testid="replay-position-market-note" className="text-terminal-muted">
            Market order: the entry is the next minute&apos;s open ({side === 'BUY' ? 'ask for a buy' : 'bid for a sell'}),
            not the drawn entry {tool.entry.toFixed(decimals)}
            {marketEntry ? ` (now ${side === 'BUY' ? 'ask' : 'bid'} ${marketEntry})` : ''}. Fills the form; you still confirm.
          </p>
        )}
        {!whyDisabled && check && !check.ok && (
          <p role="alert" data-testid="replay-position-warning" className="text-accent-red">At the market price now: {check.error}</p>
        )}
      </div>
    </section>
  );
}
