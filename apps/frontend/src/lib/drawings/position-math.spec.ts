import { readFileSync } from 'fs';
import { join } from 'path';
import { pipValueUsd, quoteToUsdRate } from '@forexedge/common/money';
import { COMMISSION_PIPS_PER_SIDE, tradeMoney } from '@forexedge/trading-sim';
import { pipValueAt, positionNumbers, roundCents, type ReplayContract } from './position-math';

// Real replay-service responses (components/replay/drawings/__fixtures__, sha256 in its
// manifest): the contracts of EUR/USD, USD/JPY and XAU/USD, and real trades that replay
// closed at their stop loss and take profit.
const DIR = join(__dirname, '../../components/replay/drawings/__fixtures__');
const fixture = <T>(name: string): T => JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8')) as T;
const EUR = fixture<ReplayContract>('contract-200-eurusd');
const JPY = fixture<ReplayContract>('contract-200-usdjpy');
const XAU = fixture<ReplayContract>('contract-200-xauusd');

interface Trade {
  side: 'BUY' | 'SELL'; lots: string; units: number; entryPrice: string; exitPrice: string;
  stopLoss: string | null; takeProfit: string | null; exitReason: string; realizedPnlUsd: string;
}

describe('position tool money', () => {
  it('values a pip with the order service\'s pipValueUsd, each leg at its own exit level', () => {
    for (const [c, price] of [[EUR, 1.1021], [JPY, 106.392], [XAU, 1924.55]] as const) {
      for (const lots of [0.01, 0.5, 1, 2.37]) {
        const spec = { lotSize: c.lotSize, pipSize: c.pipSize, maxLeverage: c.maxLeverage };
        expect(pipValueAt(c, lots, price)).toBe(pipValueUsd(lots, spec, quoteToUsdRate(c.pair, price)));
      }
    }
    // what that is for 1 lot: $10 on EUR/USD, 100 oz x $0.01 = $1 on gold, ¥1000 at the level on USD/JPY
    expect(pipValueAt(EUR, 1, 1.1021)).toBe(10);
    expect(pipValueAt(XAU, 1, 1924.55)).toBe(1);
    expect(pipValueAt(JPY, 1, 106.392)).toBe(9.3992);
    expect(pipValueAt(JPY, 1, 106.692)).toBe(9.3728);
  });

  it('shows pips, reward/risk, and the money before and net of the round-trip commission', () => {
    const n = positionNumbers({ side: 'LONG', entry: 1.1015, stopLoss: 1.1005, takeProfit: 1.1035, lots: 1 }, EUR);
    expect(n).toEqual({
      targetPips: 20, stopPips: 10, rewardRisk: 2, pipValueAtTargetUsd: 10, pipValueAtStopUsd: 10, commissionPips: 1.4,
      gainUsd: 200, riskUsd: 100, commissionAtTargetUsd: 14, commissionAtStopUsd: 14, netGainUsd: 186, netRiskUsd: 114,
    });
    expect(EUR.commissionPipsPerSide).toBe(COMMISSION_PIPS_PER_SIDE);
    const short = positionNumbers({ side: 'SHORT', entry: 1924.55, stopLoss: 1926.05, takeProfit: 1920.05, lots: 0.5 }, XAU);
    expect([short.targetPips, short.stopPips, short.rewardRisk, short.netGainUsd, short.netRiskUsd]).toEqual([450, 150, 3, 224.3, 75.7]);
  });

  it('equals what replay booked for real closes at the stop loss and take profit (EUR/USD exactly, USD/JPY within a cent per 200 pips)', () => {
    let compared = 0;
    for (const [name, c] of [['trades-200-eurusd-levels', EUR], ['trades-200-usdjpy-levels', JPY]] as const) {
      const { trades } = fixture<{ trades: Trade[] }>(name);
      for (const t of trades) {
        expect(t.stopLoss && t.takeProfit).toBeTruthy();
        const level = t.exitReason === 'SL' ? t.stopLoss : t.takeProfit;
        expect(t.exitPrice).toBe(level); // closed at the level itself, not at a gap
        const n = positionNumbers({
          side: t.side === 'BUY' ? 'LONG' : 'SHORT', entry: Number(t.entryPrice),
          stopLoss: Number(t.stopLoss), takeProfit: Number(t.takeProfit), lots: Number(t.lots),
        }, c);
        const tool = t.exitReason === 'SL' ? -n.netRiskUsd : n.netGainUsd;
        const pips = t.exitReason === 'SL' ? n.stopPips : n.targetPips;
        const tolerance = c.pair === 'EUR/USD' ? 0 : 0.01 * Math.max(1, Math.ceil(pips / 200));
        expect(Math.abs(tool - Number(t.realizedPnlUsd))).toBeLessThanOrEqual(tolerance + 1e-9);
        // and trading-sim's own money, the code replay books with, agrees with the booked row
        const pts = (p: string) => Math.round(Number(p) * 10 ** c.priceDecimals);
        const booked = tradeMoney({ action: t.side, entryPoints: pts(t.entryPrice), exitPoints: pts(t.exitPrice) },
          { pair: c.pair, units: t.units, priceDecimals: c.priceDecimals, pipPoints: c.pipPoints });
        expect(booked.netUsd).toBe(Number(t.realizedPnlUsd));
        compared += 1;
      }
    }
    expect(compared).toBe(4);
  });

  it('rounds cents half away from zero', () => {
    expect([roundCents(158.8465), roundCents(-158.8465), roundCents(0.125), roundCents(-0.125)]).toEqual([158.85, -158.85, 0.13, -0.13]);
  });

  it('has no pip maths of its own: the pip value comes only from @forexedge/common/money', () => {
    const text = readFileSync(join(__dirname, 'position-math.ts'), 'utf8');
    expect(text).toMatch(/from '@forexedge\/common\/money'/);
    const code = text.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    expect(code).not.toMatch(/lotSize\s*\*|\*\s*(c\.|spec\.)?pipSize|100_?000|\/\s*price/);
  });
});
