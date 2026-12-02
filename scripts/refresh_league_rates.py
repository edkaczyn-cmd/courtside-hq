#!/usr/bin/env python3
"""League-rate research for Courtside HQ's League Winners tab (no AI involved).

Samples public Sleeper leagues (free API, no key) and measures which players sit on the
teams that finish 1st/2nd, which players add wins in the weekly matchups, and (after the
fantasy playoffs) which players were started by the team that won the title.

    python scripts/refresh_league_rates.py --sport nfl      # also: --sport nba

Writes (one set per sport):
    data/league_rates_<sport>.json        what the page reads (per player, per league-type cell)
    data/league_rates_state_<sport>.json  the league sample and the running weekly-wins totals
    data/league_rates_history.json        one dated snapshot per week, an "entering playoffs"
                                          snapshot, and the championship rates

How it works
  1. Sample: seed from the usernames / league ids in data/league_rates_seeds.json, then branch out
     (league -> its users -> each user's leagues -> repeat) until the sample holds `--target`
     leagues. Kept: status in_season, best ball off, 8-16 teams. A single user can only add a few
     leagues, so one account that sits in hundreds of look-alike leagues cannot dominate.
  2. Rosters: rank each league's teams by wins, then points for. Per player and per cell
     (league type x superflex x scoring): teams rostering him, how many were top 2 / made the
     playoffs, and how many would be expected if he were randomly spread (2 / league size).
  3. Weekly matchups: every starter on a team gets credit for that team's result (win = +0.5,
     loss = -0.5). Fantasy-playoff weeks are stored separately so the page can weight them.
     Finished weeks are fetched once and kept in the state file, so a night only fetches new weeks.
  4. After the playoffs: of the teams that started a player in the playoffs, how many won the title.

Runs once a week (.github/workflows/league_rates.yml). Stays under Sleeper's 1,000 calls/minute
(default pace 800). Each run has a call budget and a time budget; the state file is resumable, so a first
run that cannot read every league's weeks exits with code 10 and the workflow simply runs it again.
"""
import argparse
import collections
import datetime as dt
import json
import math
import os
import random
import re
import sys
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from zoneinfo import ZoneInfo

import requests

CT = ZoneInfo("America/Chicago")
API = "https://api.sleeper.app/v1"
H = {"User-Agent": "Mozilla/5.0 (compatible; courtside-hq/1.0)"}
TYPE = {0: "R", 1: "K", 2: "D"}
TYPE_NAME = {"R": "Redraft", "K": "Keeper", "D": "Dynasty"}
PO_WEIGHT = 2.0        # fantasy-playoff weeks count double toward weekly wins added
MIN_N = 100            # fewest rostering teams before a player gets ranked (smaller slices scale this down)
FIN_CUT = {"nfl": 36, "nba": 60}   # "scores a ton": finished in the top 36 (football) / 60 (basketball) by value this season
MAX_ROUND = 16         # Rd 16+ and undrafted share one bucket
WORKERS = 12
ZERO = [0, 0, 0.0, 0, 0.0]          # n, top2, expected top2, playoff, expected playoff
IDP = {"DL", "LB", "DB", "DE", "DT", "CB", "S", "IDP_FLEX"}
OFFENSE = {"nfl": {"QB", "RB", "WR", "TE", "K", "DEF"}, "nba": None}


def log(*a):
    print(*a, flush=True)


class Budget(Exception):
    """Out of calls or time for this run."""


# ---------------------------------------------------------------- Sleeper client
class Sleeper:
    def __init__(self, per_min, max_calls, deadline):
        self.iv = 60.0 / per_min
        self.next = time.monotonic()
        self.lock = threading.Lock()
        self.calls, self.max_calls, self.deadline = 0, max_calls, deadline
        self.s = requests.Session()
        self.s.headers.update(H)
        self.err = collections.Counter()

    def _slot(self):
        with self.lock:
            if self.calls >= self.max_calls or time.time() > self.deadline:
                raise Budget()
            self.calls += 1
            now = time.monotonic()
            at = max(self.next, now)
            self.next = at + self.iv
        if at > now:
            time.sleep(at - now)

    def get(self, path):
        """JSON for a Sleeper path; None if it does not exist or kept failing."""
        for k in range(4):
            self._slot()
            try:
                r = self.s.get(API + path, timeout=30)
            except requests.RequestException:
                self.err["net"] += 1
                time.sleep(1 + k)
                continue
            if r.status_code == 200:
                try:
                    return r.json()
                except ValueError:
                    return None
            if r.status_code == 404:
                return None
            if r.status_code == 429:
                self.err["429"] += 1
                time.sleep(10 * (k + 1))
                continue
            if r.status_code >= 500:
                time.sleep(2 ** k)
                continue
            self.err[r.status_code] += 1
            return None
        return None


def norm(name):
    s = unicodedata.normalize("NFKD", str(name)).encode("ascii", "ignore").decode().lower()
    s = re.sub(r"[.'`,-]", " ", s)
    s = re.sub(r"\b(jr|sr|ii|iii|iv|v)\b", " ", s)
    return re.sub(r"\s+", " ", s).strip()


# ---------------------------------------------------------------- sport settings
def cell_of(sport, g):
    """League type + the scoring/lineup traits a user would match on. Key looks like 'R|0|H'."""
    st = g.get("settings") or {}
    t = TYPE.get(st.get("type"), "R")
    sc = g.get("scoring_settings") or {}
    rp = g.get("roster_positions") or []
    if sport == "nfl":
        sf = "1" if ("SUPER_FLEX" in rp or rp.count("QB") >= 2) else "0"
        rec = sc.get("rec") or 0
        return "|".join([t, sf, "S" if rec < 0.25 else "H" if rec < 0.75 else "F"])
    return t                                  # Sleeper basketball is all points leagues: type is the only split


DIMS = {
    "nfl": [{"k": "type", "label": "League type", "vals": [["R", "Redraft"], ["K", "Keeper"], ["D", "Dynasty"]]},
            {"k": "sf", "label": "Lineup", "vals": [["0", "1 QB"], ["1", "Superflex / 2 QB"]]},
            {"k": "ppr", "label": "Scoring", "vals": [["S", "Standard"], ["H", "Half PPR"], ["F", "Full PPR"]]}],
    "nba": [{"k": "type", "label": "League type", "vals": [["R", "Redraft"], ["K", "Keeper"], ["D", "Dynasty"]]}],
}


def meta_of(sport, g):
    st = g.get("settings") or {}
    z = int(g["total_rosters"])
    return {"c": cell_of(sport, g), "z": z, "po": min(z, int(st.get("playoff_teams") or 6)),
            "ps": int(st.get("playoff_week_start") or 0), "rt": int(st.get("playoff_round_type") or 0),
            "dn": 0, "pr": [], "pt": {}, "ch": 0}


def league_ok(g, season, statuses):
    st = g.get("settings") or {}
    try:
        n = int(g.get("total_rosters") or 0)
    except (TypeError, ValueError):
        return False
    rp = set(g.get("roster_positions") or [])
    if rp & IDP:
        return False                          # IDP leagues roster a different player pool
    return (g.get("status") in statuses and str(g.get("season")) == str(season)
            and not int(st.get("best_ball") or 0) and 8 <= n <= 16)


# ---------------------------------------------------------------- state
def load_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, separators=(",", ":"), ensure_ascii=False)
    os.replace(tmp, path)


# ---------------------------------------------------------------- 1. build the league sample
def discover(api, state, a, sport, season, rng):
    sample = state["sample"]
    statuses = set(a.status.split(","))
    seeds = load_json(os.path.join(a.data_dir, "league_rates_seeds.json"), {}).get(sport, {})
    users = list(seeds.get("usernames", [])) + list(a.seed_user or []) + [
        u for u in os.environ.get("SLEEPER_USERNAMES", "").split(",") if u.strip()]
    lids = [str(x) for x in seeds.get("league_ids", [])] + list(a.seed_league or [])
    frontier, seen_users = [], set()

    def add(g, front=True):
        if g["league_id"] in sample or not league_ok(g, season, statuses):
            return False
        sample[g["league_id"]] = meta_of(sport, g)
        if front:
            frontier.append(g["league_id"])
        return True

    def pmap(fn, items):
        def w(x):
            try:
                return fn(x)
            except Budget:
                return Budget
        with ThreadPoolExecutor(WORKERS) as ex:
            res = list(ex.map(w, items))
        if any(r is Budget for r in res):
            raise Budget()
        return res

    try:
        for u in users:
            row = api.get(f"/user/{u.strip()}")
            if row and row.get("user_id"):
                seen_users.add(row["user_id"])
                mine = [g for g in api.get(f"/user/{row['user_id']}/leagues/{sport}/{season}") or [] if league_ok(g, season, statuses)]
                rng.shuffle(mine)
                for g in mine[:40]:                 # seeds count too, but one big account cannot fill the sample
                    if len(sample) < a.target:
                        add(g)
            else:
                log(f"  seed username not found on Sleeper: {u}")
        for g in pmap(lambda i: api.get(f"/league/{i}"), lids):
            if g and g.get("league_id"):
                add(g)
        if len(sample) >= a.target:
            return
        if not frontier:
            frontier = list(sample)
        rng.shuffle(frontier)
        wave_n = 0
        while len(sample) < a.target and frontier:
            wave, frontier = frontier[:60], frontier[60:]
            wave_n += 1
            members = pmap(lambda i: api.get(f"/league/{i}/users"), wave)
            uids = []
            for m in members:
                for u in m or []:
                    uid = u.get("user_id")
                    if uid and uid not in seen_users:
                        seen_users.add(uid)
                        uids.append(uid)
            rng.shuffle(uids)
            before = len(sample)
            for ls in pmap(lambda uid: api.get(f"/user/{uid}/leagues/{sport}/{season}"), uids):
                ok = [g for g in (ls or []) if g["league_id"] not in sample and league_ok(g, season, statuses)]
                rng.shuffle(ok)
                for g in ok[:a.per_user]:        # a user in 400 look-alike leagues adds only a few
                    if len(sample) >= a.target:
                        break
                    add(g)
            log(f"  wave {wave_n}: {len(uids)} new users -> +{len(sample) - before} leagues ({len(sample)} total, {api.calls} calls)")
    except Budget:
        log("  discovery stopped: call/time budget used")


# ---------------------------------------------------------------- player info + draft cost
def espn_adp(sport, players, season):
    """Sleeper player id -> draft cost (ADP, or preseason rank when ESPN has no ADP). Failure -> {}."""
    game, sort, n = ("ffl", "PPR", 450) if sport == "nfl" else ("fba", "STANDARD", 400)
    f = {"players": {"limit": n, "sortDraftRanks": {"sortPriority": 100, "sortAsc": True, "value": sort},
                     "filterStatsForTopScoringPeriodIds": {"value": 1, "additionalValue": [f"00{season}"]}}}
    url = f"https://lm-api-reads.fantasy.espn.com/apis/v3/games/{game}/seasons/{season}/segments/0/leaguedefaults/3"
    try:
        r = requests.get(url, params={"view": "kona_player_info"}, headers={**H, "X-Fantasy-Filter": json.dumps(f)}, timeout=90)
        r.raise_for_status()
        espn = [p["player"] for p in r.json().get("players", [])]
    except Exception as e:  # noqa: BLE001
        log("  ESPN draft cost unavailable:", e)
        return {}
    by_espn, by_name = {}, collections.defaultdict(list)
    for pid, p in players.items():
        if p.get("espn_id"):
            by_espn[str(p["espn_id"])] = pid
        if p.get("team") and (sport == "nba" or p.get("status") in ("Active", "Injured Reserve", "Inactive", "Questionable", None)):
            by_name[(norm(p.get("full_name") or ""), p.get("position"))].append(pid)
    POS = {1: "QB", 2: "RB", 3: "WR", 4: "TE", 5: "K"}
    out = {}
    for e in espn:
        own = e.get("ownership") or {}
        adp = own.get("averageDraftPosition")
        rank = ((e.get("draftRanksByRankType") or {}).get(sort) or {}).get("rank")
        cost = adp if (adp and adp > 0 and not (sport == "nba" and adp >= 139.9)) else rank
        if not cost:
            continue
        pid = by_espn.get(str(e.get("id")))
        if not pid:
            c = by_name.get((norm(e.get("fullName", "")), POS.get(e.get("defaultPositionId")) if sport == "nfl" else None), [])
            if sport == "nba" and not c:
                c = [k for (nm, _), v in by_name.items() if nm == norm(e.get("fullName", "")) for k in v]
            if c:
                pid = min(c, key=lambda k: players[k].get("search_rank") or 9e9)
        if pid:
            out[pid] = float(cost)
    log(f"  draft cost for {len(out)} of {len(espn)} ESPN players")
    return out


def load_prod(path, info):
    """Player id -> (profit, value, finish) by joining the Best Values data to the Sleeper players by name."""
    d = load_json(path, {}).get("prod")
    if not d:
        return {}
    f = d["fields"]
    by = collections.defaultdict(list)
    for r in d["rows"]:
        by[norm(r[f.index("n")])].append(r)
    out = {}
    for pid, (nm, pos, _t) in info.items():
        c = by.get(norm(nm))
        if c:
            r = next((x for x in c if x[f.index("pos")].split("/")[0] == pos), c[0])
            pr, v, fin = r[f.index("profit")], r[f.index("val")], r[f.index("fin")]
            if None not in (pr, v, fin):
                out[pid] = (round(pr, 1), round(v, 1), fin)   # rounded here so the page and this script score the same numbers
    return out


def round_of(cost):
    if not cost:
        return MAX_ROUND
    return min(MAX_ROUND, max(1, int(math.ceil(cost / 12.0))))


# ---------------------------------------------------------------- 2. rosters -> top-2 counts
def rosters_pass(api, state):
    sample = state["sample"]
    cells = {}
    done = skipped = 0

    def work(lid):
        try:
            return lid, api.get(f"/league/{lid}/rosters")
        except Budget:
            return lid, Budget

    with ThreadPoolExecutor(WORKERS) as ex:
        results = list(ex.map(work, list(sample)))
    for lid, ros in results:
        if ros is Budget:
            skipped += 1
            continue
        m = sample[lid]
        if not ros:
            m["x"] = m.get("x", 0) + 1       # vanished or empty: drop after 3 misses in a row
            skipped += 1
            continue
        m["x"] = 0
        rows = []
        for r in ros:
            s = r.get("settings") or {}
            gp = (s.get("wins") or 0) + (s.get("losses") or 0) + (s.get("ties") or 0)
            rows.append(((s.get("wins") or 0) + 0.5 * (s.get("ties") or 0),
                         (s.get("fpts") or 0) + (s.get("fpts_decimal") or 0) / 100.0, gp, set(r.get("players") or [])))
        if len(rows) < 8 or max(r[2] for r in rows) < 1:
            skipped += 1                       # nothing played yet: no standings to rank
            continue
        rows.sort(key=lambda r: (-r[0], -r[1]))
        z, po = m["z"], m["po"]
        c = cells.setdefault(m["c"], {"L": 0, "P": {}})
        c["L"] += 1
        for i, r in enumerate(rows):
            for pid in r[3]:
                v = c["P"].setdefault(pid, [0, 0, 0.0, 0, 0.0])
                v[0] += 1
                v[1] += i < 2
                v[2] += 2.0 / z
                v[3] += i < po
                v[4] += po / z
        done += 1
    for lid in [k for k, m in sample.items() if m.get("x", 0) >= 3]:
        del sample[lid]
    log(f"  rosters: {done} leagues ranked, {skipped} skipped")
    return cells


# ---------------------------------------------------------------- 3. weekly matchups -> wins added
def fetch_week(api, lid, w):
    """[(starters [(id, share of team points)], result, roster id)] for one finished week. None if the call failed."""
    m = api.get(f"/league/{lid}/matchups/{w}")
    if m is None:
        return None
    by = collections.defaultdict(list)
    for x in m:
        if x.get("matchup_id") is not None:
            by[x["matchup_id"]].append(x)
    out = []
    for g in by.values():
        if len(g) != 2:
            continue
        a, b = g
        pa, pb = a.get("points") or 0, b.get("points") or 0
        if pa == 0 and pb == 0:
            continue                            # not played
        ra = 1.0 if pa > pb else 0.5 if pa == pb else 0.0
        for x, res in ((a, ra), (b, 1.0 - ra)):
            ids = [p for p in (x.get("starters") or []) if p and p != "0"]
            if not ids:
                continue                        # empty lineup: nobody to credit
            pts = x.get("players_points") or {}
            raw = [max(0.0, pts.get(p) or 0.0) for p in ids]
            tot = sum(raw)
            share = [r / tot for r in raw] if tot > 0 else [1.0 / len(ids)] * len(ids)
            out.append((list(zip(ids, share)), res, x.get("roster_id")))
    return out


def regular_worker(api, lid, m, last):
    got = []
    try:
        for w in range(m["dn"] + 1, last + 1):
            rows = fetch_week(api, lid, w)
            if rows is None:
                break
            got.append((w, rows))
    except Budget:
        pass
    except Exception as e:  # noqa: BLE001 - one odd league must not sink the run
        log(f"  league {lid} skipped: {type(e).__name__}: {e}")
    return lid, got


def round_weeks(m, rounds):
    """{round: [weeks]} from the league's first playoff week and round type (1 = 2-week final, 2 = all 2-week)."""
    out, w = {}, m["ps"]
    for r in range(1, rounds + 1):
        n = 2 if (m["rt"] == 2 or (m["rt"] == 1 and r == rounds)) else 1
        out[r] = list(range(w, w + n))
        w += n
    return out


def playoff_worker(api, lid, m, done_through):
    """Fetch newly finished playoff rounds. Returns (wa rows, finished?, champion roster id, teams)."""
    try:
        br = api.get(f"/league/{lid}/winners_bracket")
    except Budget:
        return lid, [], None
    if not br:
        return lid, [], None
    rounds = max(x["r"] for x in br)
    wk = round_weeks(m, rounds)
    new = []
    try:
        for r in range(1, rounds + 1):
            ms = [x for x in br if x["r"] == r]
            if r in m["pr"] or any(x.get("w") is None for x in ms) or wk[r][-1] > done_through:
                continue
            weeks = {w: fetch_week(api, lid, w) for w in wk[r]}
            if any(v is None for v in weeks.values()):
                break
            nw = len(weeks)
            teams = {}
            for x in ms:
                if x.get("p") not in (None, 1):       # 3rd / 5th place games are not part of the title run
                    continue
                for t in (x.get("t1"), x.get("t2")):
                    if isinstance(t, int):
                        teams[t] = 1.0 if t == x["w"] else 0.0
            ent = []
            for w, rows in weeks.items():
                for starters, _res, rid in rows:
                    if rid in teams:
                        ent.append((rid, starters, teams[rid], nw))
            new.append((r, ent))
    except Budget:
        pass
    except Exception as e:  # noqa: BLE001
        log(f"  league {lid} playoffs skipped: {type(e).__name__}: {e}")
        return lid, [], None
    champ = next((x["w"] for x in br if x.get("p") == 1 and x.get("w") is not None), None)
    return lid, new, champ


def pending_leagues(state, week_done):
    """Leagues whose finished regular-season weeks have not all been read yet."""
    return sum(1 for m in state["sample"].values()
               if m["dn"] < min(week_done, (m["ps"] - 1) if m["ps"] > 0 else 18))


def matchups_pass(api, state, week_done, a):
    sample, acc, champ = state["sample"], state["acc"], state["champ"]
    if a.no_matchups:
        return
    jobs = []
    for lid, m in sample.items():
        last = min(week_done, (m["ps"] - 1) if m["ps"] > 0 else 18)
        if last > m["dn"]:
            jobs.append((m["dn"], lid, last))
    jobs.sort()
    log(f"  weekly matchups: {len(jobs)} leagues have new regular-season weeks")
    with ThreadPoolExecutor(WORKERS) as ex:
        results = list(ex.map(lambda j: regular_worker(api, j[1], sample[j[1]], j[2]), jobs))
    n_weeks = 0
    for lid, got in results:
        m = sample[lid]
        cell = acc.setdefault(m["c"], {})
        for w, rows in got:
            for starters, res, _rid in rows:
                for pid, sh in starters:
                    v = cell.setdefault(pid, [0.0] * 6)
                    v[0] += sh
                    v[1] += sh * (res - 0.5)
                    v[2] += sh * sh
            m["dn"] = w
            n_weeks += 1
    log(f"  regular season: {n_weeks} league-weeks added")
    # fantasy playoffs
    pjobs = [lid for lid, m in sample.items() if m["ps"] > 0 and week_done >= m["ps"] and not m["ch"]]
    if not pjobs:
        return
    log(f"  fantasy playoffs: checking {len(pjobs)} leagues")
    with ThreadPoolExecutor(WORKERS) as ex:
        results = list(ex.map(lambda i: playoff_worker(api, i, sample[i], week_done), pjobs))
    fin = 0
    for lid, new, champ_id in results:
        m = sample[lid]
        cell = acc.setdefault(m["c"], {})
        for r, ent in new:
            for rid, starters, res, nw in ent:
                m["pt"].setdefault(str(rid), [])
                for pid, sh in starters:
                    v = cell.setdefault(pid, [0.0] * 6)
                    v[3] += sh / nw
                    v[4] += sh * (res - 0.5) / nw
                    v[5] += (sh / nw) ** 2
                    if pid not in m["pt"][str(rid)]:
                        m["pt"][str(rid)].append(pid)
            m["pr"].append(r)
        # championship tally once the title game is final and every round has been counted
        if champ_id is not None and m["pt"] and str(champ_id) in m["pt"]:
            k = len(m["pt"])
            for rid, pids in m["pt"].items():
                for key in ("all", m["c"].split("|")[0]):
                    d = champ.setdefault(key, {})
                    for pid in pids:
                        v = d.setdefault(pid, [0, 0, 0.0])
                        v[0] += 1
                        v[1] += int(rid == str(champ_id))
                        v[2] += 1.0 / k
            champ["_n"] = champ.get("_n", 0) + 1
            m["ch"], m["pt"] = 1, {}
            fin += 1
    log(f"  fantasy playoffs: {fin} leagues have a champion")


# ---------------------------------------------------------------- the numbers
def combine(cells, acc, keys):
    """Add up the chosen cells: (leagues, {pid: [n, top2, exp, po, exp_po, then wins added as reg S, WA, Q and playoff S, WA, Q]}).
    S = his share of team points summed over starts, WA = share x (result - 0.5), Q = share squared (for the error bar)."""
    L, P = 0, {}
    for k in keys:
        L += cells.get(k, {}).get("L", 0)
        for pid, v in cells.get(k, {}).get("P", {}).items():
            t = P.setdefault(pid, [0] * 11)
            for i in range(5):
                t[i] += v[i]
        for pid, v in acc.get(k, {}).items():
            t = P.setdefault(pid, [0] * 11)
            for i in range(6):
                t[5 + i] += v[i]
    return L, P


def compute(L, P, rd, K=PO_WEIGHT, prod=None, fin_cut=36):
    """Per player metrics. `rd` maps player id -> draft round (1-16). Mirrors winners.js exactly.
    `prod` maps player id -> (profit, value, finish): this season's production against his draft cost, from the Best Values data."""
    bk = collections.defaultdict(lambda: [0.0] * 5)      # n, top2, playoff, share weight S, wins added
    for pid, v in P.items():
        b = bk[rd.get(pid, MAX_ROUND)]
        b[0] += v[0]
        b[1] += v[1]
        b[2] += v[3]
        b[3] += v[5] + K * v[8]
        b[4] += v[6] + K * v[9]
    rows = []
    for pid, v in P.items():
        n, t2, ex, po, pex, rS, rWA, rQ, pS, pWA, pQ = v
        if n <= 0:
            continue
        r = rd.get(pid, MAX_ROUND)
        b = bk[r]
        rb = b[1] / b[0] if b[0] else 0
        pb = b[2] / b[0] if b[0] else 0
        row = {"pid": pid, "rd": r, "n": n, "t2": t2, "po": po,
               "pct": 100.0 * t2 / (2 * L) if L else None,           # (a) share of all top-2 teams
               "share": t2 / n, "base": ex / n,                      # (b) share of his teams in 1st/2nd vs 2/size
               "lift": (t2 / n) / (ex / n) if ex else None,
               "rb": rb, "lift_rd": (t2 / n) / rb if rb else None}
        row["z_rd"] = (t2 - n * rb) / math.sqrt(n * rb * (1 - rb)) if 0 < rb < 1 else None
        row["z_po"] = (po - n * pb) / math.sqrt(n * pb * (1 - pb)) if 0 < pb < 1 else None
        S, Q = rS + K * pS, rQ + K * K * pQ
        if S > 0 and Q > 0 and b[3] > 0:
            wa, peer = rWA + K * pWA, b[4] / b[3]       # peer = what a round-mate's share of a result is worth
            row["wa"], row["wa_n"], row["wa_peer"] = wa, wa / n, peer * S / n
            row["z_wa"] = (wa - peer * S) / (0.5 * math.sqrt(Q))
        else:
            row["wa"] = row["wa_n"] = row["wa_peer"] = row["z_wa"] = None
        rows.append(row)
    # Teams in one league are not independent, so the raw z-scores run wider than 1. Put each component on a common
    # scale (centre and spread among the ranked players) before blending, so no single component can dominate.
    thr = min(MIN_N, max(10, round(0.06 * L)))
    pool = [r for r in rows if r["n"] >= thr]

    def scale_of(vals):
        v = [x for x in vals if x is not None]
        m = sum(v) / len(v) if v else 0.0
        sd = math.sqrt(sum((x - m) ** 2 for x in v) / len(v)) if len(v) > 1 else 0.0
        return m, (sd if sd > 0 else 1.0)

    for r in rows:
        pr = (prod or {}).get(r["pid"])
        r["profit"], r["val"], r["fin"] = (pr if pr else (None, None, None))
    scale = {k: scale_of([r[k] for r in pool]) for k in ("z_rd", "z_po", "z_wa", "profit", "val")}
    std = lambda r, k: (r[k] - scale[k][0]) / scale[k][1]
    for r in rows:
        parts = [(w_, std(r, k)) for w_, k in ((0.5, "z_rd"), (0.25, "z_po"), (0.25, "z_wa")) if r[k] is not None]
        r["s_team"] = sum(w_ * z for w_, z in parts) / sum(w_ for w_, _ in parts) if parts else None
        # League Winner score = equal thirds: top-2 rate (with playoffs and wins added), production vs ADP, points value
        thirds = [r["s_team"]] + ([std(r, "profit"), std(r, "val")] if r["profit"] is not None else [])
        thirds = [x for x in thirds if x is not None]
        # with production data in hand, a player who has none (undrafted and not producing) has not passed the test
        r["score"] = sum(thirds) / len(thirds) if thirds and (r["profit"] is not None or not prod) else None
        # the badge needs all three tests
        r["t_top2"] = bool(r["n"] >= thr and r["z_rd"] is not None and r["z_rd"] >= 3 and (r["lift_rd"] or 0) >= 1.2)
        r["t_adp"] = bool(r["profit"] is not None and r["profit"] > 0)
        r["t_pts"] = bool(r["fin"] is not None and r["fin"] <= fin_cut)
        r["winner"] = r["t_top2"] and r["t_adp"] and r["t_pts"]
    return rows


def snap_types(cells, min_n=8):
    """Compact per-type totals for the weekly history: {type: {pid: [n, top2, expected]}} plus league counts."""
    out, lc = {}, {}
    for key in ("all", "R", "K", "D"):
        ks = [k for k in cells if key == "all" or k.split("|")[0] == key]
        L, P = combine(cells, {}, ks)
        lc[key] = L
        out[key] = {pid: [v[0], v[1], round(v[2], 2)] for pid, v in P.items() if v[0] >= min_n}
    return {"L": lc, "p": out}


# ---------------------------------------------------------------- reporting
def top(rows, key, n=20, need=MIN_N, desc=True):
    ok = [r for r in rows if r.get(key) is not None and r["n"] >= need]
    return sorted(ok, key=lambda r: -r[key] if desc else r[key])[:n]


def print_tops(rows, info, L):
    def line(i, r, cols):
        p = info.get(r["pid"], ["?", "", ""])
        return f"{i:>2}. {p[0][:22]:<22} {p[1]:<3} {p[2] or '':<4} Rd{r['rd']:<2} " + "  ".join(c(r) for c in cols)
    sets = [
        ("(a) % of all top-2 teams that roster him", "pct", [lambda r: f"{r['pct']:5.1f}% of top-2", lambda r: f"n={r['n']}"], 0),
        ("(b) share of HIS teams that finished 1st/2nd, vs 2/size baseline", "lift",
         [lambda r: f"{100*r['share']:5.1f}% vs {100*r['base']:4.1f}% base", lambda r: f"x{r['lift']:.2f}", lambda r: f"n={r['n']}"], MIN_N),
        ("(b') same, vs players drafted in the same round", "z_rd",
         [lambda r: f"{100*r['share']:5.1f}% vs {100*r['rb']:4.1f}% rd", lambda r: f"x{r['lift_rd']:.2f} z={r['z_rd']:.1f}", lambda r: f"n={r['n']}"], MIN_N),
        ("(c) weekly wins added per league (playoff weeks x%g)" % PO_WEIGHT, "z_wa",
         [lambda r: f"{r['wa_n']:+.2f} wins/league vs {r['wa_peer']:+.2f} for round peers", lambda r: f"z={r['z_wa']:.1f}", lambda r: f"n={r['n']}"], MIN_N),
        ("League Winner score (WINNER = clears all three tests)", "score",
         [lambda r: f"score {r['score']:.2f}", lambda r: f"top2 z={r['z_rd']:.1f}" if r['z_rd'] is not None else "",
          lambda r: (f"vs ADP {r['profit']:+.0f}, finish #{r['fin']}" if r['profit'] is not None else "no production data"),
          lambda r: "WINNER" if r["winner"] else "tests " + "".join(k for k, ok in (("T", r["t_top2"]), ("A", r["t_adp"]), ("P", r["t_pts"])) if ok)], MIN_N),
    ]
    need = min(MIN_N, max(10, round(0.06 * L)))
    sets = [(t, k, c, need if n else 0) for t, k, c, n in sets]
    log(f"\nSample: {L} leagues ({2*L} top-2 slots). Ranked players need n >= {need} rostering teams.")
    for title, key, cols, need in sets:
        log(f"\n=== Top 20 by {title}")
        for i, r in enumerate(top(rows, key, 20, need), 1):
            log(line(i, r, cols))


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--sport", choices=["nfl", "nba"], default="nfl")
    ap.add_argument("--data-dir", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data"))
    ap.add_argument("--target", type=int, default=1700, help="leagues to aim for (extra headroom over 1,500 for drop-outs)")
    ap.add_argument("--per-user", type=int, default=6, help="most leagues one user can add while branching out")
    ap.add_argument("--status", default="in_season", help="league statuses to keep (comma list)")
    ap.add_argument("--season", help="override the season (testing against a finished season)")
    ap.add_argument("--week", type=int, help="override the current week (testing)")
    ap.add_argument("--per-min", type=int, default=800, help="API pace; Sleeper's limit is 1,000/min")
    ap.add_argument("--max-calls", type=int, default=16000)
    ap.add_argument("--max-minutes", type=float, default=14)
    ap.add_argument("--seed-user", action="append")
    ap.add_argument("--seed-league", action="append")
    ap.add_argument("--no-matchups", action="store_true")
    ap.add_argument("--no-adp", action="store_true")
    ap.add_argument("--no-history", action="store_true")
    ap.add_argument("--report", action="store_true", help="print the top 20 for each number")
    ap.add_argument("--rng", type=int, default=7)
    a = ap.parse_args()
    sport, rng = a.sport, random.Random(a.rng)
    os.makedirs(a.data_dir, exist_ok=True)
    api = Sleeper(a.per_min, a.max_calls, time.time() + 60 * a.max_minutes)
    t0 = time.time()

    try:
        sst = api.get(f"/state/{sport}") or {}
    except Budget:
        sst = {}
    season = str(a.season or sst.get("league_season") or sst.get("season") or "")
    week = a.week or int(sst.get("week") or 0)
    if not season:
        log("Sleeper did not return the season; leaving the files as they are.")
        return 0
    in_play = sst.get("season_type") in ("regular", "post") or a.season
    log(f"{sport.upper()} {season}, week {week}, season type {sst.get('season_type')}")
    if not in_play:
        log("Not in season: leaving the files as they are.")
        return 0
    week_done = 99 if (a.season and a.week is None) else week - 1       # finished weeks only

    sp = os.path.join(a.data_dir, f"league_rates_state_{sport}.json")
    state = load_json(sp, {})
    if state.get("season") != season:
        state = {"season": season, "sample": {}, "acc": {}, "champ": {}}
    state.setdefault("champ", {})
    state.setdefault("acc", {})

    log("Building the league sample…")
    discover(api, state, a, sport, season, rng)
    if not state["sample"]:
        log("No leagues in the sample. Add your Sleeper username or some public league ids to "
            "data/league_rates_seeds.json (or set SLEEPER_USERNAMES) and run again.")
        return 0

    save_json(sp, state)                      # keep the sample even if a later step fails
    pf = os.path.join("/tmp", f"sleeper_players_{sport}.json")
    players = load_json(pf, None) if os.environ.get("CACHE_PLAYERS") else None
    if not players:
        try:
            players = api.get(f"/players/{sport}") or {}
        except Budget:
            players = {}
        if players and os.environ.get("CACHE_PLAYERS"):
            save_json(pf, players)
    info = {}
    for pid, p in players.items():
        nm = p.get("full_name") or " ".join(x for x in (p.get("first_name"), p.get("last_name")) if x)
        if nm:
            info[pid] = [nm, p.get("position") or "", p.get("team") or ""]
    cost = {} if a.no_adp else espn_adp(sport, players, season if not a.season else sst.get("league_season") or season)

    log("Reading rosters…")
    cells = rosters_pass(api, state)
    log("Reading weekly matchups…")
    try:
        matchups_pass(api, state, week_done, a)
    except Exception as e:  # noqa: BLE001 - publish what we have; the next run picks up where this one stopped
        import traceback
        traceback.print_exc()
        log("  matchups stopped early:", e)
    log(f"  {api.calls} Sleeper calls, {time.time() - t0:.0f}s, errors: {dict(api.err) or 'none'}")

    # ---- the numbers
    rd = {pid: round_of(c) for pid, c in cost.items()}
    allkeys = sorted(set(cells) | set(state["acc"]))
    L, P = combine(cells, state["acc"], allkeys)
    now = dt.datetime.now(CT)
    by_type = collections.Counter()
    for k, c in cells.items():
        by_type[k.split("|")[0]] += c["L"]
    pl = {}
    for pid in P:
        tot_n = sum(cells.get(k, {}).get("P", {}).get(pid, ZERO)[0] for k in allkeys)
        has_wa = any(state["acc"].get(k, {}).get(pid) for k in allkeys)
        if tot_n < 5 and not has_wa:
            continue
        per = {}
        for k in allkeys:
            v = list(cells.get(k, {}).get("P", {}).get(pid, ZERO)) + list(state["acc"].get(k, {}).get(pid, [0.0] * 6))
            if any(v):
                per[k] = [v[0], v[1], round(v[2], 3), v[3], round(v[4], 3)] + [round(x, 3) for x in v[5:]]
        i = info.get(pid, ["", "", ""])
        if i[0] and (OFFENSE[sport] is None or i[1] in OFFENSE[sport]):
            pl[pid] = [i[0], i[1], i[2], rd.get(pid, MAX_ROUND), cost.get(pid), per]
    # the same player set the page will see, so Python and the page compute identical baselines
    prod = load_prod(os.path.join(a.data_dir, f"winners_{sport}.json"), info)
    rows = compute(L, {pid: P[pid] for pid in pl}, rd, prod=prod, fin_cut=FIN_CUT[sport])
    ch = {k: {pid: [v[0], v[1], round(v[2], 3)] for pid, v in d.items() if v[0] >= 5} for k, d in state["champ"].items() if k != "_n"}
    out = {"sport": sport, "season": season, "week": week, "updated": now.isoformat(timespec="seconds"),
           "po_weight": PO_WEIGHT, "min_n": MIN_N, "fin_cut": FIN_CUT[sport], "dims": DIMS[sport],
           "leagues": {"total": sum(by_type.values()), **by_type},
           "cells": {k: c["L"] for k, c in cells.items()},
           "weeks_covered": sorted({m["dn"] for m in state["sample"].values()})[-1:] or [0],
           "champ": {"leagues": state["champ"].get("_n", 0), "p": ch} if state["champ"].get("_n") else None,
           "sources": "Sleeper public API (leagues, rosters, matchups, brackets); ESPN fantasy (draft cost used for round matching)",
           "prod": {pid: list(pr) for pid, pr in prod.items() if pid in pl},
           "pl": pl}

    # ---- history: one dated snapshot per week, a frozen "entering playoffs" snapshot, championship rates
    if not a.no_history and cells:
        hp = os.path.join(a.data_dir, "league_rates_history.json")
        hist = load_json(hp, {})
        h = hist.setdefault(sport, {}).setdefault(season, {"weeks": {}})
        snap = dict(snap_types(cells), date=now.date().isoformat(), week=week)
        ps_all = [m["ps"] for m in state["sample"].values() if m["ps"] > 0]
        modal_ps = collections.Counter(ps_all).most_common(1)[0][0] if ps_all else 0
        if modal_ps and modal_ps <= week <= modal_ps + 1 and "entering_playoffs" not in h:
            h["entering_playoffs"] = dict(snap, note="Standings and rosters on the first day of the fantasy playoffs")
            log("  froze the entering-playoffs snapshot")
        if not modal_ps or week < modal_ps:
            h["weeks"][str(week)] = snap
        if out["champ"]:
            h["championship"] = {"leagues": out["champ"]["leagues"], "date": now.date().isoformat(), "p": out["champ"]["p"]}
        hist["names"] = dict(hist.get("names", {}), **{pid: info[pid] for pid in pl if pid in info})
        save_json(hp, hist)

    save_json(os.path.join(a.data_dir, f"league_rates_{sport}.json"), out)
    save_json(sp, state)
    size = os.path.getsize(os.path.join(a.data_dir, f"league_rates_{sport}.json")) / 1024
    log(f"Wrote league_rates_{sport}.json ({size:.0f} KB): {L} leagues, {len(pl)} players. Sample holds {len(state['sample'])} leagues.")
    if a.report:
        print_tops(rows, info, L)
    left = 0 if a.no_matchups else pending_leagues(state, week_done)
    if left:
        log(f"{left} leagues still have weeks to read; exiting with code 10 so the workflow runs this again.")
        return 10
    return 0


if __name__ == "__main__":
    sys.exit(main())
