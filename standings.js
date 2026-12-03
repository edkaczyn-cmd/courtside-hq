/* Courtside HQ: projected standings and power rankings, shared by the basketball and football pages.
   The page supplies what only it knows (each team's record, its projected strength, the remaining schedule); this file
   does the sports-neutral work: turns strengths into win probabilities, plays the rest of the season out thousands of
   times, and draws the tab.

   window.CHQStand = { Phi, matchup, simulate, parseStandings, render }                                              */
(function () {
  'use strict';
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const f1 = x => x == null || isNaN(x) ? '–' : (+x).toFixed(1);
  const pc = x => x == null || isNaN(x) ? '–' : x >= .995 ? '>99%' : x < .005 ? (x > 0 ? '<1%' : '0%') : Math.round(100 * x) + '%';
  const ord = n => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th');

  // standard normal CDF (Abramowitz & Stegun 26.2.17)
  function Phi(z) {
    const t = 1 / (1 + 0.2316419 * Math.abs(z)), d = 0.3989423 * Math.exp(-z * z / 2);
    const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return z > 0 ? 1 - p : p;
  }
  // head-to-head categories: probability of winning each category -> chance of winning / tying the matchup
  function matchup(catProbs) {
    let d = [1];
    catProbs.forEach(p => { const n = new Array(d.length + 1).fill(0); d.forEach((x, k) => { n[k] += x * (1 - p); n[k + 1] += x * p; }); d = n; });
    const n = catProbs.length; let w = 0, t = 0;
    d.forEach((x, k) => { if (2 * k > n) w += x; else if (2 * k === n) t += x; });
    return [w, t];
  }
  function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

  /* Play the rest of the regular season out `sims` times.
     o.teams   [{w,l,t,pf}] record so far (ties count half)
     o.weeks   regular-season weeks still to play
     o.mat     (weekIndex) -> {win:[[]], tie:[[]]}: chance team a beats / ties team b that week
     o.schedule  {weekIndex: [[a,b],...]} when the real schedule is known; otherwise each week pairs teams at random
     o.spots   playoff teams;  o.pfRem  projected points still to come, for the points-for tiebreak (football)        */
  function simulate(o) {
    const N = o.teams.length, S = o.sims || 6000, W = Math.max(0, o.weeks | 0), spots = Math.min(o.spots || Math.ceil(N / 2), N), rnd = rng(o.seed || 20261203);
    const base = o.teams.map(t => (t.w || 0) + .5 * (t.t || 0)), pf0 = o.teams.map(t => t.pf || 0), pfr = o.pfRem || null;
    const mats = []; for (let w = 0; w < W; w++) mats.push(o.mat(w));
    // leagues that also score every team against the weekly median (Sleeper's "median game"): one extra game a week, won about as often as the team beats a typical opponent
    const cps = o.catP ? Array.from({ length: W }, (_, w) => o.catP(w)) : null;     // each category is its own win or loss (Yahoo's "Head-to-Head - Categories")
    const medP = o.median ? mats.map(M => M.win.map((row, a) => row.reduce((u, v, b) => b === a ? u : u + v + .5 * M.tie[a][b], 0) / Math.max(1, N - 1))) : null;
    const pos = Array.from({ length: N }, () => new Array(N).fill(0)), po = new Array(N).fill(0), sumW = new Array(N).fill(0), sumR = new Array(N).fill(0), sumW2 = new Array(N).fill(0);
    const idx = [...Array(N).keys()], randn = () => { let u = 0; for (let i = 0; i < 6; i++) u += rnd(); return (u - 3) * 1.4142; };
    for (let s = 0; s < S; s++) {
      const wins = base.slice();
      for (let w = 0; w < W; w++) {
        let pairs = o.schedule && o.schedule[w];
        if (!pairs) { const a = idx.slice(); for (let i = N - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } pairs = []; for (let i = 0; i + 1 < N; i += 2) pairs.push([a[i], a[i + 1]]); }
        const M = mats[w];
        if (medP) for (let a = 0; a < N; a++) wins[a] += rnd() < medP[w][a] ? 1 : 0;
        for (let k = 0; k < pairs.length; k++) {
          const a = pairs[k][0], b = pairs[k][1];
          if (cps) { const ps = cps[w][a][b]; for (let c = 0; c < ps.length; c++) { if (rnd() < ps[c]) wins[a] += 1; else wins[b] += 1; } continue; }
          const pw = M.win[a][b], pt = M.tie[a][b], r = rnd();
          if (r < pw) wins[a] += 1; else if (r < pw + pt) { wins[a] += .5; wins[b] += .5; } else wins[b] += 1;
        }
      }
      const key = wins.map((x, i) => x + 1e-7 * (pf0[i] + (pfr ? pfr[i] : 0) + (pfr ? randn() * 22 * Math.sqrt(Math.max(1, W)) : 0)) + (pfr ? 0 : rnd() * 1e-3));
      const order = idx.slice().sort((a, b) => key[b] - key[a]);
      order.forEach((t, r) => { pos[t][r]++; sumR[t] += r + 1; if (r < spots) po[t]++; });
      for (let i = 0; i < N; i++) { sumW[i] += wins[i]; sumW2[i] += wins[i] * wins[i]; }
    }
    const rows = o.teams.map((t, i) => {
      const ew = sumW[i] / S, sd = Math.sqrt(Math.max(0, sumW2[i] / S - ew * ew));
      return { i, ew, sd, avgRank: sumR[i] / S, playoff: po[i] / S, pos: pos[i].map(x => x / S) };
    });
    const order = rows.slice().sort((a, b) => a.avgRank - b.avgRank);
    order.forEach((r, k) => { r.proj = k + 1; });
    return { rows, spots, sims: S };
  }

  // Pull "W-L-T" records out of a copied standings page, by team name
  function parseStandings(text, names) {
    const out = {}, low = String(text).toLowerCase(); let used = 0;
    const order = names.map((n, i) => [n, i]).filter(x => x[0] && x[0].trim().length > 1).sort((a, b) => b[0].length - a[0].length);
    order.forEach(([n, i]) => {
      const at = low.indexOf(n.toLowerCase()); if (at < 0) return;
      const seg = text.slice(at + n.length, at + n.length + 260);
      let m = seg.match(/(\d{1,3})\s*[-–]\s*(\d{1,3})(?:\s*[-–]\s*(\d{1,3}))?/);
      if (!m) { const q = seg.match(/(?:^|\s)(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})\s+(?:\.\d{3}|1\.000)/); if (q) m = q; }
      if (m) { out[i] = [+m[1], +m[2], +(m[3] || 0)]; used++; }
    });
    return { rec: out, found: used };
  }

  function cssOnce() {
    if (document.getElementById('chq-st-css')) return;
    const s = document.createElement('style'); s.id = 'chq-st-css';
    s.textContent = `.fd{display:inline-flex;gap:1px;vertical-align:middle}.fd i{display:block;width:15px;height:18px;border-radius:2px;background:#1a73e8}.fd i.cut{margin-left:4px}
.stk td.sep,.stk th.sep{border-left:2px solid var(--line)}.psbar{display:inline-block;height:9px;border-radius:3px;background:#1a73e8;vertical-align:middle}.stk .kpi{display:flex;gap:10px;flex-wrap:wrap;margin:8px 0 14px}.stk .kpi>div{background:#f7f8fa;border:1px solid var(--line);border-radius:9px;padding:9px 14px;min-width:130px}.stk .kpi b{display:block;font-size:19px}.stk .kpi span{font-size:11.5px;color:var(--mute)}
.stk input.sti{width:52px;text-align:right}.stk .cut-row td{border-top:2px dashed #b9c2d0}`;
    document.head.appendChild(s);
  }

  /* ctx: {
       sport, title, intro,
       teams:[{name,me,out}], rec:[[w,l,t]], pf:[..]|null, weeks, spots, schedule|null,
       strength:[{mean (avg weekly score or null), win (win share vs an average opponent)}], mat(weekIdx), pfRem,
       cats:{names:[], rank:[[rank per cat] per team]}|null,
       note: html, usePF: bool,
       apply(patch) -> called with {rec,pf,weeks,spots} when the editor is used, redo() -> re-render              } */
  function render(el, ctx) {
    cssOnce();
    const teams = ctx.teams, N = teams.length;
    if (N < 2) { el.innerHTML = '<div class="card"><div class="empty">Add at least two teams with rosters in League Setup first.</div></div>'; return; }
    const sim = simulate({ teams: ctx.rec.map((r, i) => ({ w: r[0], l: r[1], t: r[2], pf: ctx.pf ? ctx.pf[i] : 0 })), weeks: ctx.weeks, mat: ctx.mat, schedule: ctx.schedule, spots: ctx.spots, pfRem: ctx.pfRem, median: ctx.median, catP: ctx.catP });
    // Roster-only view: ignore every record and play a full regular season with today's rosters, so the finish says what the rosters alone deserve
    const full = Math.max(ctx.totalWeeks || 0, ctx.weeks), cl = k => Math.min(k, Math.max(0, ctx.weeks - 1));
    const sim0 = ctx.weeks > 0 ? simulate({ teams: teams.map(() => ({ w: 0, l: 0, t: 0, pf: 0 })), weeks: full, mat: k => ctx.mat(cl(k)), schedule: null, spots: ctx.spots, pfRem: ctx.pfRem ? ctx.pfRem.map(x => x * full / Math.max(1, ctx.weeks)) : null, median: ctx.median, catP: ctx.catP ? (k => ctx.catP(cl(k))) : null, seed: 7 }) : null;
    const R0 = sim0 ? sim0.rows : null;
    const R = sim.rows, me = Math.max(0, teams.findIndex(t => t.me)), mr = R[me];
    const pw = ctx.strength.map(s => s.win), pOrder = ctx.strength.map((s, i) => i).sort((a, b) => pw[b] - pw[a]), pRank = []; pOrder.forEach((t, k) => { pRank[t] = k + 1; });
    const rec = i => ctx.rec[i][0] + '-' + ctx.rec[i][1] + (ctx.rec[i][2] ? '-' + ctx.rec[i][2] : '');
    const projRec = r => { const g = ctx.rec[r.i][0] + ctx.rec[r.i][1] + ctx.rec[r.i][2] + ctx.weeks * (ctx.gpw || (ctx.median ? 2 : 1)), w = r.ew; return f1(w) + '-' + f1(Math.max(0, g - w)); };
    const H = R0 || R, hd = R0 ? 'roster' : 'rec', maxP = Math.max(...H.map(r => Math.max(...r.pos)), .01);
    const gpwk = ctx.gpw || (ctx.median ? 2 : 1), projRec0 = r => f1(r.ew) + '-' + f1(Math.max(0, full * gpwk - r.ew));
    const strip = r => `<span class="fd">${r.pos.map((p, k) => `<i class="${k === sim.spots ? 'cut' : ''}" style="opacity:${(.08 + .92 * p / maxP).toFixed(2)}" title="Finishes ${ord(k + 1)}: ${pc(p)}"></i>`).join('')}</span>`;
    const maxW = Math.max(...pw), minW = Math.min(...pw);
    const hasCats = ctx.cats && ctx.cats.names.length;
    const luck = i => { const d = R.find(r => r.i === i).proj - pRank[i]; return d; };
    const hm = H[me], recFin = R.find(r => r.i === me);
    const kpis = R0
      ? `<div class="kpi"><div><b>${ord(hm.proj)} of ${N}</b><span>Projected finish (roster only)</span></div><div><b>${pc(hm.playoff)}</b><span>Make the top ${sim.spots} (roster only)</span></div><div><b>${projRec0(hm)}</b><span>Projected final record (roster only)</span></div><div><b>${ord(recFin.proj)} · ${pc(recFin.playoff)}</b><span>If you count today's record (finish · playoffs)</span></div><div><b>${ord(pRank[me])}</b><span>Power ranking (roster strength)</span></div><div><b>${ctx.weeks}</b><span>Regular-season weeks left</span></div></div>`
      : `<div class="kpi"><div><b>${ord(mr.proj)} of ${N}</b><span>Final finish</span></div><div><b>${pc(mr.playoff)}</b><span>Make the top ${sim.spots}</span></div><div><b>${projRec(mr)}</b><span>Final record</span></div><div><b>${ord(pRank[me])}</b><span>Power ranking (roster strength)</span></div></div>`;
    const byProj = H.slice().sort((a, b) => a.proj - b.proj);
    const standRows = byProj.map((h, k) => { const r = R.find(x => x.i === h.i); return `<tr class="${teams[h.i].me ? 'mine' : ''} ${k === sim.spots ? 'cut-row' : ''}"><td class="l">${k + 1}</td><td class="l"><b>${esc(teams[h.i].name)}</b>${teams[h.i].me ? '<span class="tag t-me">YOU</span>' : ''}</td>${R0 ? `<td>${projRec0(h)}</td>` : `<td>${projRec(r)}</td>`}<td><b>${pc(h.playoff)}</b></td><td>${pc(h.pos[0])}</td><td>${f1(h.avgRank)}</td><td class="l">${strip(h)}</td><td class="sep">${rec(h.i)}</td>${ctx.usePF ? `<td>${f1(ctx.pf[h.i])}</td>` : ''}${R0 ? `<td>${projRec(r)}</td><td>${ord(r.proj)}<span class="meta">${pc(r.playoff)}</span></td>` : ''}</tr>`; }).join('');
    const powRows = pOrder.map((i, k) => {
      const r = R.find(x => x.i === i), d = (k + 1) - r.proj, w = pw[i];   // + = finishing better than the roster alone says
      const wid = Math.round(30 + 90 * (w - minW) / Math.max(1e-6, maxW - minW));
      return `<tr class="${teams[i].me ? 'mine' : ''}"><td class="l">${k + 1}</td><td class="l"><b>${esc(teams[i].name)}</b>${teams[i].me ? '<span class="tag t-me">YOU</span>' : ''}</td><td><span class="psbar" style="width:${wid}px"></span> <b>${Math.round(100 * w)}%</b></td>${ctx.strength[i].mean != null ? `<td>${f1(ctx.strength[i].mean)}</td>` : ''}<td>${ord(r.proj)}</td><td class="${d > 0 ? 'up' : d < 0 ? 'dn' : ''}" title="Projected finish compared with where roster strength alone would put them">${d > 0 ? '▲ ' + d : d < 0 ? '▼ ' + (-d) : '–'}</td>${hasCats ? ctx.cats.names.map((c, ci) => { const rk = ctx.cats.rank[i][ci], a = Math.abs((rk - (N + 1) / 2) / ((N - 1) / 2)) * .5; return `<td style="background:${rk <= (N + 1) / 2 ? 'rgba(30,142,78,' : 'rgba(201,58,46,'}${a.toFixed(2)})">${rk}</td>`; }).join('') : ''}</tr>`;
    }).join('');
    const ed = ctx.editable !== false ? `<details class="card" ${ctx.openEditor ? 'open' : ''} style="margin-top:12px"><summary style="cursor:pointer;font-weight:600">Standings, schedule length and playoff spots ${ctx.src ? `<span class="meta">${esc(ctx.src)}</span>` : ''}</summary>
      <p class="sub" style="margin:8px 0">${ctx.editorHelp || ''}</p>
      <div class="bar">${ctx.modeOpts ? `<label>Scoring<select id="st-mode">${ctx.modeOpts.map(o => `<option value="${esc(o[0])}" ${o[0] === ctx.mode ? 'selected' : ''}>${esc(o[1])}</option>`).join('')}</select></label>` : ''}<label>Regular-season weeks left<input type="number" id="st-weeks" class="sti" min="0" max="30" value="${ctx.weeks}"></label><label>Playoff teams<input type="number" id="st-spots" class="sti" min="1" max="${N}" value="${ctx.spots}"></label></div>
      <div class="tw" style="max-width:560px"><table><thead><tr><th class="l">Team</th><th>W</th><th>L</th><th>T</th>${ctx.pf ? '<th>Points for</th>' : ''}</tr></thead><tbody>${teams.map((t, i) => `<tr><td class="l">${esc(t.name)}</td><td><input class="sti" type="number" min="0" data-r="${i}:0" value="${ctx.rec[i][0]}"></td><td><input class="sti" type="number" min="0" data-r="${i}:1" value="${ctx.rec[i][1]}"></td><td><input class="sti" type="number" min="0" data-r="${i}:2" value="${ctx.rec[i][2]}"></td>${ctx.pf ? `<td><input class="sti" style="width:78px" type="number" min="0" step="0.1" data-pf="${i}" value="${ctx.pf[i]}"></td>` : ''}</tr>`).join('')}</tbody></table></div>
      <div style="margin-top:10px"><textarea id="st-paste" placeholder="Or paste your league's standings page here (select all, copy, paste). Team names have to match the names in League Setup." style="min-height:70px"></textarea></div>
      <div style="margin-top:8px"><button class="btn pri" id="st-go">Update projections</button> <button class="btn" id="st-parse">Read standings from paste</button> ${ctx.sync ? '<button class="btn" id="st-sync">Re-sync from Sleeper</button>' : ''} <span class="meta" id="st-msg"></span></div></details>` : '';
    el.innerHTML = `<div class="stk"><div class="card"><div class="sec-h"><h2>${esc(ctx.title)}</h2><span class="meta">${sim.sims.toLocaleString()} simulated seasons</span></div>
      <p class="sub">${ctx.intro}</p>${kpis}
      <h3>${R0 ? 'Projected final standings (roster only)' : 'Final standings'}</h3><p class="sub" style="margin:4px 0 8px">${R0 ? 'Ranked by what each roster should do over a full regular season, ignoring everyone\'s record. The columns on the right add today\'s record and show where that would put each team.' : ''}</p><div class="tw"><table><thead><tr><th class="l">Rank</th><th class="l">Team</th><th title="Expected final record from the roster alone: every team starts 0-0 and plays the full regular season">${R0 ? 'Proj. record' : 'Record'}</th><th title="Share of simulated seasons that finish in the playoff spots">Playoffs</th><th>Finish 1st</th><th title="Average finishing position across the simulations">Avg finish</th><th class="l" title="Chance of each finishing position, 1st on the left. The gap marks the playoff cut line.">Finish odds (1st → last)</th><th class="sep" title="Where each team stands today">${R0 ? 'Record today' : 'Record'}</th>${ctx.usePF ? '<th>Points for</th>' : ''}${R0 ? '<th title="Today\'s record plus the expected result of every game left">Proj. record w/ today\'s record</th><th title="Projected finish and playoff odds once today\'s record is counted">Finish w/ record</th>' : ''}</tr></thead><tbody>${standRows}</tbody></table></div>
      ${ctx.note || ''}${ed}</div>
      <div class="card"><h3>Power rankings</h3><p class="sub">Roster strength alone, ignoring record: how often each team would win a ${ctx.sport === 'nba' ? 'weekly matchup' : 'week'} against a typical opponent over the rest of the season, from every team's current roster. The arrow shows who is ahead of (▲) or behind (▼) where their roster says they should be.</p>
      <div class="tw"><table><thead><tr><th class="l">Power</th><th class="l">Team</th><th title="${ctx.powerTip || 'Chance of beating a typical opponent'}">${ctx.powerLabel || 'Win % vs avg'}</th>${ctx.strength[0].mean != null ? '<th>Proj. pts / wk</th>' : ''}<th>Proj. finish</th><th title="Projected finish compared with where roster strength alone would put them">Finish vs roster</th>${hasCats ? ctx.cats.names.map(c => `<th title="Rank among the teams in this category, 1 = best">${esc(c)}</th>`).join('') : ''}</tr></thead><tbody>${powRows}</tbody></table></div></div></div>`;

    const q = s => el.querySelector(s), msg = t => { const m = q('#st-msg'); if (m) m.textContent = t; };
    const read = () => {
      const rec = ctx.rec.map(r => r.slice()), pf = ctx.pf ? ctx.pf.slice() : null;
      el.querySelectorAll('[data-r]').forEach(inp => { const [i, k] = inp.dataset.r.split(':').map(Number); rec[i][k] = Math.max(0, Math.round(+inp.value || 0)); });
      el.querySelectorAll('[data-pf]').forEach(inp => { pf[+inp.dataset.pf] = Math.max(0, +inp.value || 0); });
      return { mode: q('#st-mode') ? q('#st-mode').value : undefined, rec, pf, weeks: Math.max(0, Math.round(+q('#st-weeks').value || 0)), spots: Math.max(1, Math.min(N, Math.round(+q('#st-spots').value || ctx.spots))) };
    };
    if (q('#st-go')) q('#st-go').onclick = () => ctx.apply(read());
    if (q('#st-parse')) q('#st-parse').onclick = () => {
      const p = parseStandings(q('#st-paste').value, teams.map(t => t.name));
      if (!p.found) { msg('No team records found. Check that the team names match League Setup, or type the records in.'); return; }
      const cur = read(); Object.entries(p.rec).forEach(([i, r]) => { cur.rec[+i] = r; }); ctx.apply(Object.assign(cur, { opened: true, msg: `Read ${p.found} of ${N} records from the paste.` }));
    };
    if (q('#st-sync')) q('#st-sync').onclick = () => ctx.sync();
  }

  window.CHQStand = { Phi, matchup, simulate, parseStandings, render };
})();
