"""Nightly football data refresh for Courtside HQ (no AI involved).

Source: nflverse (free, open NFL data, updated nightly):
  weekly player stats, rosters, injury reports, snap counts, and the schedule.
Writes data/nfl.json. If anything essential fails, the old file is left in place.
"""
import datetime as dt
import io
import json
import sys
import xml.etree.ElementTree as ET
from email.utils import parsedate_to_datetime
from urllib.parse import quote
from zoneinfo import ZoneInfo

import pandas as pd
import requests

CT = ZoneInfo("America/Chicago")
NOW = dt.datetime.now(CT)
SEASON = NOW.year if NOW.month >= 3 else NOW.year - 1
REL = "https://github.com/nflverse/nflverse-data/releases/download"
IDS = "https://raw.githubusercontent.com/dynastyprocess/data/master/files/db_playerids.csv"   # the same player's id on each fantasy platform
HEADERS = {"User-Agent": "Mozilla/5.0 (CourtsideHQ nightly refresh)"}
OUT = "data/nfl.json"
POS = ["QB", "RB", "WR", "TE"]
ALLPOS = POS + ["K"]


def log(*a):
    print(*a, flush=True)


def csv(url):
    r = requests.get(url, headers=HEADERS, timeout=120)
    r.raise_for_status()
    return pd.read_csv(io.BytesIO(r.content), low_memory=False)


def num(x):
    try:
        v = float(x)
        return 0.0 if v != v else v
    except (TypeError, ValueError):
        return 0.0


def stat_cols(df):
    df = df.copy()
    for c in ["sack_fumbles_lost", "rushing_fumbles_lost", "receiving_fumbles_lost", "passing_2pt_conversions",
              "rushing_2pt_conversions", "receiving_2pt_conversions"]:
        if c not in df:
            df[c] = 0
    df["fl"] = df[["sack_fumbles_lost", "rushing_fumbles_lost", "receiving_fumbles_lost"]].fillna(0).sum(axis=1)
    df["two"] = df[["passing_2pt_conversions", "rushing_2pt_conversions", "receiving_2pt_conversions"]].fillna(0).sum(axis=1)
    z = lambda c: df[c].fillna(0) if c in df else 0
    df["fg03"] = z("fg_made_0_19") + z("fg_made_20_29") + z("fg_made_30_39")
    df["fg4"] = z("fg_made_40_49")
    df["fg5"] = z("fg_made_50_59") + z("fg_made_60_")
    df["fgx"] = z("fg_missed")
    df["xpm"] = z("pat_made")
    df["xpx"] = z("pat_missed")
    return df


# per-game row: att, cmp, pyd, ptd, int, car, ryd, rtd, tgt, rec, recyd, rectd, fl, two
FIELDS = ["attempts", "completions", "passing_yards", "passing_tds", "passing_interceptions", "carries", "rushing_yards",
          "rushing_tds", "targets", "receptions", "receiving_yards", "receiving_tds", "fl", "two",
          "fg03", "fg4", "fg5", "fgx", "xpm", "xpx"]


def half_ppr(r):
    return (num(r["passing_yards"]) / 25 + 4 * num(r["passing_tds"]) - 2 * num(r["passing_interceptions"])
            + (num(r["rushing_yards"]) + num(r["receiving_yards"])) / 10 + 6 * (num(r["rushing_tds"]) + num(r["receiving_tds"]))
            + 0.5 * num(r["receptions"]) - 2 * num(r["fl"]) + 2 * num(r["two"]))


def age_of(bd):
    try:
        d = dt.date.fromisoformat(str(bd)[:10])
        return round((NOW.date() - d).days / 365.25, 1)
    except Exception:  # noqa: BLE001
        return None


def kick_pts(r):
    return 3 * num(r["fg03"]) + 4 * num(r["fg4"]) + 5 * num(r["fg5"]) + num(r["xpm"]) - num(r["fgx"]) - num(r["xpx"])


def headlines():
    out, seen = [], set()
    for q in ["fantasy football trade advice", "fantasy football buy low sell high", "fantasy football waiver wire",
              "fantasy football rest of season rankings"]:
        try:
            url = "https://news.google.com/rss/search?q=" + quote(q + " when:7d") + "&hl=en-US&gl=US&ceid=US:en"
            root = ET.fromstring(requests.get(url, headers=HEADERS, timeout=30).content)
        except Exception as e:  # noqa: BLE001
            log("headline query failed:", q, e)
            continue
        for it in root.iter("item"):
            title, src = (it.findtext("title") or "").strip(), (it.findtext("source") or "").strip()
            if src and title.endswith(" - " + src):
                title = title[: -len(src) - 3]
            if not title or title.lower() in seen:
                continue
            seen.add(title.lower())
            try:
                date = parsedate_to_datetime(it.findtext("pubDate")).astimezone(CT).date().isoformat()
            except Exception:  # noqa: BLE001
                date = None
            out.append(dict(title=title, url=it.findtext("link"), src=src, date=date))
    out.sort(key=lambda x: x["date"] or "", reverse=True)
    return out[:30]


def platform_ids():
    """gsis id -> {sl: Sleeper id, es: ESPN id, yh: Yahoo id}, so league rosters can be matched without relying on names."""
    try:
        t = csv(IDS)
    except Exception as e:  # the site still works without it: roster sync falls back to matching by name
        log("WARN platform ids unavailable:", e)
        return {}
    out = {}
    for r in t.itertuples():
        if not isinstance(r.gsis_id, str):
            continue
        d = {}
        for key, col in (("sl", "sleeper_id"), ("es", "espn_id"), ("yh", "yahoo_id")):
            v = getattr(r, col, None)
            if v is not None and str(v) not in ("nan", "NA", ""):
                d[key] = str(v).split(".")[0]
        if d:
            out[r.gsis_id.strip()] = d
    log("platform ids", len(out))
    return out


SLP_PROJ = "https://api.sleeper.app/projections/nfl/{season}/{week}?season_type=regular&position[]=QB&position[]=RB&position[]=WR&position[]=TE&position[]=K"
ESPN_API = "https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/{season}/segments/0/leaguedefaults/3?view=kona_player_info"
# Sleeper/Rotowire stat keys -> our FIELDS (lists are summed)
SLP_MAP = {"attempts": ["pass_att"], "completions": ["pass_cmp"], "passing_yards": ["pass_yd"], "passing_tds": ["pass_td"],
           "passing_interceptions": ["pass_int"], "carries": ["rush_att"], "rushing_yards": ["rush_yd"], "rushing_tds": ["rush_td"],
           "targets": ["rec_tgt"], "receptions": ["rec"], "receiving_yards": ["rec_yd"], "receiving_tds": ["rec_td"],
           "fl": ["fum_lost"], "two": ["pass_2pt", "rush_2pt", "rec_2pt"], "fg03": ["fgm_0_19", "fgm_20_29", "fgm_30_39"],
           "fg4": ["fgm_40_49"], "fg5": ["fgm_50p"], "fgx": ["fgmiss_0_19", "fgmiss_20_29", "fgmiss_30_39", "fgmiss_40_49", "fgmiss_50p"],
           "xpm": ["xpm"], "xpx": ["xpmiss"]}
# ESPN stat ids -> our FIELDS
ESPN_MAP = {"attempts": ["0"], "completions": ["1"], "passing_yards": ["3"], "passing_tds": ["4"], "passing_interceptions": ["20"],
            "carries": ["23"], "rushing_yards": ["24"], "rushing_tds": ["25"], "targets": ["58"], "receptions": ["53"],
            "receiving_yards": ["42"], "receiving_tds": ["43"], "fl": ["72"], "two": ["19", "26", "44"], "fg03": ["80"],
            "fg4": ["77"], "fg5": ["74"], "fgx": ["85"], "xpm": ["86"], "xpx": ["88"]}
INJ_WORDS = {"OUT": "Out", "O": "Out", "DOUBTFUL": "Doubtful", "D": "Doubtful", "QUESTIONABLE": "Questionable", "Q": "Questionable",
             "IR": "Out", "INJURY_RESERVE": "Out", "PUP": "Out", "SUSPENSION": "Out", "SUS": "Out", "NA": "Out"}


def sane(line):
    """A projection whose yards per catch, carry or pass attempt is impossible is a feed error: drop it."""
    x = dict(zip(FIELDS, line))
    return not ((x["receptions"] > 1 and x["receiving_yards"] / x["receptions"] > 22)
                or (x["carries"] > 2 and x["rushing_yards"] / x["carries"] > 9)
                or (x["attempts"] > 5 and x["passing_yards"] / x["attempts"] > 11))


def stat_line(stats, mapping):
    return [round(sum(num(stats.get(k)) for k in mapping[f]), 2) for f in FIELDS]


def consensus(cur_week, players):
    """Weekly projections from two outside sources (the page blends them with its own model), for the current week through week 18.
    Returns ({gsis id: {week: {"r": [FIELDS...] (Rotowire), "e": [FIELDS...] (ESPN)}}}, {gsis id: (status, body) or () when healthy}, [source names])."""
    by_sl = {r["sl"]: r["id"] for r in players if r.get("sl")}
    by_es = {r["es"]: r["id"] for r in players if r.get("es")}
    by_nt = {(norm_name(r["n"]), r["t"]): r["id"] for r in players}
    lines, inj, srcs = {}, {}, []   # lines[id][week] = list of stat lines (one per source)

    def add(pid, w, line, src, zero_ok=False):  # ESPN lists a projected 0 for a player it expects to sit; that counts
        if not sane(line):
            log("WARN dropped an impossible", src, "projection for", pid, "week", w)
            return
        if pid and (zero_ok or any(line)):
            lines.setdefault(pid, {}).setdefault(w, {})[src] = line

    weeks = list(range(cur_week, 19))
    ok = 0
    for w in weeks:  # Rotowire via Sleeper's public projections
        try:
            r = requests.get(SLP_PROJ.format(season=SEASON, week=w), headers=HEADERS, timeout=60)
            r.raise_for_status()
            for e in r.json():
                pl = e.get("player") or {}
                pid = by_sl.get(str(e.get("player_id"))) or by_nt.get((norm_name(f"{pl.get('first_name', '')} {pl.get('last_name', '')}"), e.get("team")))
                if not pid:
                    continue
                st = e.get("stats") or {}
                if "pts_ppr" in st or "pts_half_ppr" in st:
                    line = stat_line(st, SLP_MAP)
                    if num(st.get("fgm")) > 0:  # the distance buckets don't add up to total makes; fill short kicks and misses from the totals
                        i3, i4, i5, ix = (FIELDS.index(k) for k in ("fg03", "fg4", "fg5", "fgx"))
                        line[i3] = round(max(0.0, num(st.get("fgm")) - line[i4] - line[i5]), 2)
                        line[ix] = round(max(0.0, num(st.get("fga")) - num(st.get("fgm"))), 2)
                    add(pid, w, line, "r")
                if w == cur_week:
                    s = INJ_WORDS.get(str(pl.get("injury_status") or "").upper())
                    inj[pid] = (s, pl.get("injury_body_part") or "") if s else ()
            ok += 1
        except Exception as e:  # noqa: BLE001
            log("WARN Sleeper projections week", w, e)
    if ok:
        srcs.append("Rotowire via Sleeper (weekly projections, injuries)")
    try:  # ESPN's public projections
        flt = {"players": {"filterSlotIds": {"value": [0, 2, 4, 6, 17]}, "filterStatsForSourceIds": {"value": [1]},
                           "filterStatsForSplitTypeIds": {"value": [1]}, "filterStatsForScoringPeriodIds": {"value": weeks},
                           "limit": 1500, "sortPercOwned": {"sortPriority": 1, "sortAsc": False}}}
        r = requests.get(ESPN_API.format(season=SEASON), timeout=120,
                         headers={**HEADERS, "x-fantasy-filter": json.dumps(flt), "Accept": "application/json"})
        r.raise_for_status()
        n = 0
        for e in r.json().get("players", []):
            pl = e.get("player") or {}
            pid = by_es.get(str(pl.get("id")))
            if not pid:
                continue
            for st in pl.get("stats") or []:
                if st.get("seasonId") == SEASON and st.get("statSourceId") == 1 and st.get("scoringPeriodId") in weeks:
                    add(pid, int(st["scoringPeriodId"]), stat_line(st.get("stats") or {}, ESPN_MAP), "e", zero_ok=True)
                    n += 1
            s = INJ_WORDS.get(str(pl.get("injuryStatus") or "").upper())
            if s and not inj.get(pid):
                inj[pid] = (s, "")
            elif str(pl.get("injuryStatus") or "").upper() == "ACTIVE" and pid not in inj:
                inj[pid] = ()  # ESPN lists him as healthy: an older report no longer applies
        if n:
            srcs.append("ESPN (weekly projections)")
    except Exception as e:  # noqa: BLE001
        log("WARN ESPN projections:", e)
    out = {}
    for pid, wks in lines.items():
        if not any(any(l) for ls in wks.values() for l in ls.values()):
            continue
        out[pid] = {str(w): {k: [round(v, 1) for v in l] for k, l in ls.items()} for w, ls in wks.items()}
    log("consensus projections for", len(out), "players from", srcs)
    return out, inj, srcs


def norm_name(n):
    import re
    n = re.sub(r"[^a-z ]", "", str(n).lower().replace("-", " "))
    return " ".join(w for w in n.split() if w not in ("jr", "sr", "ii", "iii", "iv", "v"))


EP_URL = "https://github.com/ffverse/ffopportunity/releases/download/latest-data/ep_weekly_{season}.csv"
# expected stats from nflverse/ffverse expected-points models: what an average player would produce on these exact
# opportunities (targets, carries, depth, field position). Order matches FIELDS.
EP_COLS = {"attempts": "pass_attempt", "completions": "pass_completions_exp", "passing_yards": "pass_yards_gained_exp",
           "passing_tds": "pass_touchdown_exp", "passing_interceptions": "pass_interception_exp", "carries": "rush_attempt",
           "rushing_yards": "rush_yards_gained_exp", "rushing_tds": "rush_touchdown_exp", "targets": "rec_attempt",
           "receptions": "receptions_exp", "receiving_yards": "rec_yards_gained_exp", "receiving_tds": "rec_touchdown_exp"}


def expected_points():
    """gsis id -> [games, FIELDS averages] over each player's last 5 games, from ffopportunity's weekly expected stats."""
    try:
        ep = csv(EP_URL.format(season=SEASON))
    except Exception as e:  # noqa: BLE001
        log("WARN expected points unavailable:", e)
        return {}
    out = {}
    for pid, grp in ep.sort_values("week").groupby("player_id"):
        g = grp.tail(5)
        line = [round(float(g[EP_COLS[f]].fillna(0).mean()), 2) if f in EP_COLS else 0.0 for f in FIELDS]
        out[pid] = [len(g)] + line
    log("expected points for", len(out), "players through week", int(ep.week.max()))
    return out


def main():
    xids = platform_ids()
    wk = stat_cols(csv(f"{REL}/stats_player/stats_player_week_{SEASON}.csv"))
    wk = wk[(wk.season_type == "REG") & wk.position.isin(ALLPOS)]
    base = stat_cols(csv(f"{REL}/stats_player/stats_player_week_{SEASON - 1}.csv"))
    base = base[(base.season_type == "REG") & base.position.isin(ALLPOS)]
    roster = csv(f"{REL}/rosters/roster_{SEASON}.csv")
    if "week" in roster:
        roster = roster.sort_values("week").drop_duplicates("gsis_id", keep="last")
    roster = roster[roster.position.isin(ALLPOS) & roster.status.isin(["ACT", "RES", "INA", "PUP", "NON", "SUS", "EXE", "DEV"])]  # DEV = practice squad
    games = csv("https://raw.githubusercontent.com/nflverse/nfldata/master/data/games.csv")
    games = games[(games.season == SEASON) & (games.game_type == "REG")]
    try:
        inj = csv(f"{REL}/injuries/injuries_{SEASON}.csv")
        inj = inj[inj.season_type == "REG"] if "season_type" in inj else inj
    except Exception as e:  # noqa: BLE001
        log("WARN injuries unavailable:", e)
        inj = pd.DataFrame()
    try:
        snaps = csv(f"{REL}/snap_counts/snap_counts_{SEASON}.csv")
        snaps = snaps[snaps.game_type == "REG"]
    except Exception as e:  # noqa: BLE001
        log("WARN snaps unavailable:", e)
        snaps = pd.DataFrame()

    # ---- schedule
    teams = sorted(set(games.home_team) | set(games.away_team))
    unplayed = games[games.home_score.isna()]
    cur_week = int(unplayed.week.min()) if len(unplayed) else int(games.week.max()) + 1
    sched = {t: {"bye": None, "opp": {}} for t in teams}
    for t in teams:
        played_weeks = set(games[(games.home_team == t) | (games.away_team == t)].week.astype(int))
        byes = [w for w in range(1, 19) if w not in played_weeks]
        sched[t]["bye"] = byes[0] if byes else None
    # Every game from the current week on is listed, including ones already played this week (Thursday, Saturday),
    # so a player whose team has finished its game is shown as played, not on bye.
    for _, g in games[games.week >= cur_week].iterrows():
        w = str(int(g.week))
        sched[g.home_team]["opp"][w] = g.away_team
        sched[g.away_team]["opp"][w] = "@" + g.home_team
        if g.home_score == g.home_score:  # not NaN: final
            for t in (g.home_team, g.away_team):
                sched[t].setdefault("fin", []).append(int(g.week))
    log("current week", cur_week, "teams", len(teams))

    # ---- matchup multipliers (half-PPR points allowed per game, by position)
    wk["hp"] = wk.apply(lambda r: kick_pts(r) if r.position == "K" else half_ppr(r), axis=1)
    allowed = wk[wk.position.isin(POS)].groupby(["opponent_team", "position", "week"]).hp.sum().reset_index()
    per = allowed.groupby(["opponent_team", "position"]).hp.mean().unstack()
    lg = per.mean()
    dvp = {}
    for t in teams:
        dvp[t] = {}
        for p in POS:
            raw = per.loc[t, p] / lg[p] if t in per.index and p in per.columns and lg[p] > 0 else 1.0
            dvp[t][p] = round(float(min(1.2, max(0.8, 1 + 0.5 * (raw - 1)))), 3)

    # ---- snap share by gsis id
    snap_map = {}
    if len(snaps) and "pfr_id" in roster:
        pfr2gsis = dict(zip(roster.pfr_id, roster.gsis_id))
        for _, s in snaps.iterrows():
            gid = pfr2gsis.get(s.pfr_player_id)
            if gid:
                snap_map[(gid, int(s.week))] = round(num(s.offense_pct) * (100 if num(s.offense_pct) <= 1 else 1))

    # ---- injuries: latest report per player (current week preferred)
    inj_map = {}
    if len(inj):
        inj = inj[inj.week >= cur_week - 1].sort_values("week")
        for _, r in inj.iterrows():
            st = r.report_status if isinstance(r.report_status, str) else None
            if not st:
                continue
            inj_map[r.gsis_id] = dict(s=st, wk=int(r.week), body=r.report_primary_injury if isinstance(r.report_primary_injury, str) else "")

    # ---- baseline (last season per game)
    base_pg = {}
    for pid, grp in base.groupby("player_id"):
        g = len(grp)
        base_pg[pid] = [g] + [round(float(grp[f].fillna(0).sum()) / g, 3) for f in FIELDS]

    # ---- players
    players = []
    wk_by = {pid: grp.sort_values("week") for pid, grp in wk.groupby("player_id")}
    for _, r in roster.iterrows():
        pid = r.gsis_id
        if not isinstance(pid, str):  # a few practice-squad players have no NFL id yet
            continue
        grp = wk_by.get(pid)
        b = base_pg.get(pid)
        cur_ppg = grp.hp.mean() if grp is not None and len(grp) else 0
        base_hp = None
        if b and b[0] >= 4:
            d = dict(zip(FIELDS, b[1:]))
            base_hp = kick_pts(d) if r.position == "K" else half_ppr(d)
        # Every QB/RB/WR/TE on an NFL roster or practice squad is kept, even with no stats yet, so a fantasy
        # roster can always be loaded in full (deep rookies, injured players, practice-squad stashes).
        # Kickers still need some production to be listed.
        if r.position == "K" and not ((grp is not None and len(grp) and cur_ppg >= 0.5) or (base_hp and base_hp >= 2) or (r.status != 'ACT' and b)):
            continue
        rows = []
        if grp is not None:
            for _, g in grp.iterrows():
                opp = g.opponent_team if isinstance(g.opponent_team, str) else ""
                rows.append([int(g.week), opp] + [round(num(g[f]), 1) for f in FIELDS] + [snap_map.get((pid, int(g.week)))])
        rec = dict(id=pid, n=r.full_name, pos=r.position, t=r.team, st=r.status,
                   sd=r.status_description_abbr if isinstance(r.get("status_description_abbr"), str) else "",
                   exp=int(num(r.years_exp)), age=age_of(r.get("birth_date")), g=rows, b=b)
        if pid in inj_map:
            rec["inj"] = inj_map[pid]
        rec.update(xids.get(pid, {}))
        players.append(rec)
    log("players", len(players))
    eps = expected_points()
    for rec in players:
        if rec["id"] in eps:
            rec["ep"] = eps[rec["id"]]

    # ---- consensus weekly projections + today's injury designations (Rotowire via Sleeper, ESPN)
    try:
        proj, fresh_inj, srcs = consensus(cur_week, players)
        for rec in players:
            if rec["id"] in proj:
                rec["pj"] = proj[rec["id"]]
            fi = fresh_inj.get(rec["id"])
            if fi is not None:
                if fi:
                    rec["inj"] = dict(s=fi[0], wk=cur_week, body=fi[1])
                elif rec.get("inj") and rec["inj"]["wk"] < cur_week:
                    rec.pop("inj")  # an older report but no designation this week: he's practicing in full
    except Exception as e:  # noqa: BLE001
        log("WARN consensus projections unavailable:", e)
        srcs = []

    data = dict(updated=NOW.isoformat(timespec="seconds"), season=SEASON, curWeek=cur_week,
                fields=["wk", "opp"] + FIELDS + ["snap"], bfields=["g"] + FIELDS, sched=sched, dvp=dvp,
                players=players, sources=["nflverse (stats, rosters, injuries, snaps, schedule)"] + (["ffverse expected points"] if eps else []) + srcs + ["Google News (headlines)"])
    try:
        data["news"] = headlines()
    except Exception as e:  # noqa: BLE001
        log("WARN headlines:", e)

    assert len(players) >= 200, "too few players"
    assert len(sched) == 32
    text = json.dumps(data, separators=(",", ":"), allow_nan=False)
    open(OUT, "w").write(text)
    log("wrote", OUT, len(text), "bytes")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa: BLE001
        log("football refresh failed, data left unchanged:", repr(e))
        sys.exit(1)
