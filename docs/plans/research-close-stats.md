# Research agent: close-price stats in get_market_stats

Branch `research-close-stats` from main (`aa1d06d`), PR to main, not merged. research-agent only: no migration, no
other service.

## What the tool returns today

`get_market_stats` (`tools/data.py`) reads one window of 1h/4h/1d bars with `_bars()` (the `window()` rule:
`bucket >= from 00:00 UTC` and `bucket <= last whole bar`), builds twice-the-mid integer points (`bid + ask`) and
returns, among others, `first_open_price`, `last_close_price` (already used for `return_pct`), `high_price` /
`high_time_utc` and `low_price` / `low_time_utc` (highest h / lowest l, earliest bar on a tie, time = the bar's
UTC open). `sql/stats_check.sql` reproduces every field independently in SQL; `test_tools_data.py` (DB suite)
compares them for 4 pairs x 3 timeframes.

## Change

### 1. Tool fields (`tools/data.py`)

Five new fields, from the same rows (same table, same window, same mid = (bid + ask) / 2 in integer points):

| Field | Value |
|---|---|
| `first_close_price` | close of the first bar |
| `highest_close_price`, `highest_close_time_utc` | highest close, its bar's UTC open (earliest bar on a tie) |
| `lowest_close_price`, `lowest_close_time_utc` | lowest close, its bar's UTC open (earliest bar on a tie) |

`last_close_price` exists already and is reused (no duplicate field). The suffixes `_price` / `_utc` put the new
fields under the verifier's existing rules with no verifier change.

**How "computed in SQL" is read here** (please confirm): the tool does what it does for highs and lows: one SQL
query fetches the bars, and the max/min over those integer points is taken in Python (exact, integers). The
**independent** SQL reproduction in `sql/stats_check.sql` gets `first_close`, `hi_close` and `lo_close` CTEs
(`ORDER BY c2 DESC, bucket` / `c2 ASC, bucket`), and the DB test compares the tool against it field by field
(exact). The alternative, moving the tool's own computation into SQL, would make the tool differ from how every
other field is computed, so I'd rather not.

Docstring formulas updated; the MCP tool description (`mcp_server.py`) adds "highest/lowest close, first/last
close".

### 2. Date convention in the answer (`agent.py`, new prompt rule 7)

Times stay the bar's UTC open (`*_time_utc`), like the highs and lows. **Note:** the current prompt has no rule
saying so; the model has only copied the dates. The answer must say it, so rule 7 is new:

> 7. For the highest or lowest close use highest_close_price / lowest_close_price (high_price / low_price are
> intrabar extremes, not closes). A *_time_utc value is the bar's UTC open time: say so, e.g. "the daily bar
> opening 2021-01-05 22:00 UTC" (4h and 1d bars close at 17:00 New York).

A date written this way is a substring of the tool result, so the verifier's date check passes unchanged. The
trading-date reporting in BACKLOG ("report 1d/4h bars by trading date") stays out of scope.

### 3. Verifier (`verifier.py`): no code change expected

A close claim is a `price` claim: it must match a `_price` field of the cited call at exactly price_decimals,
rounded half away from zero; any number in the text must be a verified claim; dates must appear in a tool call.
New tests in `test_verifier.py`, on re-recorded real fixtures:

- a correct highest/lowest close answer (value + UTC-open date) passes;
- a close value present in no tool result fails (altered last digit; and the unrounded 6-decimal mid);
- a close-bar date that is in no tool result fails (the day after);
- a claim citing a different call that doesn't hold that close fails.

**Known limit, same as highs/lows today (not a redesign):** a price claim matches *any* `_price` field of its
call, so the verifier can't tell "highest close" from "highest high" if the model writes the wrong field's
value. That is caught by the eval (expected value must be among the claims), not by the verifier. If you want the
verifier to bind a claim to a field name, that is a redesign (claims would need a `field`), so it's a stop
condition and I'd ask first.

Fixtures: `stats-eurusd-2022-1d.json` and `stats-xauusd-2020-1d.json` re-recorded with
`scripts/record_tool_fixtures.py` (real dev-DB results; the existing fields must come out byte-identical), sha256
updated in `tests/fixtures/README.md`. LLM transcripts are not re-recorded (they hold real results of the old
shape, still valid; no quota spent).

### 4. Eval (`live_eval.py`): 2 questions, 10 -> 12

Expected values are literals in the eval file, next to the exact SQL that produced them (dev DB, 2026-12-03). At
run time the query is run again and must return the same row, or the eval stops (drift guard). The query is
written directly on `historical_candles_1d` (not via `stats_check.sql` or the tool).

```sql
-- 1d bars inside [from 00:00 UTC, to + 1 day 00:00 UTC): bucket >= from AND bucket <= to 00:00
SELECT bucket, (bid_close + ask_close) / 2.0 / 10^5 AS close_mid, count(*) OVER () AS bars
FROM historical_candles_1d WHERE pair = 'EUR/USD' AND bucket >= '2021-01-01T00:00Z' AND bucket <= '2021-12-31T00:00Z'
ORDER BY bid_close + ask_close DESC, bucket LIMIT 1;        -- ASC for the lowest
```

| Question | Bars | Expected (exact mid) | As written (price_decimals) | Bar (UTC open) |
|---|---|---|---|---|
| What was the highest daily close of EUR/USD in 2021? | 260 | 1.232655 | 1.23266 | 2021-01-05T22:00Z |
| What was the lowest daily close of GBP/USD in 2020? | 261 | 1.148645 | 1.14865 | 2020-03-18T21:00Z |

(The EUR/USD 2021 highest *high* is 1.234945, same bar: the "high instead of close" fault shows in the value.)
A new question passes when it is verified, the expected price is a claim, and the answer contains the bar's date.

Baseline: Run 4 (`docs/validation/research-agent-eval.md`) **10/10**. Stop condition: any of the 10 original
questions fails in the new run (the score below 10/10 on them). Run once at the end, appended as Run 5 with the
before/after table. Needs ml-service running and `GROQ_API_KEY` (12 questions of free-tier quota, ~13 min).

## Planted faults (each must FAIL, then pass after revert)

| # | Fault | Caught by |
|---|---|---|
| 1 | highest close returns the highest high (`h2` for `c2`) | DB test vs `stats_check.sql`; value in a new non-tie window test |
| 2 | wrong bar's date (index + 1) | DB test (`highest_close_time_utc` vs SQL bucket) |
| 3 | verifier accepts a close number not in any tool result (`_matches` true for any price at price_decimals) | new verifier test |
| 4 | date range end excluded (`bucket < last` in `_bars`) | DB test (bars count) + new test whose highest close is the last bar of the range |

## Commits (one per group, no attribution)

1. `docs(research): plan for close-price stats` (this file)
2. `feat(research-agent): highest/lowest/first close in get_market_stats` (tool, MCP description, stats_check.sql, DB tests)
3. `test(research-agent): verifier checks close prices` (fixtures re-recorded, README sha256, verifier tests)
4. `feat(research-agent): prompt rule 7, closes and UTC-open bar times`
5. `test(research-agent): eval questions for highest/lowest close` + Run 5 in the eval doc

## Checks

Per group: ruff, mypy --strict, pytest on the touched modules. DB suite once (`RUN_DB_TESTS=true npx nx test
research-agent --skip-nx-cache`). Eval once at the end. Final: `npx nx affected -t lint typecheck test build
--parallel=1 --base=origin/main`. Report: short table + 3-line browser checklist.
