// Runs on GitHub Actions every 15 minutes (or locally: `node scanner/scan.mjs`).
// Reads config.json + data/state.json, scans Binance, writes data/latest.json + data/state.json,
// and sends Telegram alerts if TELEGRAM_TOKEN and TELEGRAM_CHAT_ID are set.
import fs from 'node:fs/promises';
import { fromKlines, analyze, sideOf } from '../lib/rsi.js';

const API = ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api1.binance.com'];
const SKIP = /^(USDC|FDUSD|TUSD|BUSD|DAI|USDP|EUR|AEUR|GBP|AUD|TRY|BRL|EURI|RLUSD|PAXG|USD1|XUSD|USDE|BFUSD)USDT$|(UP|DOWN|BULL|BEAR)USDT$/;

const readJson = async (f, d) => { try { return JSON.parse(await fs.readFile(f, 'utf8')); } catch { return d; } };
const cfg = { rsiPeriod: 14, overbought: 87, oversold: 15, hookDrop: 2, targetPct: 5, expireHours: 72, priceConfirm: false, mode: 'either', coins: 200, watchUsesClosedCandle: false, ...(await readJson('config.json', {})) };
const state = await readJson('data/state.json', {});
const port = state.port || {};
let hist = state.hist || [], sigs = state.sigs || [];
const done = new Set(state.done || []);
const alerts = [];

async function get(path) {
  let err;
  for (const b of API) {
    for (let a = 0; a < 2; a++) {
      try {
        const r = await fetch(b + path, { signal: AbortSignal.timeout(15000) });
        if (r.ok) return r.json();
        err = new Error(`${b} ${r.status}`);
        if (r.status === 451 || r.status === 403) break; // region blocked: try next host
      } catch (e) { err = e; }
      await new Promise(r => setTimeout(r, 500));
    }
  }
  throw err;
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); }));
}
const r2 = v => (v == null ? null : Math.round(v * 100) / 100);
const fmt = v => (v == null ? '–' : v.toFixed(1));

// ---- scan ----
// Only pairs Binance lists as TRADING right now (the price list still includes delisted pairs with frozen prices)
const info = await get('/api/v3/exchangeInfo?permissions=SPOT');
const live = new Set(info.symbols.filter(x => x.status === 'TRADING' && x.quoteAsset === 'USDT' && x.isSpotTradingAllowed !== false).map(x => x.symbol));
if (live.size < 50) throw new Error(`exchangeInfo returned only ${live.size} trading USDT pairs`);
const tick = await get('/api/v3/ticker/24hr');
const list = tick
  .filter(x => live.has(x.symbol) && !SKIP.test(x.symbol) && +x.quoteVolume > 0)
  .sort((a, b) => b.quoteVolume - a.quoteVolume)
  .slice(0, cfg.coins);

const rows = [];
await pool(list, 8, async x => {
  try {
    const [kd, kh] = await Promise.all([
      get(`/api/v3/klines?symbol=${x.symbol}&interval=1d&limit=300`),
      get(`/api/v3/klines?symbol=${x.symbol}&interval=4h&limit=300`),
    ]);
    rows.push({ s: x.symbol.replace(/USDT$/, ''), p: x.lastPrice.replace(/\.?0+$/, ''), c: +x.priceChangePercent, v: +x.quoteVolume, D: fromKlines(kd, cfg.rsiPeriod), H: fromKlines(kh, cfg.rsiPeriod) });
  } catch (e) { console.warn('skip', x.symbol, e.message); }
});
if (rows.length < list.length * 0.5) { console.error(`Only ${rows.length}/${list.length} coins loaded, keeping old data`); process.exit(1); }

// ---- forget coins that are no longer trading on Binance ----
const tradable = new Set([...live].map(x => x.replace(/USDT$/, '')));
for (const k of Object.keys(port)) if (!tradable.has(k)) delete port[k];
sigs = sigs.filter(x => x.res || tradable.has(x.s));

// ---- update watchlist, setups, history (same rules as the page used to run in the browser) ----
const now = Date.now();
const tfs = cfg.mode === 'daily' ? ['D'] : cfg.mode === '4h' || cfg.mode === '1d4h' ? ['H'] : ['D', 'H'];
const out = [];
for (const r of rows) {
  const p = +r.p, key = r.s;
  const d = cfg.watchUsesClosedCandle ? r.D.ser.at(-1) : r.D.live;
  const h = cfg.watchUsesClosedCandle ? r.H.ser.at(-1) : r.H.live;
  const aD = analyze(r.D, cfg), aH = analyze(r.H, cfg);
  const sd = sideOf(d, h, cfg), cur = port[key];

  for (const tf of tfs) {
    const a = tf === 'D' ? aD : aH;
    if (!a || !a.hook || (cfg.priceConfirm && !a.pc)) continue;
    // "both" mode: the other timeframe must be extreme on the same side too, so setups only come from coins the watch rule would show
    // "1d4h" mode: a 4H hook only counts while the daily is still extreme on the same side
    if (cfg.mode === '1d4h') {
      const ext = v => v != null && (a.side === 'hot' ? v >= cfg.overbought : v <= cfg.oversold);
      if (!ext(r.D.ser.at(-1)) && !ext(r.D.live)) continue;
    }
    if (cfg.mode === 'both') {
      const o = tf === 'D' ? r.H : r.D, ext = v => v != null && (a.side === 'hot' ? v >= cfg.overbought : v <= cfg.oversold);
      if (!ext(o.ser.at(-1)) && !ext(o.live)) continue;
    }
    const id = key + tf + a.side + a.pt;
    if (done.has(id)) continue;
    done.add(id);
    const stop = a.side === 'hot' ? Math.max(a.ext, p) : Math.min(a.ext, p); // live candle may already be past the closed extreme
    sigs.unshift({ id, s: key, side: a.side, kind: 'hook', tf, t: now, sp: p, peak: r2(a.peak), at: r2(a.now), stop, div: a.div, pc: a.pc });
    alerts.push(`🎯 ${key} HOOK – ${a.side === 'hot' ? 'SHORT' : 'LONG'} setup\n${tf === 'D' ? '1D' : '4H'} RSI ${fmt(a.peak)} → ${fmt(a.now)}${a.div ? ' · divergence' : ''}${a.pc ? ' · price confirmed' : ''}\nPrice $${r.p} · stop ${stop}`);
  }

  if (sd) {
    if (!cur || cur.side !== sd) {
      if (cur) hist.unshift({ s: key, side: cur.side, added: cur.added, out: now, d: r2(d), h: r2(h), peak: r2(cur.peak) });
      port[key] = { side: sd, added: now, peak: sd === 'hot' ? Math.max(d ?? 0, h ?? 0) : Math.min(d ?? 100, h ?? 100), px: p };
      alerts.push(`👀 ${key} ${sd === 'hot' ? 'OVERBOUGHT' : 'OVERSOLD'} – watching\nRSI 1D ${fmt(d)} · 4H ${fmt(h)} · $${r.p}`);
    } else {
      cur.peak = sd === 'hot' ? Math.max(cur.peak, d ?? 0, h ?? 0) : Math.min(cur.peak, d ?? 100, h ?? 100);
      cur.px = sd === 'hot' ? Math.max(cur.px ?? p, p) : Math.min(cur.px ?? p, p);
    }
  } else if (cur) {
    hist.unshift({ s: key, side: cur.side, added: cur.added, out: now, d: r2(d), h: r2(h), peak: r2(cur.peak) });
    if (!sigs.some(x => x.s === key && x.side === cur.side && x.kind === 'hook' && x.t >= cur.added)) {
      // stop = extreme of the last 12 closed 4H candles (2 days), or the extreme seen while watching, whichever is further
      const H4 = r.H, hh = Math.max(...H4.hi.slice(-12), p), ll = Math.min(...H4.lo.slice(-12), p);
      const stop = cur.side === 'hot' ? Math.max(hh, cur.px ?? p) : Math.min(ll, cur.px ?? p);
      sigs.unshift({ id: key + 'x' + now, s: key, side: cur.side, kind: 'exit', tf: '', t: now, sp: p, peak: r2(cur.peak), stop, div: false });
      alerts.push(`↩️ ${key} back inside limit – ${cur.side === 'hot' ? 'SHORT' : 'LONG'} setup\n$${r.p} · stop ${stop}`);
    }
    delete port[key];
  }

  const slim = (K, a) => ({ live: r2(K.live), prev: K.ser.slice(-5).map(r2), a: a && { side: a.side, peak: r2(a.peak), now: r2(a.now), hook: a.hook, ext: a.ext, div: a.div, pc: a.pc, pkAgo: a.pkAgo } });
  out.push({ s: key, p: r.p, c: r.c, v: Math.round(r.v), d: r2(d), h: r2(h), D: slim(r.D, aD), H: slim(r.H, aH) });
}

// ---- grade setups: Win = target reached before stop, Loss = stop broken first, Expired = neither in time ----
// Uses 15m candles since the signal, so wicks count. If one candle touches both, it counts as a Loss (safe side).
const tgtPct = cfg.targetPct ?? 5, expH = cfg.expireHours ?? 72;
await pool(sigs.filter(x => !x.res), 4, async x => {
  const H = x.side === 'hot', tgt = x.sp * (H ? 1 - tgtPct / 100 : 1 + tgtPct / 100);
  let k;
  try { k = await get(`/api/v3/klines?symbol=${x.s}USDT&interval=15m&startTime=${x.t}&limit=1000`); } catch { return; }
  let mf = x.mf ?? 0, ma = x.ma ?? 0;
  for (const c of k) {
    const hi = +c[2], lo = +c[3];
    const fav = H ? (x.sp - lo) / x.sp * 100 : (hi - x.sp) / x.sp * 100;
    const adv = H ? (hi - x.sp) / x.sp * 100 : (x.sp - lo) / x.sp * 100;
    mf = Math.max(mf, fav); ma = Math.max(ma, adv);
    const stopHit = x.stop != null && (H ? hi > x.stop : lo < x.stop);
    const tgtHit = H ? lo <= tgt : hi >= tgt;
    if (stopHit || tgtHit) {
      x.res = stopHit ? 'loss' : 'win';
      x.rt = c[0] + 15 * 60000;
      x.rp = +(stopHit ? x.stop : tgt).toPrecision(6);
      break;
    }
  }
  x.mf = r2(mf); x.ma = r2(ma); x.tgt = +tgt.toPrecision(6);
  if (!x.res && now - x.t > expH * 3600000) { x.res = 'expired'; x.rt = now; x.rp = k.length ? +k.at(-1)[4] : null; }
  if (x.res) {
    const pct = x.rp ? (H ? (x.sp - x.rp) : (x.rp - x.sp)) / x.sp * 100 : 0;
    x.pnl = r2(pct);
    alerts.push(`${x.res === 'win' ? '✅ WIN' : x.res === 'loss' ? '❌ LOSS' : '⌛ EXPIRED'} ${x.s} ${H ? 'short' : 'long'} (${x.kind === 'hook' ? (x.tf === 'D' ? '1D' : '4H') + ' hook' : 'exit'})\nEntry ${x.sp} → ${x.rp ?? '–'} (${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%) · best +${x.mf}% · worst -${x.ma}%`);
  }
});

hist = hist.slice(0, 300);
sigs = [...sigs.filter(x => !x.res), ...sigs.filter(x => x.res)].slice(0, 300);
out.sort((a, b) => b.v - a.v);

await fs.mkdir('data', { recursive: true });
await fs.writeFile('data/latest.json', JSON.stringify({ updated: now, cfg, count: out.length, rows: out }));
await fs.writeFile('data/state.json', JSON.stringify({ updated: now, port, hist, sigs, done: [...done].slice(-1500) }, null, 1));
console.log(`Scanned ${out.length} coins · watching ${Object.keys(port).length} · ${alerts.length} alerts`);

// ---- Telegram (optional) ----
const { TELEGRAM_TOKEN: tok, TELEGRAM_CHAT_ID: chat } = process.env;
if (tok && chat && alerts.length) {
  for (let i = 0; i < alerts.length; i += 15) {
    const text = alerts.slice(i, i + 15).join('\n\n');
    try {
      const r = await fetch(`https://api.telegram.org/bot${tok}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
      });
      if (!r.ok) console.warn('Telegram', r.status, await r.text());
    } catch (e) { console.warn('Telegram failed', e.message); }
  }
}
