# Courtside HQ

Personal fantasy tools for basketball (`index.html`), football (`football.html`) and baseball (`baseball.html`).

**Football:** rest-of-season rankings with points above replacement, a trade analyzer that simulates your starting lineup week by week (playoff weeks called out) and values future draft picks, buy-low/sell-high and waiver lists, a weekly lineup planner, and a mock draft for next season. Each saved league (League Setup → League picker) keeps its own team count, scoring, lineup (superflex, kicker) and type; rankings and the trade analyzer re-run for whichever league is selected. **Roster sync:** a saved league can be linked to a Sleeper league (League Setup → enter your Sleeper username). Linked leagues pull rosters, team names and your team from Sleeper's public read-only API each time the page opens, so nothing is pasted; Yahoo and ESPN leagues still use paste because they need a sign-in. The nightly data carries each player's Sleeper, ESPN and Yahoo id (DynastyProcess id table) so rosters match by id, not name. Dynasty leagues add a next-three-seasons value (keeper: next season), age-adjusted, and a team direction (contending / balanced / rebuilding) that sets how much this season counts against the future. Data: nflverse via `scripts/refresh_nfl.py` → `data/nfl.json`, refreshed nightly.

**Basketball:** rest-of-season rankings with punting, a trade analyzer, buy-low/sell-high and pickup lists, a weekly lineup planner and mock drafts. It runs entirely in the browser; no AI and no accounts are involved.

- **Site:** served by GitHub Pages from this repository (`index.html`).
- **Data:** `data/nba.json` is rebuilt every night by `.github/workflows/refresh.yml`, which runs `scripts/refresh.py`:
  - season stats and positions: Hashtag Basketball
  - injuries: ESPN
  - schedule: NBA.com
  - headlines: Google News RSS
  - `data/nba_prior.json` holds the 2025-26 baseline the projections blend with; it doesn't change.
- **Your league** (rosters, punts, settings) is saved in your browser. League Setup has Export/Import buttons for moving it between devices.

To refresh by hand: **Actions → Nightly data refresh → Run workflow**. If a source changes its page layout, the run logs a warning and keeps that source's previous data rather than publishing a broken file.

**League Winners (all three sports):** the 🏆 tab, modeled on the "Anatomy of a League Winner" approach. It finds the players whose value beat their draft cost by the most in past seasons, shows what they had in common (draft round, age, usage or skills), and scores this season's players against those traits as next year's draft targets. Built nightly by `scripts/refresh_winners.py` → `data/winners_nfl.json`, `data/winners_nba.json`, `data/winners_mlb.json`; the page code is `winners.js`.
  - NFL: nflverse stats, Fantasy Football Calculator half-PPR ADP for past seasons, ESPN ADP for this season
  - NBA: ESPN fantasy ADP and season stats (ESPN drops ADP after a season ends, so the latest finished season uses ESPN's preseason rank, which tracks ADP closely)
  - MLB: MLB Stats API, Baseball Savant (barrels, xwOBA, xERA, K%, BB%), ESPN ADP or preseason rank

**League Winners, rebuilt (football; basketball follows the same way):** the 🏆 tab now has two views.
  - **League Winners** (default): who is actually on the teams that finish 1st and 2nd, measured on a sample of 1,500+ public Sleeper leagues. For each player it shows (a) the share of all top-2 teams that roster him, (b) the share of *his* teams that finish top 2 against the 2 ÷ league-size baseline, (c) the sample size, his top-2 rate against other players drafted in the same round (so first-round picks can qualify), the playoff rate, and weekly wins added (fantasy-playoff weeks count double). A weekly trend, an "entering playoffs" snapshot and, after the playoffs, the title rate sit beside it. Filter by league type, lineup and scoring, or press **Match my league**.
  - **What counts as a League Winner:** a player who beats his ADP, scores a ton of points, and sits on teams that are 1st or 2nd. The table lists the 20 best on a score that weighs those three equally (top-2 rate with playoffs and wins added; this season's production minus draft cost; value points). The **WINNER** badge needs all three tests at once: top-2 rate at least 1.2× his draft round's norm and 3+ standard errors above it, a positive production-minus-ADP number, and a finish inside the top 36 (football) or 60 (basketball) by value. The production side comes from `data/winners_<sport>.json` (`prod`), joined to the Sleeper sample by name when the weekly job runs, so the nightly Best Values refresh has to have run once with it.
  - **Best Values**: the earlier production-minus-draft-cost research (`scripts/refresh_winners.py`), unchanged.
  - Built weekly (Wednesday early morning, `.github/workflows/league_rates.yml`) by `scripts/refresh_league_rates.py` (Sleeper's free public API, kept under 1,000 calls a minute) → `data/league_rates_<sport>.json`, with the resumable sample and running totals in `data/league_rates_state_<sport>.json` and the dated weekly snapshots in `data/league_rates_history.json`. The sample starts from the public league ids in `data/league_rates_seeds.json` and branches out through each league's managers; add more ids there to widen it. Out of season the step does nothing.
