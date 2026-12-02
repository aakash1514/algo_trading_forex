import { pipValueUsd, quoteToUsdRate, type ContractSpec } from '@forexedge/common/money';
import type { DrawingOf } from '@forexedge/common/replay-drawings';

// The Long/Short position tool's numbers: pips to the stop and the target, the reward/risk
// ratio, and the money at risk and to gain for the tool's lots.
//
// One pip's value is the order service's own calculation, not a copy of it:
// pipValueUsd(lots, spec, quoteToUsdRate(pair, price)) from @forexedge/common/money, the
// functions order-service's PricingService values a position with. Each leg is converted at
// its own exit level (owner decision Q2): the risk at the stop loss, the gain at the take
// profit, because replay books a close at its exit fill. For a USD-quoted pair (EUR/USD,
// GBP/USD, XAU/USD) the rate is 1 and the amounts are exact; for USD/JPY pipValueUsd rounds
// the pip value to 4 decimals, so an amount can differ from what replay books by about a cent
// per 200 pips, hence "≈". The commission is replay's (round trip = 2 x per side, from the
// contract replay-service returns), valued at the same leg's pip value.

// GET /api/replay/sessions/:id/contract
export interface ReplayContract {
  pair: string;               // 'EUR/USD'
  lotSize: number;
  pipSize: number;
  pipPoints: number;
  priceDecimals: number;
  maxLeverage: number | null;
  commissionPipsPerSide: number;
}

export interface PositionNumbers {
  targetPips: number;
  stopPips: number;
  rewardRisk: number;          // target pips / stop pips
  pipValueAtTargetUsd: number;
  pipValueAtStopUsd: number;
  commissionPips: number;      // round trip
  // before commission
  gainUsd: number;
  riskUsd: number;
  // commission valued at each leg, then the amounts net of it
  commissionAtTargetUsd: number;
  commissionAtStopUsd: number;
  netGainUsd: number;          // what a close at the take profit would net (> 0 unless the commission eats it)
  netRiskUsd: number;          // what a close at the stop loss would lose (positive number)
}

// Cents, half away from zero (as replay rounds money)
export function roundCents(usd: number): number {
  const sign = usd < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(usd) * 100)) / 100;
}

export const contractSpec = (c: ReplayContract): ContractSpec =>
  ({ lotSize: c.lotSize, pipSize: c.pipSize, maxLeverage: c.maxLeverage });

// One pip of the tool's lots, valued at `price` (an exit level): the order service's formula
export function pipValueAt(c: ReplayContract, lots: number, price: number): number {
  return pipValueUsd(lots, contractSpec(c), quoteToUsdRate(c.pair, price));
}

type Position = Pick<DrawingOf<'position'>, 'side' | 'entry' | 'stopLoss' | 'takeProfit' | 'lots'>;

export function positionNumbers(p: Position, c: ReplayContract): PositionNumbers {
  const points = (price: number) => Math.round(price * 10 ** c.priceDecimals);
  const dir = p.side === 'LONG' ? 1 : -1;
  const targetPoints = dir * (points(p.takeProfit) - points(p.entry));
  const stopPoints = dir * (points(p.entry) - points(p.stopLoss));
  const commissionPoints = Math.round(2 * c.commissionPipsPerSide * c.pipPoints);
  const atTarget = pipValueAt(c, p.lots, p.takeProfit);
  const atStop = pipValueAt(c, p.lots, p.stopLoss);
  const pips = (pts: number) => pts / c.pipPoints;
  return {
    targetPips: pips(targetPoints),
    stopPips: pips(stopPoints),
    rewardRisk: targetPoints / stopPoints,
    pipValueAtTargetUsd: atTarget,
    pipValueAtStopUsd: atStop,
    commissionPips: pips(commissionPoints),
    gainUsd: roundCents(pips(targetPoints) * atTarget),
    riskUsd: roundCents(pips(stopPoints) * atStop),
    commissionAtTargetUsd: roundCents(pips(commissionPoints) * atTarget),
    commissionAtStopUsd: roundCents(pips(commissionPoints) * atStop),
    netGainUsd: roundCents(pips(targetPoints - commissionPoints) * atTarget),
    netRiskUsd: roundCents(pips(stopPoints + commissionPoints) * atStop),
  };
}
