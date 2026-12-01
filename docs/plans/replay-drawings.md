# Plan: drawing tools and a Long/Short position (R:R) tool on the replay chart

Branch `replay-drawings` from `replay-indicators` (stacked PR, base `replay-indicators`). Nothing is merged.
`replay-indicators` exists only locally (there is no `origin/replay-indicators`), so the PR needs that branch pushed
first (Q5).

## Stop-condition check (done before planning)

- **No pending or limit orders are needed.** Replay trades market orders only. "Place order from this" fills the
  existing market-order form, and the tool shows that the entry will be the market price, not the drawn entry (§4.4).
- **Order, fill, P&L and margin logic stay as they are.** The server changes are a settings table (like
  indicators), two routes for it, and one read-only route that returns the pair's contract spec (Q1).
- **No second copy of the pip maths.** order-service values a pip with `pipValueUsd` and `quoteToUsdRate` from
  `@forexedge/common/money` (`apps/order-service/src/pricing/pricing.service.ts:115`). The R:R tool imports those
  same two functions, and the frontend already imports from `@forexedge/common`. The commission is trading-sim's
  `COMMISSION_PIPS_PER_SIDE` (0.7), which replay books with.
  - Found while reading: domain-service's `PipCalculatorService.calculatePipValue` has its **own inline formula**
    (rounded to 2 dp, priced from live Redis `mid`). It already exists, it isn't the order service's, and it can't
    price a replay (it has no history). The R:R tool doesn't use it and I don't touch it. It goes in BACKLOG as
    "domain-service pip calculator duplicates `pipValueUsd`".
- **The frontend has no lot size.** `lib/pip.ts` mirrors `pip_size` by hand, and nothing on the page has
  `lot_size`. replay-service already loads both from `instruments` (`PairContext`), so it can return them (Q1).

## 0. Decisions (owner, 2026-11-29)

- **Q1:** `GET /api/replay/sessions/:id/contract`, read-only, owner-scoped (404 for another user's session).
- **Q2:** each leg converted at its own exit level, labelled "≈". A test checks, for a real USD/JPY and a real
  EUR/USD case, that the tool's risk/gain equal what replay books when a position closes at that SL/TP (same lots,
  same commission), within ≤ 1 cent per 200 pips.
- **Q3:** "Waiting for entry" until a later bar reaches the entry; the same bar also reaching SL/TP → "order
  unknown".
- **Q4:** 256 KB for the drawings route only (if NestJS allows it; every other route keeps the default 100 KB).
- **Q5:** push `replay-indicators` and open its PR (base `replay-sessions`), then push `replay-drawings` and open
  its PR (base `replay-indicators`). Neither merged. Final check `--base=origin/replay-indicators`.
- BACKLOG note for domain-service's duplicate pip formula: approved.

## 1. What the user sees

- **A toolbar on the chart's left edge** (vertical, icon buttons with `aria-pressed` and a tooltip):
  - the tools: Select, Trend line, Horizontal line, Horizontal ray, Vertical line, Rectangle, Fibonacci, Text, Long,
    Short;
  - the **Magnet** toggle.
- **Drawing:**
  - Pick a tool, then click once per anchor: one click for the horizontal line, ray, vertical line and text; two for
    the trend line, rectangle and Fibonacci.
  - Long and Short are placed with one click (entry at the click). SL and TP start at a default distance of 1×/2×
    the current bar's range, and their handles are then dragged.
  - After a drawing is placed the tool goes back to **Select** (TradingView's default), so the replay keys work again.
- **Select and drag:**
  - Clicking a drawing selects it and shows its handles.
  - Dragging a handle moves that anchor; dragging the body moves the whole drawing.
  - **Delete** removes the selected drawing. **Esc** cancels a tool part-way through (and an anchor that was already
    placed); with only a selection, Esc clears it.
- **Text note:** placing one (or double-clicking one) opens a small text box on the chart at the note. Enter saves,
  Shift+Enter adds a line, and Esc cancels the edit. A counter shows `n/200`.
- **Fibonacci:** levels 0, 0.236, 0.382, 0.5, 0.618, 0.786 and 1 between the two anchors, each labelled with its
  ratio and price.
- **Magnet:** while it is on, an anchor snaps to the nearest of the bar's O/H/L/C (bid, the candles drawn) and to
  that bar's start time.
- **Ended (read-only) sessions:** drawings can be added, edited and deleted there too. The position tool shows its
  numbers and outcome, but "Place order from this" is disabled ("Read-only session").
- **Shortcuts help:** it gains `Delete`: "Remove the selected drawing", and the Esc line becomes "Cancel the drawing
  tool, or close this list or the End-session question". A note says "Replay keys are off while a drawing tool is
  active or a note is being edited".

## 2. Server: drawings saved per session (same pattern as indicators)

**Shared schema.** `libs/common/src/lib/replay-drawings.ts`, exported as the subpath
`@forexedge/common/replay-drawings`. It is pure, with no imports, like `replay-indicators`. Both sides validate with
it: the server on PUT, the browser before every save.

**The document:**
- The body is `{ version: int ≥ 0, drawings: Drawing[] }`, with at most **200** drawings.
- Ids are unique uuids. Each entry has exactly its type's keys (an unknown or missing key is a 400).
- **Anchor** = `{ time, price }`:
  - `time` is an integer of UTC seconds in [2000-01-01, 2100-01-01). The bound is a sanity check: a pixel value such
    as 350 fails it.
  - `price` is finite and > 0, at most 1e6.

| Type | Keys | Rules |
|---|---|---|
| `trendLine`, `rectangle`, `fibRetracement` | `id, type, a, b` (anchors) | `a ≠ b` |
| `horizontalLine` | `id, type, price` | |
| `horizontalRay`, `text` | `id, type, at` (anchor) (+ `text` for a note) | text: 1–200 code points after trimming; no `\p{Cc}` except `\n`, no `\p{Cf}`, no U+2028/2029 |
| `verticalLine` | `id, type, time` | |
| `position` | `id, type, side ('LONG'\|'SHORT'), start, end (times), entry, stopLoss, takeProfit (prices), lots` | `start < end`; LONG: SL < entry < TP; SHORT: TP < entry < SL; lots 0.01–100, at most 2 dp (the order form's rule) |

- No colours or styles are stored: each type has a fixed colour in V1. A style editor goes in BACKLOG.
- The Fibonacci levels are fixed in code, not stored.

**Migration `ReplayDrawings` (additive only),** a copy of `ReplayIndicators`:
```sql
CREATE TABLE replay_session_drawings (
  session_id uuid PRIMARY KEY REFERENCES replay_sessions(id) ON DELETE CASCADE,
  drawings jsonb NOT NULL CHECK (jsonb_typeof(drawings) = 'array' AND jsonb_array_length(drawings) <= 200),
  version integer NOT NULL CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON replay_session_drawings TO forexedge_replay_writer;
```
- `replay_session_drawings` joins `REPLAY_SESSION_CHILD_TABLES`. The existing DB test that lists every FK to
  `replay_sessions` enforces it.
- The cascade covers a rollback: the previous release doesn't know this table.

**Routes** (JWT, `ParseUUIDPipe`, owner-scoped by joining `replay_sessions` on `id AND user_id`; another user's
session is a 404). `ReplayDrawingsService` is the same code shape as `ReplayIndicatorsService`, with raw SQL:
- `GET /sessions/:id/drawings` returns `{ version, drawings }` (`{ 0, [] }` with no row).
- `PUT /sessions/:id/drawings` saves with one statement conditional on the version.
  - A stale version is a **409** "Drawings were changed in another tab".
  - Invalid input is a 400 with the validator's messages.
  - A body over 256 KB is a 413.
  - It works for any status, ENDED included, and doesn't need the current session.
- `GET /sessions/:id/contract` (Q1) is read-only and returns the `PairContext` fields plus
  `COMMISSION_PIPS_PER_SIDE`.

None of these touch the clock, the session lock, positions or the socket.

## 3. Frontend: how drawings are drawn and edited (plain words)

**What a "primitive" is.** lightweight-charts draws onto a `<canvas>`, not HTML elements, so we can't put a `<div>`
"line" on it and expect it to follow zoom and scroll. A v5 *series primitive* is an object we attach to the candle
series (`series.attachPrimitive(p)`). Whenever the chart repaints (after a zoom, scroll, resize or new bar), it calls
our primitive's renderer with the canvas, and we draw our lines there in the same pass as the candles. That is why
the drawings never lag behind the chart.
- There is **one primitive for all drawings** (`DrawingsPrimitive`), not one per drawing: one attach, one loop.
- Text is drawn with the canvas's `fillText`. It is never HTML, so a note can't inject markup.

**Coordinate conversion: why we store time and price, never pixels.** A pixel position stops meaning anything as
soon as you zoom, scroll, resize or switch timeframe. A `(time, price)` pair means the same point in market terms
forever. Every repaint converts again:
- **price ↔ y:** `series.priceToCoordinate(price)` / `coordinateToPrice(y)`.
- **time ↔ x:** `timeScale().timeToCoordinate(t)` works only for a time that is exactly the start of a bar on the
  chart. Our anchors often aren't one: a 1m anchor seen on a 5m chart, an anchor in the empty space right of the
  last bar, or an anchor older than the 500 loaded bars. So we convert through the *logical index*, the bar number
  (0, 1, 2 …, with fractions allowed):
  - **inside the bars:** binary-search the chart's bar times and interpolate between the two neighbours. For
    example, 10:02 on a 5m chart between bars 10:00 (index 40) and 10:05 (41) is index 40.4.
  - **beyond the last bar or before the first:** extend by the timeframe's length per bar.
  - then `timeScale().logicalToCoordinate(index)` gives x.
  - The reverse (a click to a time) is `coordinateToLogical(x)`, then index to time the same way.
- All of this is one pure module (`lib/drawings/geometry.ts`) behind a small `Converter` interface, so tests run it
  with a known linear converter and no canvas.
- New anchors snap to a bar's start time. A price is rounded to the pair's decimals (and snapped to O/H/L/C when the
  magnet is on).

**Hit-testing: how a click knows what it touched.** The canvas has no idea that a line is "there". So on each
pointer event we ask, for every drawing from the top down, "is this point within 6 px of its shape?":
- **segments:** point-to-segment distance;
- **horizontal and vertical lines:** the distance on one axis;
- **rectangle:** its edges, or its inside;
- **handles:** a 5 px radius around each anchor, checked first.
These are pure functions in `lib/drawings/hit-test.ts` and are unit-tested. The primitive's `hitTest()` also gives
the chart the mouse cursor (pointer, or move while over a handle).

**Pointer flow:**
1. A `pointerdown` on the chart's container (capture phase) runs our hit-test.
2. On a hit, we stop the event reaching the chart, turn off the chart's own scroll and zoom while dragging
   (`chart.applyOptions({ handleScroll: false, handleScale: false })`), and capture the pointer.
3. `pointermove` updates a *draft* copy of the drawing (the primitive redraws).
4. `pointerup` commits it, turns scroll and zoom back on, and saves.
Without a hit and without a tool, the event goes through to the chart as normal (panning).

**Where the state lives:**
- **The saved list** is on the server. The page keeps it in RTK Query's cache (`getReplayDrawings`, keyed by
  session id), as with indicators.
- **A save** (on commit, drag end, delete or a note's Enter) updates the cache *optimistically*, so the drawing
  doesn't jump back while the request runs. One save is in flight at a time, and the newest pending list goes next
  with the version the previous save returned. A 409 refetches, discards local edits and says why. Any other error
  refetches the server's list.
- **Transient state** (the active tool, the selected id, a drag draft, the note being edited) is React state in a
  `useReplayDrawings` hook, never Redux.
- The primitive is fed like `ChartIndicators`, by a `ChartDrawings` object in a ref in `ReplayChart`: `load(bars)` on
  a new state, `update(bar)` on a bar event. It needs the bars for the conversions and for the position tool's
  outcome.

**Keys:**
- The drawing keys (Delete, Esc) have their own window listener, mounted with the chart, so they also work in the
  ended view, where `useReplayShortcuts` isn't mounted.
- They are ignored in a field, form or dialog (the same `TYPING_OR_DIALOG` selector, moved to `lib/keys.ts`). The
  note's text box is a `<textarea>`, so Delete there edits text and never deletes the drawing.
- `useReplayShortcuts` gets `drawingBusy` (a tool is active, or a note is being edited). While it is true, every
  replay key returns early, and Esc goes to the drawing (cancel), not the help panel.

## 4. Long/Short position (R:R) tool

### 4.1 Drawn
- A shaded box from `start` to `end`: green between entry and TP, red between entry and SL.
- Handles move the entry, SL, TP and the right edge, and the body moves the whole box. A drag that would put SL or
  TP on the wrong side of the entry is clamped one point short, and the label says why. The validator refuses it
  anyway.
- A label panel shows:
  - `Target 25.0 pips · ≈ $250.00` and `Stop 12.5 pips · ≈ $125.00`;
  - `R:R 1 : 2.00`;
  - `Lots 1.00` (an input in the tool's settings popover, the order form's rule);
  - `Commission (round trip, 1.4 pips) ≈ $14.00`. The amounts are shown both before commission and net of it:
    `net ≈ $236.00 / −$139.00`.
- All maths are in `lib/drawings/position-math.ts`:
  - pips from integer points: `points / pipPoints`, with `pipPoints` from trading-sim;
  - pip value from `pipValueUsd(lots, spec, quoteToUsdRate(pair, exitLevel))` (Q2);
  - commission `2 × COMMISSION_PIPS_PER_SIDE × pipValue`.

### 4.2 Outcome as the replay advances (`positionOutcome(tool, bars, clock)`, pure)
- **Only bars already on the chart:** the slice's bars plus the current (partial) bar. Any bar that starts after
  the clock is ignored as well, as defence in depth, and the tests prove it.
- **The replay's own sides:** a long is checked on the **bid**, a short on the **ask** (trading-sim `exitQuotes`).
  The label says "checked on the bid/ask". A short can be stopped by the ask while the bid candle doesn't touch the
  line.
- **Statuses:**
  - **Waiting for entry** (Q3);
  - **Open**;
  - **TP hit at 2022-03-16 14:05**;
  - **SL hit at …**;
  - **Both in one bar — order unknown**: SL and TP are both inside one bar's range, and its open was between them;
  - **Not enough bars loaded**: the start is older than the first loaded bar.
- **A gap at the open is not a guess.** The open is the bar's first price, so a bar that opens beyond SL is "SL hit"
  even if its high also reaches TP.
- The outcome **never** uses trading-sim's `levelExit` resolution. That function assumes SL when both are inside a
  bar (correct for booking, but a guess for a display).
- The first hit ends the evaluation. A timeframe switch recomputes on the new bars: a 1h bar can make "order
  unknown" out of two 1m bars that were separate. That is shown as is.

### 4.3 Validation in the tool
SL and TP must be on the correct side of the entry (LONG: SL < entry < TP; SHORT: TP < entry < SL). The same rule is
in the shared validator, and a tool that breaks it can't be saved.

### 4.4 "Place order from this"
- `OrderPanelHandle` gains `prepareFrom({ side, lots, stopLoss, takeProfit })`. It sets the four fields, focuses and
  selects Lots, and **never submits**: the handle still has no submit method.
- The tool reaches the panel through a small React context that `ReplayScreen` provides with its existing
  `orderPanel` ref. The ended view provides none, so the button is disabled there.
- The button is also disabled when the session is read-only, ENDED, switched away or at the end of data.
- A note under it, always shown: **"Market order: the entry is the next minute's open (ask for a buy, bid for a
  sell), not the drawn entry X."** It also shows the current bid/ask.
- If the drawn SL or TP is on the wrong side of today's market price, the tool warns before you click: it runs the
  form's own `validateOrder`, and Confirm would refuse it anyway.

## 5. Tests and planted faults

Real bars only: the recorded replay fixtures (`components/replay/__fixtures__` and the indicators' recorded states,
sha256 manifests). Nothing is generated.

| Area | Tests |
|---|---|
| Shared validator (common) | every type's exact keys, both ends of every range, 200 OK / 201 refused, duplicate ids, a pixel-like time, text limits and control characters, the SL/TP side rules |
| replay-service DB (replay login) | GET/PUT owner scope (another user's is 404, their row unchanged), 409 stale and two first saves at once, restore after reopen, PUT on ENDED OK, delete removes the row (child tables), the old-style delete via cascade, grants, contract route 404 + values = the `instruments` row, 413 |
| Geometry | time↔x round trip in and between bars, future area, before the first bar; anchors unchanged by zoom/scroll/timeframe (the converter changes, the stored values don't) |
| Hit-test | each shape's tolerance edges, handles before bodies, topmost wins |
| Position maths | pips, R:R and USD for EUR/USD, XAU/USD and USD/JPY against `pipValueUsd(…)` computed in the spec from the real instruments seed values; commission line; USD/JPY ≈ trading-sim's booked cents within 1 cent per 200 pips |
| Outcome | on real recorded bars: TP-first, SL-first, both-in-one-bar, gap at the open, waiting for entry, long on the bid and short on the ask; prefix invariance (outcome at clock k from bars[0..k] = from all bars given clock k) |
| Components | toolbar; draw each type (pointer events through the mocked chart, extended with `attachPrimitive` and the coordinate methods); select, drag and save body; Delete, Esc; note editing; shortcuts ignored while a tool is active; help panel lines; "Place order from this" fills the form and sends **no** order request; disabled in the ended view |

**Planted faults (each must FAIL, then pass after revert):**

| # | Fault | Caught by |
|---|---|---|
| 1 | the pointer → anchor function stores pixels (`{ time: x, price: y }`) | the geometry spec (anchor after zoom ≠ bar time) + the validator (a time below 2000-01-01) + the component spec's saved body |
| 2 | the R:R tool uses its own pip value (`lots × 100000 × 0.0001`) | position-math spec on XAU/USD (lot 100) and USD/JPY (÷ price) vs `pipValueUsd` |
| 3 | "Place order from this" also calls the form's submit | component spec: no POST to `/orders`, the button label unchanged |
| 4 | the outcome reads bars after the clock | outcome spec: TP in bar k+1 with clock k must stay Open; prefix invariance |
| 5 | same-bar SL+TP reported as TP (or via `levelExit`) | outcome spec on the recorded bar |
| 6 | the Delete handler drops the field check | component spec: Delete in the note's textarea keeps the drawing |
| 7 | the drawings GET drops `user_id` | DB spec: another user's drawings are a 404 |
| 8 | the validator's max is 201 | validator spec (the 201st refused at the literal 200) + DB spec (the CHECK) |

## 6. Commits (one per group; per commit: the touched projects' lint/typecheck/specs only)

1. `docs: replay drawings plan` (this file).
2. `feat(common): replay drawings schema and validator` + spec.
3. `feat(replay): drawings per session and the contract route` (migration, service, routes, child table, body
   limit, DB specs). The replay-service DB suite runs once (`RUN_DB_TESTS=true … --skip-nx-cache`).
4. `feat(frontend): drawing geometry, hit-testing and position maths` (pure lib + specs).
5. `feat(frontend): drawing tools on the replay chart` (primitive, toolbar, pointer flow, saving, keys, help).
6. `feat(frontend): long/short position tool` (render, outcome label, place-order bridge, specs).
7. `docs: drawing rules in CLAUDE.md, backlog, browser checklist`.

At the end: `npx nx affected -t lint typecheck test build --parallel=1 --base=origin/replay-indicators`. Then the planted-fault table, the
short report and the browser checklist. No Docker `down -v` or prune; infra on 127.0.0.1.

## 7. Out of scope (to BACKLOG)

- Pending or limit orders from the drawn entry.
- Per-drawing colours and styles.
- Drawing templates.
- Copying drawings between sessions.
- Undo/redo.
- Keyboard nudging of anchors.
- domain-service's duplicate pip formula (see the stop-condition check).

## 8. As built (2026-12-02): differences from the text above

- **Request size (Q4), route-only, without a new dependency.** body-parser isn't a dependency of ours, and adding
  it (`npm install body-parser@2.2.2`) moved seven other packages to versions nobody had reviewed
  (iconv-lite 0.7.3, side-channel 1.1.1, qs 6.16.2, ...), so that was reverted. Instead
  `apps/replay-service/src/app/drawings-body.ts` reads the drawings PUT's body itself: JSON only, UTF-8 only, no
  Content-Encoding, at most 256 KB, Nest's error shape. It is mounted in `configureApp`, before Nest registers its
  parser at `init()`, and body-parser skips a request whose stream is already read. A DB spec shows the other
  routes still refuse ~160 KB (413).
- **Review of PR #23: express.json was not used.** Scoping it to one route would work, but the `express` our code
  can import is 4.22.2, a transitive devDependency of Nx tooling (`@nx/react`, `webpack-dev-server`); Nest runs on its
  own nested express 5.2.1, which isn't importable by name. Declaring express 4.22.2 as a dependency (the runtime
  image installs with `--omit=dev`) flips 24 package-lock entries from dev to production, so the lockfile would
  change. The reader stays, with the review's tests: 250 KB read (the validator answers), 300 KB refused with a
  declared length before reading and chunked while reading, other routes refusing 160 KB, bad JSON 400, a wrong
  content type 415, no token 401. After a chunked refusal the rest is discarded up to 1 MiB, then the connection
  is destroyed (closing at once made Windows reset the connection and lose the 413).
- **The contract route** lives on `ReplayDrawingsService` (it needs the same owner check) and also returns
  `pipPoints`, `priceDecimals` and `maxLeverage`.
- **After a save the page keeps the list it validated** (with the server's new version) instead of the server's
  echo: both sides normalise with the same validator, so the lists are equal, and it avoids a flicker when edits
  are queued.
- **The Long/Short buttons, creating a position and dragging its handles** came with the drawing tools (commit 5);
  commit 6 added the panel, the canvas label, the outcome and "Place order from this".
- **Fixtures**: `tools/replay-verify/src/record-drawing-fixtures.ts` records `components/replay/drawings/__fixtures__`
  (13 files): drawings GET/PUT/400/404/409, contracts for EUR/USD, USD/JPY and XAU/USD, and real trades closed at
  their SL and TP on EUR/USD (2022-03-01) and USD/JPY (2016-06-23, the Brexit result night). The Q2 test compares
  the tool with those booked rows: EUR/USD to the cent, USD/JPY within a cent (both legs matched exactly).
- **Text measuring** uses the context the chart paints with (from the last paint); before the first paint a
  note's box is estimated at 7 px a character (only hit-testing uses it).

## 9. Browser checklist (not run; needs auth-service, replay-service and the frontend)

1. Open a replay, pick **Trend line**, click two bars: the line stays on those bars when you zoom, scroll and switch
   1m → 5m → 1h. The tool goes back to **Select**.
2. **Horizontal line / ray / vertical line / rectangle / Fibonacci**: each draws; Fibonacci shows 0 … 1 with prices.
3. **Magnet** on: anchors snap to the nearest bid O/H/L/C of the bar under the pointer.
4. Click a drawing: handles appear; drag a handle and the body; the chart doesn't pan during the drag, pans after.
5. **Delete** removes the selected drawing; **Esc** after the first click of a two-click tool cancels it.
6. **Text**: click, type, Enter saves; Shift+Enter adds a line; `<b>x</b>` shows as text; Delete, Space and B while
   typing only edit the text; double-click edits it again.
7. With a tool active, Space/→/B do nothing; after Esc they work. `?` shows the Delete and Esc lines.
8. Reload the page and reopen the session from My replays: every drawing is back. Two tabs: save in one, then in the
   other: "Drawings were changed in another tab" and the list reloads.
9. **Long** below the market: the panel shows pips, R:R, ≈ gain/risk, the commission line (1.4 pips) and net.
   Change Lots to 0.50: the amounts halve. Try it on USD/JPY and XAU/USD too.
10. Play: the label goes from "Waiting for entry" to "In the trade" to "TP hit"/"SL hit" only after the bar is on
    the chart; a wide bar containing both shows "Both in one bar — order unknown".
11. **Place order from this**: the order form gets Buy/Sell, lots, SL and TP and the cursor is in Lots; nothing is
    placed until you click the form's button. The note says the entry is the next minute's open.
12. End the session, view it from My replays: drawings can still be added and edited; "Place order from this" is
    disabled ("Read-only session: no orders").
13. Delete the ended session: its drawings go with it (no error).
