# Plan: built-in indicators on the replay chart

Branch `replay-indicators` from `replay-sessions` (stacked PR, base `replay-sessions`). Nothing is merged.

## Stop-condition check (done before planning)

**VWAP: stopped, then decided by the owner: no VWAP (section 0).** Our history has a volume column, but it isn't traded volume:

- `historical_candles.bid_volume` / `ask_volume` are Dukascopy's `IBar.getVolume()` for the bid and ask bars
  (`tools/market-data/jforex/ForexEdgeM1Export.java:240-243`), in millions of the base currency.
- According to Dukascopy staff on their JForex forum, that number is **the liquidity available on their SWFX
  venue** (their clients' orders plus their liquidity providers' quotes) during the bar. It is not a count of what
  traded. Spot FX has no consolidated traded volume at all.
- Nothing reads volume today: the shared reader `readHistoricalBars`, replay-service's `ReplayBar`/`BarView` and the
  socket payloads carry prices only. VWAP would need volume added to the replay bars (a read-only display change;
  orders, fills and P&L are untouched).
- We store no tick counts, only `minutes` per bar. So the "tick-count substitute" isn't available either.

The other indicators need no change to order, fill or P&L logic. They are display-only, computed in the browser from
the bars the chart already holds. The server change is a settings table and two REST routes.

## 0. Decisions (owner, 2026-11-27)

- **V1: no VWAP.** It is out of the picker and the validator whitelist. BACKLOG: "VWAP needs a licensed source of
  real traded volume; Dukascopy bid/ask volume is SWFX liquidity, not traded volume."
- **Q2: indicators can be edited on ended (read-only) sessions** (a view setting, not trading state).
- **Q3: `technicalindicators@3.1.0`** as a frontend devDependency, imported by specs only. Each indicator's spec
  writes down the definition used, checks 2-3 hand-computed values from real bars, and where the library's
  definition differs, follows ours and notes the difference in the test.
- The session-delete DB test, run as the replay login, shows the session's indicator settings are removed too.

## 1. What the user sees

- An **Indicators** button in the bar above the chart (next to the calendar toggle) opens a picker dialog. The
  overlays are SMA, EMA and Bollinger Bands. The pane indicators are RSI, MACD, ATR and
  Stochastic. Picking one adds it with defaults and saves.
- A **legend** at the top left of each pane has one row per indicator: name and parameters (e.g. `EMA 50 close`),
  its latest value, and buttons for **hide/show**, **settings** and **remove**. Settings open a dialog with the
  fields below; *Apply* saves, *Cancel* drops the draft.
- Multiple instances are allowed (EMA 20 + EMA 50, two RSIs), up to 20 per session.
- Each pane indicator gets **its own pane** below the price (like TradingView). Hiding one removes its pane until
  it's shown again.
- Opening a session (from My replays, a reload, or a reconnect) restores its saved indicators.
- The shortcuts help panel is unchanged. The picker and settings are Radix dialogs (`role="dialog"`), which
  `useReplayShortcuts` already ignores: the target check and the "a dialog is open" check. A test proves that
  Space/→/B in an indicator dialog send nothing.

## 2. Indicator definitions (bid candles, what the chart draws)

Settings are validated with the same ranges on both sides (section 3). `source` ∈ open, high, low, close, hl2,
hlc3, ohlc4 (bid). Colours are `#rrggbb` only. Line width is an integer 1-4. Every period is an integer 1-500.

| Type | Settings (default) | Definition | First value at bar index |
|---|---|---|---|
| SMA | period 20, source close, colour, width | mean of the last n sources | n-1 |
| EMA | period 20, source close, colour, width | α = 2/(n+1), seeded with the SMA of the first n | n-1 |
| BB | period 20, source close, stdDev 2 (0.1-10, step 0.1), 3 colours | SMA ± k·σ, σ population (÷n) | n-1 |
| RSI | period 14, source close, levels 70/30 (upper 50-100, lower 0-50), colour | Wilder: gains/losses seeded by their mean over the first n changes, then RMA; `down=0 → 100`, `up=0 → 0` | n |
| MACD | fast 12, slow 26, signal 9 (fast < slow), source close, 4 colours | EMA fast − EMA slow; signal = EMA of MACD (SMA seed); histogram = MACD − signal | slow-1 (MACD), slow+signal-2 (signal, histogram) |
| ATR | period 14, colour | TR = max(H−L, \|H−C₋₁\|, \|L−C₋₁\|), first bar H−L; seed = mean of first n TRs, then RMA | n-1 |
| Stochastic | %K 14, %K smoothing 1, %D 3, levels 80/20, 2 colours | raw %K = 100·(C−LL)/(HH−LL) over %K bars; %K = SMA(smoothing); %D = SMA(%D) of %K. A flat range (HH = LL) is **blank** (never a made-up 50), and any window containing a blank is blank | k+s-2 (%K), k+s+d-3 (%D) |

**Warm-up:** before its first index an indicator draws nothing. Each such bar gets a whitespace point (`{ time }`)
so the time scale stays aligned. It never draws a 0 or a partial average.

**Path dependence (to know, not to fix):** EMA, RSI, ATR and MACD depend on the first bar they start from. After a
reload the chart starts 500 bars before the clock, so a value can differ slightly from the one seen while playing
from an earlier start. TradingView behaves the same way. Incremental vs full recompute is always compared over the
same bars, so that test is unaffected.

## 3. Server: settings saved per session (replay-service + migration)

**Shared schema.** `libs/common/src/lib/replay-indicators.ts`, exported as the subpath
`@forexedge/common/replay-indicators`: pure TypeScript with no NestJS imports, like `@forexedge/common/money`. It
holds the type whitelist, the per-type keys, the ranges and defaults, and `validateIndicators(raw) → { indicators }
| { errors }`. Both sides import it, so the ranges can't drift. This avoids repeating backlog item 13 (types copied
by hand).

**Validation (strict):**
- the body is `{ version: int ≥ 0, indicators: [...] }`, and the array has at most **20** entries;
- each entry is `{ id: uuid, type, visible: boolean, settings }` with `type` in the whitelist;
- `settings` has exactly that type's keys (an unknown or missing key is a 400);
- every number is finite, an integer where required, and in range (period 1-500, so 0, 501, 1.5, `"20"`, NaN and
  Infinity are refused); fast < slow for MACD;
- colours match `^#[0-9a-f]{6}$`i, and sources come from the enum;
- ids are unique, and the body is at most 32 KB.

There is no free-text field, so there is nothing to sanitise for display.

**Migration `ReplayIndicators` (additive only):**
```sql
CREATE TABLE replay_session_indicators (
  session_id uuid PRIMARY KEY REFERENCES replay_sessions(id) ON DELETE CASCADE,
  indicators jsonb NOT NULL CHECK (jsonb_typeof(indicators) = 'array' AND jsonb_array_length(indicators) <= 20),
  version    int  NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON replay_session_indicators TO forexedge_replay_writer;
```
- It has one row per session, and no row means no indicators. Replacing a whole jsonb list in one statement is
  atomic, and the indicators are only ever read and written together.
- `ON DELETE CASCADE` is for the rollback case. The previous release deletes an ENDED session without knowing this
  table, so without the cascade its delete would fail on the FK. The new release still deletes explicitly: the table
  joins `REPLAY_SESSION_CHILD_TABLES`, and the existing DB test that lists every FK to `replay_sessions` enforces it.
  A DB test runs the old-style delete (positions, then the session) and checks that it succeeds.
- `down()` drops the table, and the entity goes in `@forexedge/database`.

**Routes** (JWT, `ParseUUIDPipe`, owner-scoped in the query by joining `replay_sessions` on `id AND user_id`; another
user's session is a **404**):
- `GET /api/replay/sessions/:id/indicators` returns `{ version, indicators }`, or `{ version: 0, indicators: [] }`
  when there's no row.
- `PUT /api/replay/sessions/:id/indicators` with `{ version, indicators }` returns `{ version: version+1,
  indicators }`. It runs as one transaction: the session row is locked `FOR UPDATE` with its owner, then an upsert
  with `WHERE version = :version`.
  - A stale version is a **409** "Indicators were changed in another tab", and the page reloads them.
  - Invalid input is a 400 with the validator's messages.
  - It works for any session status (ENDED included, Q2) and needs no "current session". It never touches the clock,
    the lock-protected playback, positions or the socket.

Settings are not added to the socket `state`, so playback code is not touched at all.

## 4. Frontend: the maths (`apps/frontend/src/lib/indicators/`)

Plain TypeScript with no React. Each type has two implementations:
- **`batch.ts`**: written for clarity, array in, array out (`(number | null)[]` per output). It is used when a full
  state loads (setData).
- **`stream.ts`**: incremental, O(1) per bar for the recursive ones, using ring buffers for the windows. The API
  per instance is:
  - `commit(bar)`: a finished bar enters the state;
  - `preview(bar)`: the value for the unfinished current bar, computed from the committed state without changing
    it, because the current bar grows on later steps.

Why there are two: the test "incremental == full recompute" only means something when the two are different code.
A wrong EMA seed in either one makes them disagree.

**Numbers.** Prices come in as decimal strings. Window sums (SMA, BB, Stochastic's HH/LL) use integer points:
sources ×2/×3/×4 for hl2/hlc3/ohlc4, then divide once for output. That makes them exact, with no float drift from a
running sum, and gold's largest sum of squares (≈2.2·10¹⁵ at 500 bars) stays below 2⁵³; a guard throws above it.
The recursive ones (EMA, RSI, ATR, MACD) are float64 with the same operation order in both implementations.

**Wiring (where state lives; plain words):**
- **Settings** live on the server. The page holds them in RTK Query's cache (`getReplayIndicators`, keyed by
  session id), and `saveReplayIndicators` puts the server's answer back in that cache. A dialog edits a local React
  draft until Apply. No new Redux slice is needed.
- **Computed values** are not in Redux. Thousands of numbers changing every bar would re-render React for nothing,
  and lightweight-charts keeps its own copy anyway. An `IndicatorEngine` object lives in a ref inside
  `ReplayChart`, next to the candle series, and is fed at exactly the moments the candles are:
  - **new state** (`stateVersion`: load, reconnect, timeframe switch): batch over the bars, then `setData` on each
    line. A **timeframe switch** arrives as a new state, so it recomputes from scratch on the new bars, while the
    slice already ignores a bar of the old timeframe.
  - **bar event, same start time** (the current bar grew): `preview`, then `update` on each line.
  - **bar event, later start time**: `commit` the previous current bar (its last version is final), then `preview`
    the new one.
  - **settings changed** for one instance: only that instance is rebuilt (batch over the chart's bars) and its
    series are replaced.
- **No look-ahead by construction:** the engine's only input is bars the slice accepted, and the server never sends
  a bar after the clock (`assertNothingAfterClock`). The engine also refuses a bar whose time is earlier than the
  last committed one.
- **Panes:** `chart.addSeries(LineSeries | HistogramSeries, opts, paneIndex)`. Overlays go in pane 0, and each pane
  indicator gets the next free pane. Removing or hiding its last series removes the pane (`removePane`), and the
  remaining panes keep their order. RSI and Stochastic draw their level lines as price lines. Calendar markers stay
  on the candle series in pane 0.

## 5. Tests and planted faults

Real bars only: the recorded replay-service states in `components/replay/__fixtures__` (real Dukascopy bars, sha256
manifest). If a needed timeframe isn't recorded, I re-record it with `record-frontend-fixtures.ts`. Nothing is
generated.

| Check | How | Tolerance |
|---|---|---|
| Maths vs reference | batch vs `technicalindicators` on ≥ 500 real bars per type, ≥ 2 pairs (EUR/USD 5 dp, XAU/USD 3 dp); plus 3 hand-computed values per type from 30 real bars, written in the spec | SMA/BB/Stoch: exact at the output's decimals; EMA/RSI/ATR/MACD: 1e-9 × price (RSI/Stoch: 1e-9 absolute) |
| Incremental == full | stream (commit + previews of every partial bar from a real 1m→5m state) vs batch over the same bars, every output, every index | exact (`toBe`); if float ordering ever forces it, 1e-12 relative, justified in the spec |
| No look-ahead | prefix invariance: values up to i from `bars[0..i]` equal those from all bars, for every i and type | exact |
| Warm-up | first non-blank index equals the table in §2; earlier indices are blank | exact |
| Settings validation | shared validator spec (every key, both ends of every range, unknown type/key, 21 entries, bad colour); controller through the real `ValidationPipe` options | — |
| Owner scope / persistence | DB spec: GET/PUT on another user's session is 404 and their row is unchanged; 409 on a stale version; restore after reopen; delete removes the row; old-style delete works via cascade; the grants | — |
| UI | component specs: picker adds, settings Apply/Cancel, hide/remove, restore on open; shortcuts ignored inside indicator dialogs | — |

**Planted faults (each must FAIL, then pass after revert):**
1. SMA reads `src[i+1]` → prefix-invariance fails.
2. Stream EMA seeded with the first value instead of the SMA → incremental == full fails.
3. RSI uses period n−1 → reference + hand values fail.
4. The validator accepts period 0, or type `"FOO"` → validator spec + controller spec fail.
5. The GET query drops `user_id` → DB owner-scope spec fails.

## 6. Commits (one per group; per commit: touched projects' lint/typecheck/specs only)

1. `docs: replay indicators plan` (this file).
2. `feat(common): replay indicator settings schema and validator` + spec.
3. `feat(replay): indicator settings per session` (migration, entity, routes, child table, DB specs). The
   replay-service DB suite runs once (`RUN_DB_TESTS=true … --skip-nx-cache`).
4. `feat(frontend): indicator maths, batch and incremental` + reference/property specs (+ devDependency, per Q3).
5. `feat(frontend): indicators on the replay chart` (engine, panes, legend, picker and settings dialogs, RTK
   endpoints, component specs, fixtures re-recorded if needed).
6. `docs: indicator rules in CLAUDE.md, backlog, browser checklist`.

At the end: `npx nx affected -t lint typecheck test build --parallel=2 --base=origin/replay-sessions`, the planted
fault table, a short report and the browser checklist. No Docker `down -v` or prune.

## 7. As built (2026-11-27): differences from the text above

- **No TypeORM entity** for `replay_session_indicators`: `ReplayIndicatorsService` uses raw, owner-scoped SQL
  (a save is one conditional statement: `INSERT ... ON CONFLICT DO NOTHING` from version 0, else
  `UPDATE ... WHERE version = $v`; no row back = 409, also for two first saves at once).
- **One legend**, at the chart's top left, for every indicator (pane ones marked "· pane"), instead of one per
  pane: lightweight-charts has no event for a pane being resized, so per-pane legends could drift off their pane.
- **Indicator fixtures** are recorded by their own recorder (`tools/replay-verify/src/record-indicator-fixtures.ts`)
  into `components/replay/indicators/__fixtures__` (own manifest), so the existing replay fixtures were not
  re-recorded.
- The settings form has `noValidate`: the shared validator words every error, not the browser's tooltip.
