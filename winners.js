/* Courtside HQ — League Winners tab (shared by the NBA, NFL and MLB pages).
   Two views:
     League Winners - players on the teams that finish 1st/2nd (data/league_rates_<sport>.json, written nightly by
                      scripts/refresh_league_rates.py from a sample of public Sleeper leagues), plus a weekly trend
                      (data/league_rates_history.json) and, after the fantasy playoffs, championship rates.
     Best Values    - production minus draft cost (data/winners_<sport>.json, scripts/refresh_winners.py). */
(function () {
  "use strict";
  const CACHE = {};
  const STATE = {};
  const e = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (x, f) => {
    if (x == null || x === '' || isNaN(x)) return '–';
    x = +x;
    if (f === '+1') return (x > 0 ? '+' : '') + x.toFixed(1);
    if (f === '1') return x.toFixed(1);
    if (f === '2') return x.toFixed(2);
    return Math.round(x).toString();
  };
  const css = `
  .lw-bars{display:flex;flex-direction:column;gap:7px;margin:6px 0 2px}
  .lw-bar{display:grid;grid-template-columns:minmax(92px,150px) minmax(80px,1fr) auto;align-items:center;gap:10px;font-size:12.5px}
  .lw-bar .tr{background:#eef1f5;border-radius:5px;height:16px;position:relative;overflow:hidden}
  .lw-bar .fl{background:var(--acc);height:100%;border-radius:5px}
  .lw-bar .n{color:var(--mute);font-size:12px}
  .lw-sum{margin:6px 0 4px 0;padding-left:18px}
  .lw-sum li{margin:3px 0}
  .lw-ck{display:inline-block;width:18px;text-align:center;font-weight:700}
  .lw-ck.y{color:var(--good)} .lw-ck.n{color:#c5cad3} .lw-ck.w{color:var(--warn)}
  .lw-legend{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:8px;margin:4px 0 12px}
  .lw-legend div{background:#f7f8fa;border:1px solid var(--line);border-radius:8px;padding:8px 10px;font-size:12.5px}
  .lw-legend b{display:block;margin-bottom:2px}
  .lw-tag{display:inline-block;font-size:10.5px;font-weight:600;border-radius:4px;padding:1px 5px;margin-left:5px;background:#eef1f5;color:#3b4250}
  td.lw-up{color:var(--good);font-weight:700} td.lw-dn{color:var(--bad);font-weight:700}
  .lw-spark{vertical-align:middle}
  .lw-badge{display:inline-block;font-size:10.5px;font-weight:700;border-radius:4px;padding:1px 5px;margin-left:5px;background:#e3f4e8;color:#1d6b3a}
  .lw-def{margin:4px 0 0 0;padding-left:18px;font-size:12.5px} .lw-def li{margin:3px 0}
  .lw-sub{display:block;font-size:11px;color:var(--mute);font-weight:400}
  @media(max-width:1100px){.lw-grid{grid-template-columns:1fr!important}} .lw-grid>div{min-width:0}`;
  function addCss() {
    if (document.getElementById('lw-css')) return;
    const s = document.createElement('style'); s.id = 'lw-css'; s.textContent = css; document.head.appendChild(s);
  }

  function cell(c, r) {
    let v = r[c.k], f = c.fmt;
    if (r.kind === 'P' && c.k === 'xgap') f = '2';
    if (c.k === 'pos' || f == null) return `<td class="l">${e(v == null ? '' : v)}</td>`;
    if (c.k === 'profit') return `<td class="${v > 0 ? 'lw-up' : 'lw-dn'}">${v > 0 ? '+' : ''}${fmt(v, f)}</td>`;
    if (c.k === 'cost' && v == null) return `<td title="Not drafted">UD</td>`;
    return `<td>${fmt(v, f)}</td>`;
  }
  const rp = n => { if (n == null) return '–'; n = Math.max(1, Math.round(n)); if (n > 240) return 'Late / undrafted'; return `Rd ${Math.floor((n - 1) / 12) + 1}.${String((n - 1) % 12 + 1).padStart(2, '0')}`; };
  const head = cols => cols.map(c => `<th class="${c.k === 'pos' ? 'l' : ''}" title="${e(c.tip || '')}">${e(c.label)}</th>`).join('');
  const OWNER = {};
  const ownCell = r => {
    const o = r._own;
    if (!o) return '<td class="l"><span class="meta" style="margin:0">–</span></td>';
    const cls = o.s === 'mine' ? 't-me' : o.s === 'team' ? 't-own' : o.s === 'fa' ? 't-buy' : '';
    return `<td class="l"><span class="lw-tag ${cls}" style="margin:0" title="${e(o.label)}">${e(o.label.length > 18 ? o.label.slice(0, 17) + '…' : o.label)}</span></td>`;
  };
  const ownOk = (r, f) => !f || f === 'all' || !r._own ? true
    : f === 'avail' ? (r._own.s === 'fa' || r._own.s === 'unk')
    : f === 'mine' ? r._own.s === 'mine' : r._own.s === 'team';
  const ownNote = (sport) => {
    const fn = OWNER[sport];
    if (!fn) return '';
    const probe = fn.status ? fn.status() : null;
    if (!probe || !probe.loaded) return `<div class="note" style="margin:8px 0 12px">Load your league's rosters in <b>League Setup</b> to see who owns each player and filter to free agents.</div>`;
    return `<div class="meta" style="margin:0 0 10px">Ownership from <b>${e(probe.league)}</b>${probe.full ? '' : ' · not every team\'s roster is loaded, so "Not on loaded rosters" may still be owned'}.</div>`;
  };
  const nameCell = r => `<td class="l"><b>${e(r.n)}</b><span class="meta">${e(r.t || '')}</span></td>`;

  function anatomy(d) {
    const a = d.anatomy, maxPct = Math.max(1, ...a.bands.map(b => b.winPct));
    const bars = a.bands.map(b => `<div class="lw-bar"><div>${e(b.label)}</div><div class="tr"><div class="fl" style="width:${100 * b.winPct / maxPct}%"></div></div>
      <div><b>${b.winPct}%</b> <span class="n">(${b.winners}${b.hitRate != null ? ` · ${b.hitRate}% hit` : ''})</span></div></div>`).join('');
    const traits = (a.traits || []).length ? `<div class="tw" style="margin-top:12px"><table><thead><tr><th class="l">Trait</th><th>League winners</th><th>All drafted players</th></tr></thead><tbody>
      ${a.traits.map(t => `<tr><td class="l">${e(t.label)}</td><td><b>${fmt(t.winners, t.fmt === '0' ? '1' : t.fmt)}</b></td><td>${fmt(t.all, t.fmt === '0' ? '1' : t.fmt)}</td></tr>`).join('')}</tbody></table></div>` : '';
    const usage = a.usage ? `<div class="tw" style="margin-top:12px"><table><thead><tr><th class="l">Position</th><th class="l">Usage measure</th><th title="In the season they won leagues">League winners</th><th title="Same players, the season before">Winners, year before</th><th title="Players drafted in rounds 1-12">Drafted players</th></tr></thead><tbody>
      ${Object.entries(a.usage).map(([p, u]) => `<tr><td class="l"><b>${p}</b></td><td class="l">${e(u.label)}</td><td><b>${fmt(u.winners, '1')}</b></td><td>${fmt(u.winners_prev, '1')}</td><td>${fmt(u.drafted, '1')}</td></tr>`).join('')}</tbody></table></div>
      <p class="sub" style="margin-top:8px">League winners usually had a bigger role than the year before: the jump in usage is what the market misses.</p>` : '';
    return `<div class="card"><div class="sec-h"><h2>🏆 Anatomy of a league winner</h2><span class="meta">${e(a.span)} · ${a.n} league winners</span></div>
      <p class="sub">${e(d.intro)}</p>
      <ul class="lw-sum">${a.summary.map(s => `<li>${e(s)}</li>`).join('')}</ul>
      <div class="grid2 lw-grid" style="margin-top:12px"><div><h3>Where league winners were drafted</h3><p class="sub">Share of all league winners from each part of the draft. "Hit" is the share of players drafted there who became one.</p><div class="lw-bars">${bars}</div></div>
      <div>${traits}</div></div>${usage}</div>`;
  }

  function targets(d, sport, override) {
    const t = override || d.targets;
    if (!t || !t.rows) return '';
    const st = STATE[sport];
    const poss = [...new Set(t.rows.map(r => r.kind ? (r.kind === 'H' ? 'Hitters' : 'Pitchers') : r.pos.split('/')[0]))];
    const hasOwn = !!(OWNER[sport] && OWNER[sport].status && OWNER[sport].status().loaded);
    t.rows.forEach(r => { r._own = hasOwn ? OWNER[sport](r.n) : null; });
    const rows = t.rows.filter(r => (st.tpos === 'ALL' || (r.kind ? (r.kind === 'H' ? 'Hitters' : 'Pitchers') : r.pos.split('/')[0]) === st.tpos) && ownOk(r, hasOwn ? st.own : 'all'));
    const cols = d.cols.filter(c => c.k !== 'profit');
    const hasNxt = t.rows.some(r => r.nxt != null);
    return `<div class="card"><div class="sec-h"><h2>🎯 ${e(t.label)}</h2>
      <div class="bar" style="margin:0">${hasOwn ? `<label>Owner<select id="lw-own"><option value="all">Everyone</option><option value="avail" ${st.own === 'avail' ? 'selected' : ''}>Free agents</option><option value="mine" ${st.own === 'mine' ? 'selected' : ''}>On my team</option><option value="others" ${st.own === 'others' ? 'selected' : ''}>On other teams</option></select></label>` : ''}
      <label>Position<select id="lw-tpos">${['ALL', ...poss].map(p => `<option ${p === st.tpos ? 'selected' : ''}>${e(p)}</option>`).join('')}</select></label></div></div>
      <p class="sub">${e(t.intro || "This season's players scored against the traits past league winners shared. Every player here should still be cheap next year and shows at least three of the other traits.")}</p>
      ${ownNote(sport)}
      <div class="lw-legend">${t.checks.map(c => `<div${c.warn ? ' style="background:#fff8ec;border-color:#f3dcae"' : ''}><b>${c.warn ? '⚠ ' : ''}${e(c.label)}</b>${e(c.desc)}</div>`).join('')}</div>
      ${rows.length ? `<div class="tw"><table><thead><tr><th class="l">Player</th>${hasOwn ? '<th class="l">Owner</th>' : ''}${head(cols)}${hasNxt ? `<th title="Where he should go in next year's 12-team drafts (round.pick), estimated from this year's draft position and his finish. The market prices in a breakout, so the finish counts more.">Est. next-year pick</th>` : ''}${t.checks.map(c => `<th title="${e(c.desc)}">${e(c.label.split(' (')[0])}</th>`).join('')}</tr></thead><tbody>
        ${rows.map(r => `<tr>${nameCell(r)}${hasOwn ? ownCell(r) : ''}${cols.map(c => cell(c, r)).join('')}${hasNxt ? `<td title="About pick ${fmt(r.nxt, '0')}">${rp(r.nxt)}</td>` : ''}${t.checks.map(c => c.warn
          ? `<td style="text-align:center" title="${e(r.rbshare || '')}">${r.checks[c.k] ? '<span class="lw-ck w">⚠</span>' : (r.pos === 'RB' ? '<span class="lw-ck n">·</span>' : '')}</td>`
          : `<td style="text-align:center"><span class="lw-ck ${r.checks[c.k] ? 'y' : 'n'}">${r.checks[c.k] ? '✓' : '·'}</span></td>`).join('')}</tr>`).join('')}
      </tbody></table></div>` : `<div class="empty">${hasOwn && st.own !== 'all' ? 'No targets match this owner filter.' : 'No players match enough traits yet.'}</div>`}
      ${(t.excluded || []).length ? `<details style="margin-top:10px"><summary class="meta" style="cursor:pointer;margin:0">Big workloads not counted: fill-in roles (${t.excluded.length})</summary>
        <div class="list" style="margin-top:6px">${t.excluded.map(x => `<div class="it"><b>${e(x.n)}</b><span class="meta">${e(x.pos)} · ${e(x.t)}</span><div class="why">${e(x.why)}</div></div>`).join('')}</div></details>` : ''}</div>`;
  }

  function sells(d, sport) {
    const sl = d.dynasty && d.dynasty.sells;
    if (!sl) return '';
    const hasOwn = !!(OWNER[sport] && OWNER[sport].status && OWNER[sport].status().loaded);
    sl.rows.forEach(r => { r._own = hasOwn ? OWNER[sport](r.n) : null; });
    return `<div class="card"><div class="sec-h"><h2>📉 ${e(sl.label)}</h2></div><p class="sub">${e(sl.desc)}</p>
      ${sl.rows.length ? `<div class="tw"><table><thead><tr><th class="l">Player</th>${hasOwn ? '<th class="l">Owner</th>' : ''}<th class="l">Pos</th><th>Age</th><th title="This season's ADP">Cost</th><th title="Per-game value rank this season">Finish</th><th>MPG</th><th>Δ MPG</th></tr></thead><tbody>
        ${sl.rows.map(r => `<tr>${nameCell(r)}${hasOwn ? ownCell(r) : ''}<td class="l">${e(r.pos)}</td><td><b>${fmt(r.age, '1')}</b></td><td>${r.cost == null ? 'UD' : fmt(r.cost, '0')}</td><td>${fmt(r.fin, '0')}</td><td>${fmt(r.mpg, '1')}</td><td>${fmt(r.dmin, '+1')}</td></tr>`).join('')}
      </tbody></table></div>` : '<div class="empty">No productive 30+ players right now.</div>'}</div>`;
  }

  function formatBar(d, sport, fmtNow) {
    const fn = OWNER[sport];
    if (!d.dynasty || !fn || !fn.format) return '';
    const lg = fn.status ? fn.status().league : 'this league';
    return `<div class="card" style="padding:10px 14px"><div class="bar" style="margin:0;align-items:center">
      <label style="flex-direction:row;align-items:center;gap:8px">League format for <b style="color:var(--ink)">${e(lg)}</b>
      <select id="lw-fmt"><option value="redraft" ${fmtNow !== 'dynasty' ? 'selected' : ''}>Redraft</option><option value="dynasty" ${fmtNow === 'dynasty' ? 'selected' : ''}>Dynasty</option></select></label>
      <span class="meta" style="margin:0">${fmtNow === 'dynasty'
        ? 'Dynasty view: favors young players with growing roles and flags productive veterans to sell before they decline.'
        : 'Redraft view: one-season value against this year\'s draft cost.'}</span></div></div>`;
  }

  function seasons(d, sport) {
    const st = STATE[sport];
    const s = d.seasons.find(x => x.key === st.season) || d.seasons[0];
    const showOwn = !s.done && !!(OWNER[sport] && OWNER[sport].status && OWNER[sport].status().loaded);
    const list = (st.view === 'busts' ? s.busts : s.winners);
    list.forEach(r => { r._own = showOwn ? OWNER[sport](r.n) : null; });
    return `<div class="card"><div class="sec-h"><h2>📜 League winners by season</h2>
      <div class="bar" style="margin:0"><label>Season<select id="lw-season">${d.seasons.map(x => `<option value="${e(x.key)}" ${x.key === s.key ? 'selected' : ''}>${e(x.label)}</option>`).join('')}</select></label>
      <label>Show<select id="lw-view"><option value="win" ${st.view !== 'busts' ? 'selected' : ''}>League winners</option><option value="busts" ${st.view === 'busts' ? 'selected' : ''}>Biggest busts (early picks)</option></select></label></div></div>
      <p class="sub">${s.done ? '' : `Season in progress${s.weeks ? ` (${s.weeks} weeks)` : ''}: these are the players beating their draft cost so far. `}Draft cost: ${e(s.cost)}. "Finish" is where his value ranked among all players.</p>
      <div class="tw"><table><thead><tr><th class="l">Player</th>${showOwn ? '<th class="l">Owner</th>' : ''}${head(d.cols)}</tr></thead><tbody>
      ${list.map(r => `<tr>${nameCell(r)}${showOwn ? ownCell(r) : ''}${d.cols.map(c => cell(c, r)).join('')}</tr>`).join('') || '<tr><td colspan="9" class="l">No data</td></tr>'}
      </tbody></table></div></div>`;
  }

  /* ------------------------------------------------------------------ League Winners (top-2 rates) */
  const RATES = {}, HIST = {};
  const getJson = async url => { try { const r = await fetch(`${url}?v=${Date.now()}`, { cache: 'no-store' }); return r.ok ? await r.json() : null; } catch (x) { return null; } };
  const pct1 = x => x == null || isNaN(x) ? '–' : (+x).toFixed(1) + '%';
  const xf = x => x == null || isNaN(x) ? '–' : '×' + (+x).toFixed(2);
  const TYPEKEY = { all: 'all', R: 'R', K: 'K', D: 'D' };

  function cellMatch(d, key, f) {
    const parts = key.split('|');
    return d.dims.every((dm, i) => !f[dm.k] || f[dm.k] === 'any' || f[dm.k] === 'all' || f[dm.k] === parts[i]);
  }
  const leaguesIn = (d, f) => Object.keys(d.cells).filter(k => cellMatch(d, k, f)).reduce((n, k) => n + d.cells[k], 0);

  // Filters that match the selected league: tries league type + lineup + scoring, then relaxes until enough leagues match.
  function matchLeague(d, s) {
    const want = { type: s.type === 'dynasty' ? 'D' : s.type === 'keeper' ? 'K' : 'R' };
    d.dims.forEach(dm => {
      if (dm.k === 'sf' && s.sf != null) want.sf = s.sf ? '1' : '0';
      if (dm.k === 'ppr' && s.rec != null) want.ppr = s.rec >= 0.75 ? 'F' : s.rec >= 0.25 ? 'H' : 'S';
      if (dm.k === 'fmt' && s.fmt) want.fmt = s.fmt;
    });
    const order = d.dims.map(x => x.k).filter(k => k !== 'type').reverse();       // relax scoring first, lineup next
    const f = Object.assign({}, want);
    const drop = [];
    while (leaguesIn(d, f) < 60 && order.length) { const k = order.shift(); f[k] = 'any'; drop.push(k); }
    return { f, drop, n: leaguesIn(d, f) };
  }

  // The numbers. `snap` (optional) swaps in a weekly snapshot's counts. Mirrors compute() in scripts/refresh_league_rates.py.
  function rateRows(d, f, snap) {
    const K = d.po_weight, keys = Object.keys(d.cells).filter(k => cellMatch(d, k, f));
    const tk = f.type && f.type !== 'any' ? f.type : 'all';
    let L = 0; const P = {};
    if (snap) {
      L = snap.L[tk] || 0;
      Object.entries(snap.p[tk] || {}).forEach(([pid, v]) => { if (d.pl[pid]) P[pid] = [v[0], v[1], v[2], 0, 0, 0, 0, 0, 0, 0, 0]; });
    } else {
      keys.forEach(k => { L += d.cells[k]; });
      Object.entries(d.pl).forEach(([pid, r]) => {
        const t = new Array(11).fill(0); let any = false;
        keys.forEach(k => { const v = r[5][k]; if (v) { any = true; for (let i = 0; i < 11; i++) t[i] += v[i]; } });
        if (any) P[pid] = t;
      });
    }
    const bk = {};
    Object.entries(P).forEach(([pid, v]) => {
      const b = bk[d.pl[pid][3]] = bk[d.pl[pid][3]] || [0, 0, 0, 0, 0];
      b[0] += v[0]; b[1] += v[1]; b[2] += v[3]; b[3] += v[5] + K * v[8]; b[4] += v[6] + K * v[9];
    });
    const ch = d.champ && d.champ.p ? (d.champ.p[tk] || {}) : {};
    const rows = [];
    Object.entries(P).forEach(([pid, v]) => {
      const [n, t2, ex, po, , rS, rWA, rQ, pS, pWA, pQ] = v;
      if (n <= 0) return;
      const pl = d.pl[pid], b = bk[pl[3]];
      const rb = b[0] ? b[1] / b[0] : 0, pb = b[0] ? b[2] / b[0] : 0;
      const r = { pid, n: pl[0], pos: pl[1], t: pl[2], rd: pl[3], adp: pl[4], cnt: n, t2, po, pct: L ? 100 * t2 / (2 * L) : null,
        share: t2 / n, base: ex / n, lift: ex ? (t2 / n) / (ex / n) : null, rb, lift_rd: rb ? (t2 / n) / rb : null };
      r.z_rd = rb > 0 && rb < 1 ? (t2 - n * rb) / Math.sqrt(n * rb * (1 - rb)) : null;
      r.z_po = pb > 0 && pb < 1 ? (po - n * pb) / Math.sqrt(n * pb * (1 - pb)) : null;
      const S = rS + K * pS, Q = rQ + K * K * pQ;
      if (S > 0 && Q > 0 && b[3] > 0) {
        const peer = b[4] / b[3], wa = rWA + K * pWA;
        r.wa_n = wa / n; r.wa_peer = peer * S / n; r.z_wa = (wa - peer * S) / (0.5 * Math.sqrt(Q));
      } else { r.wa_n = r.wa_peer = r.z_wa = null; }
      const c = ch[pid];
      r.champ = c && c[0] >= 5 ? { n: c[0], won: c[1], rate: 100 * c[1] / c[0], base: 100 * c[2] / c[0] } : null;
      rows.push(r);
    });
    // Teams in one league are not independent, so raw z-scores run wider than 1: put each component on a common
    // scale (centre and spread among the ranked players) before blending. Same as compute() in the Python script.
    const thr = Math.min(d.min_n, Math.max(10, Math.round(0.06 * L)));
    const pool = rows.filter(r => r.cnt >= thr), scale = {}, prod = d.prod || {}, hasProd = Object.keys(prod).length > 0;
    rows.forEach(r => { const q = prod[r.pid]; r.profit = q ? q[0] : null; r.val = q ? q[1] : null; r.fin = q ? q[2] : null; });
    ['z_rd', 'z_po', 'z_wa', 'profit', 'val'].forEach(k => {
      const v = pool.map(r => r[k]).filter(x => x != null);
      const m = v.length ? v.reduce((a, x) => a + x, 0) / v.length : 0;
      const sd = v.length > 1 ? Math.sqrt(v.reduce((a, x) => a + (x - m) ** 2, 0) / v.length) : 0;
      scale[k] = [m, sd > 0 ? sd : 1];
    });
    const std = (r, k) => (r[k] - scale[k][0]) / scale[k][1];
    rows.forEach(r => {
      const parts = [[0.5, 'z_rd'], [0.25, 'z_po'], [0.25, 'z_wa']].filter(x => r[x[1]] != null).map(x => [x[0], std(r, x[1])]);
      r.s_team = parts.length ? parts.reduce((a, x) => a + x[0] * x[1], 0) / parts.reduce((a, x) => a + x[0], 0) : null;
      // League Winner score = equal thirds: top-2 rate (with playoffs and wins added), production vs ADP, points value
      const th = [r.s_team, ...(r.profit != null ? [std(r, 'profit'), std(r, 'val')] : [])].filter(x => x != null);
      r.score = th.length && (r.profit != null || !hasProd) ? th.reduce((a, x) => a + x, 0) / th.length : null;
      // the badge needs all three tests (live view only: snapshots hold no production)
      r.t_top2 = !!(r.cnt >= thr && r.z_rd != null && r.z_rd >= 3 && (r.lift_rd || 0) >= 1.2);
      r.t_adp = r.profit != null && r.profit > 0;
      r.t_pts = r.fin != null && r.fin <= (d.fin_cut || 36);
      r.winner = !snap && r.t_top2 && r.t_adp && r.t_pts;
    });
    return { L, rows, thr };
  }

  function spark(pts, labels) {
    if (!pts || pts.length < 2) return '<span class="meta" style="margin:0">–</span>';
    const w = 70, h = 18, lo = Math.min(...pts), hi = Math.max(...pts), sp = hi - lo || 1;
    const xy = pts.map((v, i) => `${(2 + i * (w - 4) / (pts.length - 1)).toFixed(1)},${(h - 2 - (v - lo) / sp * (h - 4)).toFixed(1)}`).join(' ');
    const up = pts[pts.length - 1] >= pts[0];
    return `<svg class="lw-spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><title>${e(labels.join(' · '))}</title><polyline fill="none" stroke="${up ? '#1d8a4a' : '#c0392b'}" stroke-width="1.6" points="${xy}"/></svg>`;
  }

  function ratesView(el, d, sport, h) {
    const st = STATE[sport], fn = OWNER[sport];
    const dims = d.dims;
    if (!st.f) {
      st.f = {}; dims.forEach(dm => { st.f[dm.k] = dm.k === 'type' ? 'all' : 'any'; });
      st.matched = null;
      if (fn && fn.settings) { try { const m = matchLeague(d, fn.settings()); st.f = m.f; st.matched = m; } catch (x) { /* keep defaults */ } }
    }
    const hist = h && h[sport] && h[sport][d.season] ? h[sport][d.season] : null;
    const snaps = hist ? Object.entries(hist.weeks || {}).sort((a, b) => a[0] - b[0]) : [];
    let snap = null, snapLbl = '';
    if (st.snap === 'ep' && hist && hist.entering_playoffs) { snap = hist.entering_playoffs; snapLbl = 'Entering the fantasy playoffs'; }
    else if (st.snap && st.snap.startsWith('w') && hist && hist.weeks[st.snap.slice(1)]) { snap = hist.weeks[st.snap.slice(1)]; snapLbl = 'Week ' + st.snap.slice(1); }
    const f = snap ? { type: st.f.type } : st.f;
    const { L, rows: all, thr } = rateRows(d, f, snap);
    const minn = st.minn || thr;
    const tk = f.type && f.type !== 'any' ? f.type : 'all';
    const hasOwn = !!(fn && fn.status && fn.status().loaded);
    const hasProd = !!(d.prod && Object.keys(d.prod).length);
    all.forEach(r => { r._own = hasOwn ? fn(r.n) : null; });
    const hasCh = !!(d.champ && d.champ.p);
    const sorts = { score: ['League Winner score', r => r.score], pct: ['% of top-2 teams', r => r.pct], lift: ['Top-2 rate vs baseline', r => r.lift],
      lift_rd: ['Top-2 rate vs same-round players', r => r.z_rd], wa: ['Wins added', r => r.z_wa], po: ['Playoff rate vs same round', r => r.z_po] };
    if (hasCh) sorts.champ = ['Championship rate', r => r.champ ? r.champ.rate : null];
    if (!sorts[st.sort]) st.sort = 'score';
    const poss = ['ALL', ...new Set(all.map(r => r.pos))].sort((a, b) => a === 'ALL' ? -1 : b === 'ALL' ? 1 : a.localeCompare(b));
    const val = sorts[st.sort][1];
    let rows = all.filter(r => r.cnt >= minn && (st.pos === 'ALL' || r.pos === st.pos) && ownOk(r, hasOwn ? st.own : 'all') && val(r) != null);
    rows.sort((a, b) => val(b) - val(a));
    const total = rows.length; rows = rows.slice(0, 20);
    // trend: share of all top-2 teams that roster him, by week (same league type), ending with the live number
    const series = pid => {
      if (snap || !snaps.length) return null;
      const pts = [], lb = [];
      snaps.forEach(([wk, s]) => { const v = (s.p[tk] || {})[pid], Ls = (s.L || {})[tk]; if (v && Ls) { pts.push(100 * v[1] / (2 * Ls)); lb.push(`Wk ${wk}: ${pts[pts.length - 1].toFixed(1)}%`); } });
      return pts.length >= 1 ? { pts, lb } : null;
    };
    const sel = (id, opts, cur) => `<select id="${id}">${opts.map(o => `<option value="${e(o[0])}" ${String(o[0]) === String(cur) ? 'selected' : ''}>${e(o[1])}</option>`).join('')}</select>`;
    const filt = dims.map(dm => {
      const any = dm.k === 'type' ? ['all', 'All types'] : ['any', 'Any'];
      return `<label>${e(dm.label)}${sel('lr-f-' + dm.k, [any, ...dm.vals], snap && dm.k !== 'type' ? 'any' : st.f[dm.k])}</label>`;
    }).join('').replace(/<select id="lr-f-(?!type)/g, snap ? '<select disabled id="lr-f-' : '<select id="lr-f-');
    const snapOpts = [['live', 'Latest (live)']];
    snaps.slice().reverse().forEach(([wk]) => snapOpts.push(['w' + wk, 'Week ' + wk]));
    if (hist && hist.entering_playoffs) snapOpts.splice(1, 0, ['ep', 'Entering playoffs']);
    const lc = d.leagues, upd = new Date(d.updated).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const mnote = st.matched && !snap ? `<div class="meta" style="margin:0 0 8px">Filters set to match <b>${e(fn.status().league)}</b>${st.matched.drop.length ? ` (the ${st.matched.drop.map(k => (dims.find(x => x.k === k) || {}).label || k).join(' and ').toLowerCase()} filter${st.matched.drop.length > 1 ? 's were' : ' was'} left open: too few matching leagues)` : ''}.</div>` : '';
    const head = `<th class="l">Player</th>${hasOwn ? '<th class="l">Owner</th>' : ''}<th class="l">Pos</th><th title="Round he is drafted in, from ESPN ADP (12-team). Players are compared against others drafted in the same round.">ADP rd</th>
      <th title="Leagues in the sample where he is rostered (sample size)">Teams</th>
      <th title="(a) Of every team that finished 1st or 2nd, the share that rosters him">% of top-2 teams</th>
      <th title="(b) Of the teams that roster him, the share that are 1st or 2nd. Compare with the baseline: 2 ÷ league size.">His teams in top 2</th>
      <th title="The baseline: 2 ÷ league size, averaged over the leagues he is in">Baseline</th>
      <th title="His top-2 rate against players drafted in the same round (×1.00 = typical for the round). z is how many standard errors above or below.">vs same round</th>
      <th title="Wins this player added per league he is in: each team's weekly result (+½ win, −½ loss) split among its starters by their share of the team's points; fantasy-playoff weeks count ×${d.po_weight}. Peers = the same measure for players drafted in his round.">Wins added / lg</th>
      ${hasProd ? '<th title="This season\'s production minus what his draft slot paid for (the Best Values number), and where he ranks among scorers by value. The badge needs a positive number and a finish inside the top ' + (d.fin_cut || 36) + '.">Vs ADP / finish</th>' : ''}
      ${snap ? '' : '<th title="Share of all top-2 teams that roster him, week by week">Trend</th>'}${hasCh ? '<th title="Of the teams that started him in the fantasy playoffs, the share that won the title (baseline: 1 ÷ playoff teams)">Title rate</th>' : ''}`;
    const body = rows.map(r => {
      const sr = series(r.pid), last = sr && sr.pts.length ? sr.pts[sr.pts.length - 1] : null, prev = sr && sr.pts.length > 1 ? sr.pts[sr.pts.length - 2] : null;
      const dl = r.pct != null && last != null && prev != null ? r.pct - prev : null;
      return `<tr><td class="l"><b>${e(r.n)}</b><span class="meta">${e(r.t || '')}</span>${r.winner ? '<span class="lw-badge" title="Clears all three tests: top-2 rate above his draft round, beat his ADP this season, and a top-${d.fin_cut || 36} scorer">WINNER</span>' : ''}</td>${hasOwn ? ownCell(r) : ''}
        <td class="l">${e(r.pos)}</td><td title="${r.adp ? 'ESPN ADP ' + fmt(r.adp, '1') : 'No ADP: late pick or undrafted'}">${r.rd >= 16 ? '16+' : r.rd}</td><td>${fmt(r.cnt, '0')}</td>
        <td><b>${pct1(r.pct)}</b></td><td><b>${pct1(100 * r.share)}</b></td><td>${pct1(100 * r.base)}</td>
        <td title="${r.z_rd != null ? 'z = ' + r.z_rd.toFixed(1) : ''}">${xf(r.lift_rd)}<span class="lw-sub">${r.z_rd != null ? 'z ' + (r.z_rd >= 0 ? '+' : '') + r.z_rd.toFixed(1) : ''}</span></td>
        <td class="${r.wa_n > 0 ? 'lw-up' : r.wa_n < 0 ? 'lw-dn' : ''}">${r.wa_n == null ? '–' : (r.wa_n > 0 ? '+' : '') + r.wa_n.toFixed(2)}<span class="lw-sub">${r.wa_peer == null ? '' : 'peers ' + (r.wa_peer > 0 ? '+' : '') + r.wa_peer.toFixed(2)}</span></td>
        ${hasProd ? `<td class="${r.profit > 0 ? 'lw-up' : r.profit < 0 ? 'lw-dn' : ''}">${r.profit == null ? '–' : (r.profit > 0 ? '+' : '') + r.profit.toFixed(0)}<span class="lw-sub">${r.fin == null ? 'no production data' : 'finish #' + r.fin}</span></td>` : ''}
        ${snap ? '' : `<td>${sr ? spark(sr.pts, sr.lb) : '<span class="meta" style="margin:0">–</span>'}${dl != null ? `<span class="lw-sub">${dl >= 0 ? '▲' : '▼'} ${Math.abs(dl).toFixed(1)} pts vs last wk</span>` : ''}</td>`}
        ${hasCh ? `<td>${r.champ ? `<b>${pct1(r.champ.rate)}</b><span class="lw-sub">base ${pct1(r.champ.base)} · ${r.champ.n} teams</span>` : '–'}</td>` : ''}</tr>`;
    }).join('');
    const small = L < 60 ? `<div class="note" style="margin:8px 0">Only ${L} sampled leagues match these filters, so the percentages are noisy. Widen a filter for a steadier read.</div>` : '';
    return `<div class="card"><div class="sec-h"><h2>🏆 League winners: who is on the teams that finish 1st and 2nd</h2><span class="meta">${fmt(lc.total, '0')} public Sleeper leagues · ${['R', 'K', 'D'].filter(k => lc[k]).map(k => `${fmt(lc[k], '0')} ${({ R: 'redraft', K: 'keeper', D: 'dynasty' })[k]}`).join(' · ')} · updated ${upd}${snap ? '' : ''}</span></div>
      <ul class="lw-def"><li><b>League Winners are players who beat their ADP, score a ton of points, and sit on the teams that are 1st or 2nd right now.</b> The list shows the 20 best on a score that weighs those three equally.</li>
      <li><b>Top-2 test:</b> the share of teams rostering him that finish 1st or 2nd (and make the playoffs) against players drafted in the <i>same round</i>; wins added credits each team's weekly result to its starters by share of team points, fantasy-playoff weeks ×${d.po_weight}. Ranked on teams, not on who owns the most of the top teams.</li>
      <li><b>ADP test:</b> this season's production minus what his draft slot paid for (the Best Values number). <b>Points test:</b> a top-${d.fin_cut || 36} scorer by value this season.</li>
      <li><b>WINNER badge</b> = clears all three: top-2 rate at least 1.2× the round norm and 3+ standard errors above it, beat his ADP, and a top-${d.fin_cut || 36} scorer. Players can rank in the top 20 without it; the badge marks the better ones.</li></ul>
      <div class="bar" style="margin:10px 0 6px">${filt}
      <label>Position${sel('lr-pos', poss.map(x => [x, x]), st.pos)}</label>
      <label>Rank by${sel('lr-sort', Object.entries(sorts).map(([k, v]) => [k, v[0]]), st.sort)}</label>
      <label>Min teams${sel('lr-min', [[0, 'Auto (' + thr + ')'], ...[10, 30, 100, 300].map(x => [x, x])], st.minn || 0)}</label>
      ${hasOwn ? `<label>Owner<select id="lw-own"><option value="all">Everyone</option><option value="avail" ${st.own === 'avail' ? 'selected' : ''}>Free agents</option><option value="mine" ${st.own === 'mine' ? 'selected' : ''}>On my team</option><option value="others" ${st.own === 'others' ? 'selected' : ''}>On other teams</option></select></label>` : ''}
      ${snaps.length || (hist && hist.entering_playoffs) ? `<label>Snapshot${sel('lr-snap', snapOpts, st.snap || 'live')}</label>` : ''}
      ${fn && fn.settings ? '<button class="btn sm" id="lr-match">Match my league</button>' : ''}</div>
      ${mnote}${snap ? `<div class="note" style="margin:6px 0">Showing the <b>${e(snapLbl)}</b> snapshot (${e(snap.date)}). Snapshots keep league type only, so the other filters are off, and wins added and playoff rate are not shown.</div>` : ''}${small}
      ${rows.length ? `<div class="tw"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div><p class="sub" style="margin-top:8px">${total > 20 ? `Top 20 of ${total} players. ` : ''}${L ? `${fmt(L, '0')} leagues match, so ${fmt(2 * L, '0')} teams finished 1st or 2nd. ` : ''}Ranked players are rostered in at least ${minn} leagues.</p>` : '<div class="empty">No players match these filters.</div>'}
      <p class="sub" style="margin-top:6px">This is a snowball sample of public Sleeper leagues, not a random one: it leans dynasty and superflex, and managers are more active than average. Use the league-type filter before reading too much into one number. Draft round comes from this year's ESPN redraft ADP, so rookies and dynasty-only values are rounded to the nearest redraft price. Sources: ${e(d.sources)}.</p></div>`;
  }

  function wire(el, sport, redo) {
    const st = STATE[sport], on = (id, fn) => { const x = el.querySelector('#' + id); if (x) x.onchange = ev => { fn(ev.target.value); redo(); }; };
    on('lr-pos', v => st.pos = v); on('lr-sort', v => st.sort = v); on('lr-min', v => st.minn = +v || 0); on('lw-own', v => st.own = v);
    on('lr-snap', v => st.snap = v === 'live' ? null : v);
    ['type', 'sf', 'ppr', 'fmt'].forEach(k => on('lr-f-' + k, v => { st.f[k] = v; st.matched = null; }));
    const mb = el.querySelector('#lr-match');
    if (mb) mb.onclick = () => { st.f = null; st.snap = null; redo(); };
  }

  async function renderWinners(el, sport, owner) {
    addCss();
    if (owner) OWNER[sport] = owner;
    STATE[sport] = STATE[sport] || { tpos: 'ALL', view: 'win', season: null, own: 'all', mode: 'rates', f: null, pos: 'ALL', sort: 'score', minn: 0, snap: null };
    const st = STATE[sport];
    if (!CACHE[sport] || !(sport in RATES)) {
      el.innerHTML = '<div class="card"><div class="empty">Loading league-winner research…</div></div>';
      const [vals, rates, hist] = await Promise.all([getJson(`data/winners_${sport}.json`), getJson(`data/league_rates_${sport}.json`), HIST.d ? Promise.resolve(HIST.d) : getJson('data/league_rates_history.json')]);
      if (vals) CACHE[sport] = vals;
      RATES[sport] = rates && rates.pl ? rates : null;
      HIST.d = hist || {};
    }
    const d = CACHE[sport], rt = RATES[sport];
    if (!d && !rt) { el.innerHTML = '<div class="card"><div class="empty">The league-winner research hasn\'t been built yet. It refreshes nightly; check back tomorrow.</div></div>'; return; }
    if (!rt) st.mode = 'values';
    if (!d) st.mode = 'rates';
    const tabs = `<div class="card" style="padding:10px 14px"><div class="bar" style="margin:0;align-items:center">
      <button class="btn sm ${st.mode === 'rates' ? 'pri' : ''}" data-lw-mode="rates" ${rt ? '' : 'disabled'}>🏆 League Winners</button>
      <button class="btn sm ${st.mode === 'values' ? 'pri' : ''}" data-lw-mode="values" ${d ? '' : 'disabled'}>💎 Best Values</button>
      <span class="meta" style="margin:0">${st.mode === 'rates' ? 'Who is actually on the teams that finish 1st and 2nd.' : 'Whose production beat his draft cost by the most.'}</span></div></div>`;
    const redo = () => renderWinners(el, sport);
    if (st.mode === 'rates') {
      el.innerHTML = tabs + ratesView(el, rt, sport, HIST.d);
      wire(el, sport, redo);
    } else {
      valuesView(el, sport, d, st, tabs);
    }
    el.querySelectorAll('[data-lw-mode]').forEach(b => b.onclick = () => { st.mode = b.dataset.lwMode; redo(); });
  }

  function valuesView(el, sport, d, st, tabs) {
    if (!st.season) st.season = d.seasons[0] && d.seasons[0].key;
    const up = new Date(d.updated);
    const fmtNow = OWNER[sport] && OWNER[sport].format ? OWNER[sport].format() : 'redraft';
    const dyn = fmtNow === 'dynasty' && d.dynasty;
    const dynNote = dyn && d.dynasty.summary ? `<div class="note">${e(d.dynasty.summary)} Dynasty pays for youth: buy the role growth early, sell veterans a year early.</div>` : '';
    el.innerHTML = tabs + formatBar(d, sport, fmtNow) + anatomy(d) + dynNote +
      (dyn ? targets(d, sport, Object.assign({ intro: 'Players 24½ or younger whose role is growing. Unlike redraft, current cost matters less than the years of production ahead.' }, d.dynasty.targets)) + sells(d, sport) : targets(d, sport)) +
      seasons(d, sport) +
      `<p class="sub">Sources: ${e(d.sources)}. Updated ${up.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}. Best Values ranks players by production minus draft cost; the picks here come from this tool's own data.</p>`;
    const on = (id, fn) => { const x = el.querySelector('#' + id); if (x) x.onchange = ev => { fn(ev.target.value); renderWinners(el, sport); }; };
    on('lw-tpos', v => st.tpos = v);
    on('lw-own', v => st.own = v);
    on('lw-fmt', v => { if (OWNER[sport] && OWNER[sport].setFormat) OWNER[sport].setFormat(v); st.tpos = 'ALL'; });
    on('lw-season', v => st.season = v);
    on('lw-view', v => st.view = v === 'busts' ? 'busts' : 'win');
  }
  window.renderWinners = renderWinners;
  window.__lwRateRows = rateRows;          // exposed so the numbers can be checked against the Python script
})();
