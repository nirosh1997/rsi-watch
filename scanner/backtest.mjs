// Backtest of the RSI hook strategy on Binance history. Runs on GitHub Actions ("RSI backtest" workflow).
// Writes backtest/REPORT.md, backtest/results.json and backtest/trades.csv (trades of the main rule).
//
// How a trade is simulated (same rules as the live scanner, closed candles only, no look-ahead):
//   - RSI is Wilder's RSI on closed candles.
//   - A "run" starts when RSI goes past the limit; the peak is tracked while it stays there.
//   - A hook fires once per run, on the first closed candle where RSI is still past the limit
//     but has dropped `hookDrop` points from the run's peak (and the rule's extra condition holds).
//   - Entry = close of that candle. Stop = extreme price of the run. Target = entry ± target %.
//   - Graded on 1h candles after entry: stop first (or both in one candle) = Loss, target first = Win,
//     neither within `expireHours` = Expired at the last close. A 0.1% round-trip fee is taken off every trade.
import fs from 'node:fs/promises';
import { rsiSeries } from '../lib/rsi.js';

const YEARS = +(process.env.YEARS || 5);
const MAXCOINS = +(process.env.COINS || 9999);
const CONC = +(process.env.CONCURRENCY || 6);
const HOOK = 2, EXPIRE_H = 72, FEE = 0.1, TARGETS = [3, 5, 8, 10];
const API = ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api1.binance.com'];
const SKIP = /^(USDC|FDUSD|TUSD|BUSD|DAI|USDP|EUR|AEUR|GBP|AUD|TRY|BRL|EURI|RLUSD|PAXG|USD1|XUSD|USDE|BFUSD)USDT$|(UP|DOWN|BULL|BEAR)USDT$/;
const H4 = 4 * 3600e3, D1 = 24 * 3600e3, H1 = 3600e3;

// Rules to compare. tf: which chart the hook is on. cond: extra condition at the hook.
const VARIANTS = [
  { id: 'p14_80_1d4h', label: 'RSI(14) 80/20 · 1D watch + 4H entry (proposed)', period: 14, ob: 80, os: 20, rule: '1d4h' },
  { id: 'p14_80_both', label: 'RSI(14) 80/20 · both (current)', period: 14, ob: 80, os: 20, rule: 'both' },
  { id: 'p14_80_4h', label: 'RSI(14) 80/20 · any 4H hook', period: 14, ob: 80, os: 20, rule: '4h' },
  { id: 'p14_80_1d', label: 'RSI(14) 80/20 · any 1D hook', period: 14, ob: 80, os: 20, rule: '1d' },
  { id: 'p14_75_1d4h', label: 'RSI(14) 75/25 · 1D watch + 4H entry', period: 14, ob: 75, os: 25, rule: '1d4h' },
  { id: 'p14_85_1d4h', label: 'RSI(14) 85/15 · 1D watch + 4H entry', period: 14, ob: 85, os: 15, rule: '1d4h' },
  { id: 'p6_80_1d4h', label: 'RSI(6) 80/20 · 1D watch + 4H entry', period: 6, ob: 80, os: 20, rule: '1d4h' },
  { id: 'p6_87_1d4h', label: 'RSI(6) 87/15 · 1D watch + 4H entry', period: 6, ob: 87, os: 15, rule: '1d4h' },
  { id: 'p6_90_1d4h', label: 'RSI(6) 90/10 · 1D watch + 4H entry', period: 6, ob: 90, os: 10, rule: '1d4h' },
  { id: 'p6_90_4h', label: 'RSI(6) 90/10 · any 4H hook', period: 6, ob: 90, os: 10, rule: '4h' },
];
const MAIN = 'p14_80_1d4h';

// Trailing-stop exits, tested on the two most useful rules. Max hold 14 days, then close at market.
// be: move the stop to entry (+fee) once price is `be`% in profit. act/trail: once `act`% in profit,
// keep the stop `trail`% behind the best price. tp: optional fixed target on top.
const TRAIL_RULES = ['p14_80_1d4h', 'p14_75_1d4h'];

// Entry type x risk:reward. Limit orders wait FILL_H hours for a pullback toward the stop, else no trade.
// k = how far toward the stop the limit sits (0.5 = halfway between hook close and stop).
const FILL_H = 24, RR_MAX_H = 14 * 24;
const ENTRIES = [
  { id: 'mkt', label: 'Market at hook close' },
  { id: 'lim25', label: 'Limit 25% toward stop', k: 0.25 },
  { id: 'lim50', label: 'Limit 50% toward stop', k: 0.5 },
  { id: 'lim2', label: 'Limit 2% better price', pct: 2 },
];
const RRS = [2, 3];
const TRAIL_MAX_H = 14 * 24;
const EXITS = [
  { id: 'fx5', label: 'Fixed 5% target (now)', tp: 5, maxH: EXPIRE_H },
  { id: 'be3_tp8', label: 'Breakeven at +3%, target 8%', be: 3, tp: 8, maxH: EXPIRE_H },
  { id: 'tr3_3', label: 'Trail 3% after +3%', act: 3, trail: 3 },
  { id: 'tr3_5', label: 'Trail 5% after +3%', act: 3, trail: 5 },
  { id: 'tr5_5', label: 'Trail 5% after +5%', act: 5, trail: 5 },
  { id: 'be3_tr5_8', label: 'Breakeven at +3%, trail 8% after +5%', be: 3, act: 5, trail: 8 },
  { id: 'tr5_10', label: 'Trail 10% after +5%', act: 5, trail: 10 },
  { id: 'be5_tr10_20', label: 'Breakeven at +5%, trail 10% after +10%, target 30%', be: 5, act: 10, trail: 10, tp: 30 },
];

// ---------- data ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(path) {
  let err;
  for (let attempt = 0; attempt < 6; attempt++) {
    for (const b of API) {
      try {
        const r = await fetch(b + path, { signal: AbortSignal.timeout(30000) });
        if (r.ok) return r.json();
        if (r.status === 429 || r.status === 418) { await sleep((+r.headers.get('retry-after') || 30) * 1000); continue; }
        err = new Error(`${b} ${r.status}`);
        if (r.status === 451 || r.status === 403) continue;
        if (r.status === 400) throw err;
      } catch (e) { err = e; if (String(e.message).includes(' 400')) throw e; }
    }
    await sleep(1000 * (attempt + 1));
  }
  throw err;
}
async function klines(sym, iv, start) {
  const out = [];
  let t = start;
  const end = Date.now();
  while (t < end) {
    const k = await get(`/api/v3/klines?symbol=${sym}&interval=${iv}&startTime=${t}&limit=1000`);
    if (!k.length || k.at(-1)[0] < t) break; // no progress: stop
    out.push(...k);
    t = k.at(-1)[0] + 1;
    if (k.length < 1000) break;
  }
  // drop the candle that is still forming
  const step = iv === '1d' ? D1 : iv === '4h' ? H4 : H1;
  while (out.length && out.at(-1)[0] + step > end) out.pop();
  return { o: out.map(x => x[0]), h: out.map(x => +x[2]), l: out.map(x => +x[3]), c: out.map(x => +x[4]) };
}

// ---------- strategy ----------
// Hook detector: returns { i, side, runStart } for each fired hook. cond(i, side) adds the rule's extra filter.
function hooks(ser, ob, os, cond) {
  const out = [];
  for (const side of ['hot', 'cold']) {
    const H = side === 'hot', inz = v => v != null && (H ? v >= ob : v <= os);
    let start = -1, pk = -1, fired = false;
    for (let i = 0; i < ser.length; i++) {
      const v = ser[i];
      if (!inz(v)) { start = -1; continue; }
      if (start < 0) { start = i; pk = i; fired = false; continue; }
      if (H ? v > ser[pk] : v < ser[pk]) pk = i;
      const drop = H ? ser[pk] - v : v - ser[pk];
      if (!fired && pk < i && drop >= HOOK && cond(i, side)) { fired = true; out.push({ i, side, runStart: start }); }
    }
  }
  return out;
}
// index of the last closed candle of series `o` (step) at time T
function lastClosed(o, step, T) {
  let lo = 0, hi = o.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (o[m] + step <= T) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}
function firstFrom(o, T) {
  let lo = 0, hi = o.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (o[m] < T) lo = m + 1; else hi = m; }
  return lo;
}
function grade(h1, t0, side, sp, stop, tgtPct) {
  const H = side === 'hot', tgt = sp * (H ? 1 - tgtPct / 100 : 1 + tgtPct / 100);
  let i = firstFrom(h1.o, t0);
  if (i >= h1.o.length) return null;
  const endT = t0 + EXPIRE_H * H1;
  let mf = 0, ma = 0, last = i;
  for (; i < h1.o.length && h1.o[i] < endT; i++) {
    const hi = h1.h[i], lo = h1.l[i];
    mf = Math.max(mf, H ? (sp - lo) / sp * 100 : (hi - sp) / sp * 100);
    ma = Math.max(ma, H ? (hi - sp) / sp * 100 : (sp - lo) / sp * 100);
    last = i;
    if (H ? hi > stop : lo < stop) return { res: 'loss', pnl: (H ? sp - stop : stop - sp) / sp * 100 - FEE, hold: (h1.o[i] + H1 - t0) / H1, mf, ma };
    if (H ? lo <= tgt : hi >= tgt) return { res: 'win', pnl: tgtPct - FEE, hold: (h1.o[i] + H1 - t0) / H1, mf, ma };
  }
  if (h1.o[last] + H1 < endT) return null; // not enough history yet (trade still open)
  const px = h1.c[last];
  return { res: 'expired', pnl: (H ? sp - px : px - sp) / sp * 100 - FEE, hold: EXPIRE_H, mf, ma };
}

// Trailing exit on 1h candles. Order inside a candle is unknown, so it is graded on the safe side:
// the stop from before the candle is checked first, then the candle's best price moves the stop for the next candle.
function gradeExit(h1, t0, side, sp, stop0, ex) {
  const H = side === 'hot', maxH = ex.maxH ?? TRAIL_MAX_H;
  let i = firstFrom(h1.o, t0);
  if (i >= h1.o.length) return null;
  const endT = t0 + maxH * H1, tgt = ex.tp ? sp * (H ? 1 - ex.tp / 100 : 1 + ex.tp / 100) : null;
  let stop = stop0, best = sp, mf = 0, ma = 0, last = i;
  const pct = px => (H ? sp - px : px - sp) / sp * 100;
  for (; i < h1.o.length && h1.o[i] < endT; i++) {
    const hi = h1.h[i], lo = h1.l[i];
    mf = Math.max(mf, H ? (sp - lo) / sp * 100 : (hi - sp) / sp * 100);
    ma = Math.max(ma, H ? (hi - sp) / sp * 100 : (sp - lo) / sp * 100);
    last = i;
    if (H ? hi >= stop : lo <= stop) { const p = pct(stop) - FEE; return { res: p > 0 ? 'win' : 'loss', pnl: p, hold: (h1.o[i] + H1 - t0) / H1, mf, ma }; }
    if (tgt != null && (H ? lo <= tgt : hi >= tgt)) return { res: 'win', pnl: ex.tp - FEE, hold: (h1.o[i] + H1 - t0) / H1, mf, ma };
    best = H ? Math.min(best, lo) : Math.max(best, hi);
    const gain = pct(best);
    if (ex.be != null && gain >= ex.be) stop = H ? Math.min(stop, sp * (1 - FEE / 100)) : Math.max(stop, sp * (1 + FEE / 100));
    if (ex.act != null && gain >= ex.act) { const ts = H ? best * (1 + ex.trail / 100) : best * (1 - ex.trail / 100); stop = H ? Math.min(stop, ts) : Math.max(stop, ts); }
  }
  if (h1.o[last] + H1 < endT) return null;
  const p = pct(h1.c[last]) - FEE;
  return { res: 'expired', pnl: p, hold: maxH, mf, ma };
}

// Entry (market or limit) + fixed risk:reward exit on 1h candles, graded on the safe side:
// in the candle a limit fills, only the stop is checked (a target hit in that same candle is not counted).
function gradeRR(h1, t0, side, ref, stop, en, rr) {
  const H = side === 'hot';
  let i = firstFrom(h1.o, t0);
  if (i >= h1.o.length) return null;
  let entry = ref, f = i;
  if (en.k != null || en.pct != null) {
    entry = en.k != null ? ref + en.k * (stop - ref) : ref * (H ? 1 + en.pct / 100 : 1 - en.pct / 100);
    if (H ? entry >= stop : entry <= stop) return { res: 'nofill' };
    const fillEnd = t0 + FILL_H * H1;
    while (f < h1.o.length && h1.o[f] < fillEnd && !(H ? h1.h[f] >= entry : h1.l[f] <= entry)) f++;
    if (f >= h1.o.length) return null;
    if (h1.o[f] >= fillEnd) return { res: 'nofill' };
  }
  const risk = Math.abs(stop - entry) / entry * 100;
  if (risk < 0.2) return { res: 'nofill' };
  const tgt = H ? entry - rr * (stop - entry) : entry + rr * (entry - stop);
  const t1 = h1.o[f], endT = t1 + RR_MAX_H * H1, limit = en.k != null || en.pct != null;
  const out = (res, px, k) => { const pnl = (H ? entry - px : px - entry) / entry * 100 - FEE; return { res, pnl, R: pnl / risk, risk, entry, hold: (h1.o[k] + H1 - t0) / H1 }; };
  let last = f;
  for (let k = f; k < h1.o.length && h1.o[k] < endT; k++) {
    last = k;
    if (H ? h1.h[k] >= stop : h1.l[k] <= stop) return out('loss', stop, k);
    if (limit && k === f) continue;
    if (H ? h1.l[k] <= tgt : h1.h[k] >= tgt) return out('win', tgt, k);
  }
  if (h1.o[last] + H1 < endT) return null;
  return out('expired', h1.c[last], last);
}

function simulate(sym, d, h4, h1) {
  const trades = [];
  const rsiCache = {};
  const R = p => rsiCache[p] ??= { d: rsiSeries(d.c, p), h: rsiSeries(h4.c, p) };
  for (const v of VARIANTS) {
    const { d: rd, h: rh } = R(v.period);
    const ext = (val, side) => val != null && (side === 'hot' ? val >= v.ob : val <= v.os);
    const sigs = [];
    // 4H hooks
    if (v.rule !== '1d') {
      const cond = v.rule === '4h' ? () => true : (i, side) => { const j = lastClosed(d.o, D1, h4.o[i] + H4); return j >= 0 && ext(rd[j], side); };
      for (const s of hooks(rh, v.ob, v.os, cond)) sigs.push({ tf: '4H', t: h4.o[s.i] + H4, side: s.side, sp: h4.c[s.i], hi: h4.h, lo: h4.l, a: s.runStart, b: s.i, peak: rh[s.i] });
    }
    // 1D hooks
    if (v.rule === '1d' || v.rule === 'both') {
      const cond = v.rule === '1d' ? () => true : (i, side) => { const j = lastClosed(h4.o, H4, d.o[i] + D1); return j >= 0 && ext(rh[j], side); };
      for (const s of hooks(rd, v.ob, v.os, cond)) sigs.push({ tf: '1D', t: d.o[s.i] + D1, side: s.side, sp: d.c[s.i], hi: d.h, lo: d.l, a: s.runStart, b: s.i });
    }
    for (const s of sigs) {
      const H = s.side === 'hot';
      let ext2 = H ? -Infinity : Infinity;
      for (let k = s.a; k <= s.b; k++) ext2 = H ? Math.max(ext2, s.hi[k]) : Math.min(ext2, s.lo[k]);
      const stop = H ? Math.max(ext2, s.sp) : Math.min(ext2, s.sp);
      const risk = Math.abs(stop - s.sp) / s.sp * 100;
      for (const tp of TARGETS) {
        const g = grade(h1, s.t, s.side, s.sp, stop, tp);
        if (g) trades.push({ v: v.id, tp, sym, tf: s.tf, side: s.side, t: s.t, sp: s.sp, stop, risk, ...g });
      }
      if (TRAIL_RULES.includes(v.id)) for (const en of ENTRIES) for (const rr of RRS) {
        const g = gradeRR(h1, s.t, s.side, s.sp, stop, en, rr);
        if (g) trades.push({ v: v.id, tp: `${en.id}_rr${rr}`, sym, tf: s.tf, side: s.side, t: s.t, sp: g.entry ?? s.sp, stop, risk: g.risk ?? risk, mf: 0, ma: 0, hold: 0, pnl: 0, ...g });
      }
      if (TRAIL_RULES.includes(v.id)) for (const ex of EXITS) {
        const g = gradeExit(h1, s.t, s.side, s.sp, stop, ex);
        if (g) trades.push({ v: v.id, tp: ex.id, sym, tf: s.tf, side: s.side, t: s.t, sp: s.sp, stop, risk, ...g });
      }
    }
  }
  return trades;
}

// ---------- run ----------
const start = Date.now() - YEARS * 365 * D1;
const info = await get('/api/v3/exchangeInfo?permissions=SPOT');
const tick = await get('/api/v3/ticker/24hr');
const vol = Object.fromEntries(tick.map(x => [x.symbol, +x.quoteVolume]));
const syms = info.symbols.filter(x => x.status === 'TRADING' && x.quoteAsset === 'USDT' && !SKIP.test(x.symbol))
  .map(x => x.symbol).sort((a, b) => (vol[b] || 0) - (vol[a] || 0)).slice(0, MAXCOINS);
console.log(`Backtesting ${syms.length} coins over ${YEARS} years`);

const all = [];
let done = 0, failed = [];
const t0 = Date.now();
let idx = 0;
await Promise.all(Array.from({ length: CONC }, async () => {
  while (idx < syms.length) {
    const sym = syms[idx++];
    try {
      const d = await klines(sym, '1d', start - 60 * D1);
      const h4 = await klines(sym, '4h', start - 30 * D1);
      if (d.c.length < 40 || h4.c.length < 60) { done++; continue; }
      const h1 = await klines(sym, '1h', Math.max(start, h4.o[0]));
      all.push(...simulate(sym.replace(/USDT$/, ''), d, h4, h1).filter(x => x.t >= start));
    } catch (e) { failed.push(sym); console.warn('fail', sym, e.message); }
    if (++done % 25 === 0) console.log(`${done}/${syms.length} coins · ${all.length} graded trades · ${Math.round((Date.now() - t0) / 1000)}s`);
  }
}));

// ---------- report ----------
const stat = list => {
  const w = list.filter(x => x.res === 'win').length, l = list.filter(x => x.res === 'loss').length, e = list.length - w - l;
  const pos = list.filter(x => x.pnl > 0).reduce((a, x) => a + x.pnl, 0), neg = -list.filter(x => x.pnl < 0).reduce((a, x) => a + x.pnl, 0);
  const sum = list.reduce((a, x) => a + x.pnl, 0);
  const med = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };
  return {
    n: list.length, win: w, loss: l, exp: e,
    winRate: w + l ? w / (w + l) * 100 : null,
    hitRate: list.length ? w / list.length * 100 : null,
    avg: list.length ? sum / list.length : null,
    pf: neg ? pos / neg : null,
    medRisk: med(list.map(x => x.risk)),
    medHold: med(list.map(x => x.hold)),
  };
};
const results = { generated: new Date().toISOString(), years: YEARS, coins: syms.length, failed, fee: FEE, expireHours: EXPIRE_H, hookDrop: HOOK, targets: TARGETS, variants: [] };
for (const v of VARIANTS) {
  const row = { ...v, byTarget: {} };
  for (const tp of TARGETS) {
    const L = all.filter(x => x.v === v.id && x.tp === tp);
    row.byTarget[tp] = { all: stat(L), short: stat(L.filter(x => x.side === 'hot')), long: stat(L.filter(x => x.side === 'cold')) };
  }
  const L5 = all.filter(x => x.v === v.id && x.tp === 5), years = {};
  for (const x of L5) (years[new Date(x.t).getUTCFullYear()] ??= []).push(x);
  row.byYear5 = Object.fromEntries(Object.entries(years).map(([y, l]) => [y, stat(l)]));
  results.variants.push(row);
}

results.exits = TRAIL_RULES.map(id => ({ id, label: VARIANTS.find(v => v.id === id).label, byExit: Object.fromEntries(EXITS.map(ex => {
  const L = all.filter(x => x.v === id && x.tp === ex.id), yrs = {};
  for (const x of L) (yrs[new Date(x.t).getUTCFullYear()] ??= []).push(x);
  return [ex.id, { label: ex.label, all: stat(L), short: stat(L.filter(x => x.side === 'hot')), long: stat(L.filter(x => x.side === 'cold')), byYear: Object.fromEntries(Object.entries(yrs).map(([y, l]) => [y, stat(l)])) }];
})) }));
const f1 = v => v == null ? '–' : v.toFixed(1);
const sg = v => v == null ? '–' : (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
let md = `# RSI hook backtest\n\nGenerated ${results.generated} · ${YEARS} years · ${syms.length} Binance USDT coins (currently trading) · hook drop ${HOOK} pts · expiry ${EXPIRE_H}h · ${FEE}% fee per trade.\n\n`;
md += `Win rate = wins ÷ (wins + losses). Avg = average result per trade after fee, including expired trades. PF = profit factor (total gains ÷ total losses). Risk = median distance from entry to stop.\n\n`;
for (const tp of TARGETS) {
  md += `## Target ${tp}%\n\n| Rule | Trades | Win rate | Avg / trade | PF | Shorts avg | Longs avg | Median risk | Median hold |\n|---|---|---|---|---|---|---|---|---|\n`;
  for (const r of results.variants) {
    const s = r.byTarget[tp];
    md += `| ${r.label} | ${s.all.n} | ${f1(s.all.winRate)}% | ${sg(s.all.avg)} | ${s.all.pf ? s.all.pf.toFixed(2) : '–'} | ${sg(s.short.avg)} (${s.short.n}) | ${sg(s.long.avg)} (${s.long.n}) | ${f1(s.all.medRisk)}% | ${f1(s.all.medHold)}h |\n`;
  }
  md += '\n';
}
const yrs = [...new Set(results.variants.flatMap(r => Object.keys(r.byYear5)))].sort();
md += `## By year, target 5% (avg per trade, trade count)\n\n| Rule | ${yrs.join(' | ')} |\n|---|${yrs.map(() => '---').join('|')}|\n`;
for (const r of results.variants) md += `| ${r.label} | ${yrs.map(y => r.byYear5[y] ? `${sg(r.byYear5[y].avg)} (${r.byYear5[y].n})` : '–').join(' | ')} |\n`;
for (const r of results.exits) {
  md += `\n## Exits compared · ${r.label}\n\n| Exit | Trades | Win rate | Avg / trade | PF | Shorts avg | Longs avg | Median hold |\n|---|---|---|---|---|---|---|---|\n`;
  for (const ex of EXITS) { const e = r.byExit[ex.id]; md += `| ${ex.label} | ${e.all.n} | ${f1(e.all.winRate)}% | ${sg(e.all.avg)} | ${e.all.pf ? e.all.pf.toFixed(2) : '–'} | ${sg(e.short.avg)} | ${sg(e.long.avg)} | ${f1(e.all.medHold)}h |\n`; }
  const ey = [...new Set(EXITS.flatMap(ex => Object.keys(r.byExit[ex.id].byYear)))].sort();
  md += `\nBy year (avg per trade):\n\n| Exit | ${ey.join(' | ')} |\n|---|${ey.map(() => '---').join('|')}|\n`;
  for (const ex of EXITS) md += `| ${ex.label} | ${ey.map(y => r.byExit[ex.id].byYear[y] ? sg(r.byExit[ex.id].byYear[y].avg) : '–').join(' | ')} |\n`;
}
const rstat = list => {
  const f = list.filter(x => x.res !== 'nofill'), w = f.filter(x => x.res === 'win').length, l = f.filter(x => x.res === 'loss').length;
  const pos = f.filter(x => x.R > 0).reduce((a, x) => a + x.R, 0), neg = -f.filter(x => x.R < 0).reduce((a, x) => a + x.R, 0);
  return { signals: list.length, filled: f.length, win: w, loss: l, exp: f.length - w - l, winRate: w + l ? w / (w + l) * 100 : null, avgR: f.length ? f.reduce((a, x) => a + x.R, 0) / f.length : null, avgPct: f.length ? f.reduce((a, x) => a + x.pnl, 0) / f.length : null, pf: neg ? pos / neg : null, medRisk: f.length ? [...f.map(x => x.risk)].sort((a, b) => a - b)[f.length >> 1] : null };
};
results.rr = TRAIL_RULES.map(id => ({ id, label: VARIANTS.find(v => v.id === id).label, rows: ENTRIES.flatMap(en => RRS.map(rr => {
  const L = all.filter(x => x.v === id && x.tp === `${en.id}_rr${rr}`);
  return { entry: en.label, rr, all: rstat(L), short: rstat(L.filter(x => x.side === 'hot')), long: rstat(L.filter(x => x.side === 'cold')) };
})) }));
for (const r of results.rr) {
  md += `\n## Limit entries and risk:reward · ${r.label}\n\nR = result in units of risk (a full stop-out is -1R). Avg R above 0 means the setup made money.\n\n| Entry | R:R | Signals | Filled | Win rate | Avg R | Shorts avg R | Longs avg R | PF | Median risk |\n|---|---|---|---|---|---|---|---|---|---|\n`;
  for (const x of r.rows) md += `| ${x.entry} | 1:${x.rr} | ${x.all.signals} | ${x.all.filled} (${x.all.signals ? Math.round(x.all.filled / x.all.signals * 100) : 0}%) | ${f1(x.all.winRate)}% | ${x.all.avgR == null ? '–' : x.all.avgR.toFixed(2)} | ${x.short.avgR == null ? '–' : x.short.avgR.toFixed(2)} | ${x.long.avgR == null ? '–' : x.long.avgR.toFixed(2)} | ${x.all.pf ? x.all.pf.toFixed(2) : '–'} | ${f1(x.all.medRisk)}% |\n`;
}
md += `\nCaveats: only coins still trading today are included (delisted coins are missing, which flatters longs). Signals across coins are not independent (many fire in the same crash or rally). Spot prices are used for shorts as a stand-in for futures. Past results do not guarantee future results.\n`;

await fs.mkdir('backtest', { recursive: true });
await fs.writeFile('backtest/results.json', JSON.stringify(results, null, 1));
await fs.writeFile('backtest/REPORT.md', md);
const main = all.filter(x => x.v === MAIN).sort((a, b) => a.t - b.t);
await fs.writeFile('backtest/trades.csv', 'time_utc,coin,tf,side,exit,entry,stop,risk_pct,result,pnl_pct,hold_h,best_pct,worst_pct,R\n' +
  main.map(x => [new Date(x.t).toISOString().slice(0, 16), x.sym, x.tf, x.side === 'hot' ? 'short' : 'long', x.tp, x.sp, x.stop, x.risk.toFixed(2), x.res, (x.pnl ?? 0).toFixed(2), x.hold, (x.mf ?? 0).toFixed(2), (x.ma ?? 0).toFixed(2), x.R == null ? '' : x.R.toFixed(3)].join(',')).join('\n') + '\n');
console.log(`Done: ${all.length} graded trades, ${failed.length} coins failed, ${Math.round((Date.now() - t0) / 60000)} min`);
