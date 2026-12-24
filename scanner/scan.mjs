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
const msgs = [];

// ---- Telegram cards (HTML) ----
const px = v => v == null ? '–' : (+(+v).toPrecision(5)).toLocaleString('en-US', { maximumFractionDigits: 10, useGrouping: false });
const pc = (v, base) => { const x = (v - base) / base * 100; return (x >= 0 ? '+' : '') + x.toFixed(1) + '%'; };
const esc = t => String(t).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const tv = s => `https://www.tradingview.com/chart/?symbol=BINANCE:${s}USDT`;
const when = t => new Date(t).toLocaleString('en-GB', { timeZone: 'Asia/Colombo', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
function signalCard(x) {
  const L = x.side === 'cold', risk = Math.abs(x.stop - x.sp) / x.sp * 100;
  const maxLev = Math.max(1, Math.min(20, Math.floor(90 / risk))); // keeps liquidation beyond the stop
  return [
    `${L ? '🟢' : '🔴'} <b>${L ? 'LONG' : 'SHORT'} · ${esc(x.s)}/USDT</b>`,
    `<i>4H RSI hook ${fmt(x.peak)} → ${fmt(x.at)} · 1D RSI ${fmt(x.d1)}</i>${x.div ? ' · ⚡ divergence' : ''}`,
    ``,
    `<pre>`,
    ...(() => {
      const rows = [['Entry', x.sp, ''], ['TP1', x.tps[0], '1R'], ['TP2', x.tps[1], '2R'], ['TP3', x.tps[2], '3R'], ['Stop', x.stop, '']];
      const w = Math.max(...rows.map(r => px(r[1]).length));
      return rows.map(([n, v, m]) => `${n.padEnd(6)}${px(v).padStart(w)}${n === 'Entry' ? '' : '  ' + pc(v, x.sp).padStart(6)}${m ? '  ' + m : ''}`);
    })(),
    `</pre>`,
    `⚖️ Risk:Reward <b>1:3</b> · risk ${risk.toFixed(1)}% to stop`,
    `🧮 Size so a stop-out costs ≤2% of balance · leverage max <b>${maxLev}x</b>`,
    `🕒 ${when(x.t)} · <a href="${tv(x.s)}">Chart</a>`,
  ].join('\n');
}
function tpCard(x, n) {
  return `🎯 <b>${esc(x.s)} TP${n} hit</b> (+${n}R) at ${px(x.tps[n - 1])}${n < 3 ? `\nNext: TP${n + 1} ${px(x.tps[n])} · stop ${px(x.stop)}` : ''}`;
}
function closeCard(x) {
  const head = x.res === 'win' ? `🏆 <b>${esc(x.s)} closed at TP3</b> · <b>+3R</b>` : x.res === 'loss' ? `🛑 <b>${esc(x.s)} stop hit</b> · <b>-1R</b>${x.hit ? ` (had reached TP${x.hit})` : ''}` : `⌛ <b>${esc(x.s)} closed after ${Math.round((cfg.expireHours ?? 336) / 24)} days</b> · <b>${x.R >= 0 ? '+' : ''}${x.R}R</b>`;
  return `${head}\n${x.side === 'cold' ? 'Long' : 'Short'} ${px(x.sp)} → ${px(x.rp)} (${pc(x.rp, x.sp).replace(/^[+-]/, m => x.side === 'hot' ? (m === '+' ? '-' : '+') : m)})`;
}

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
    // "1d4h" mode: a 4H hook only counts while the daily is still extreme on the same side
    if (cfg.mode === '1d4h') {
      const ext = v => v != null && (a.side === 'hot' ? v >= cfg.overbought : v <= cfg.oversold);
      if (!ext(r.D.ser.at(-1)) && !ext(r.D.live)) continue;
    }
    // "both" mode: the other timeframe must be extreme on the same side too
    if (cfg.mode === 'both') {
      const o = tf === 'D' ? r.H : r.D, ext = v => v != null && (a.side === 'hot' ? v >= cfg.overbought : v <= cfg.oversold);
      if (!ext(o.ser.at(-1)) && !ext(o.live)) continue;
    }
    const id = key + tf + a.side + a.pt;
    if (done.has(id)) continue;
    done.add(id);
    // one trade per coin: skip while this coin already has an open trade
    if (sigs.some(x => x.s === key && !x.res)) { console.log('skip, already open:', key); continue; }
    const stop = a.side === 'hot' ? Math.max(a.ext, p) : Math.min(a.ext, p); // live candle may already be past the closed extreme
    const risk = Math.abs(stop - p);
    if (risk / p * 100 < (cfg.minRiskPct ?? 0.5)) { console.log('skip, stop too close:', key); continue; }
    const dir = a.side === 'hot' ? -1 : 1;
    const tps = [1, 2, 3].map(m => p + dir * m * risk * (cfg.rr ?? 3) / 3);
    if (tps.some(t => t <= 0)) { console.log('skip, target below zero:', key); continue; }
    const sig = { id, s: key, side: a.side, kind: 'hook', tf, t: now, sp: p, peak: r2(a.peak), at: r2(a.now), d1: r2(r.D.live), stop, tps, hit: 0, div: a.div, pc: a.pc };
    sigs.unshift(sig);
    msgs.push({ sig, text: signalCard(sig) });
  }

  if (sd) {
    if (!cur || cur.side !== sd) {
      if (cur) hist.unshift({ s: key, side: cur.side, added: cur.added, out: now, d: r2(d), h: r2(h), peak: r2(cur.peak) });
      port[key] = { side: sd, added: now, peak: sd === 'hot' ? Math.max(d ?? 0, h ?? 0) : Math.min(d ?? 100, h ?? 100), px: p };
    } else {
      cur.peak = sd === 'hot' ? Math.max(cur.peak, d ?? 0, h ?? 0) : Math.min(cur.peak, d ?? 100, h ?? 100);
      cur.px = sd === 'hot' ? Math.max(cur.px ?? p, p) : Math.min(cur.px ?? p, p);
    }
  } else if (cur) {
    hist.unshift({ s: key, side: cur.side, added: cur.added, out: now, d: r2(d), h: r2(h), peak: r2(cur.peak) });
    delete port[key];
  }

  const slim = (K, a) => ({ live: r2(K.live), prev: K.ser.slice(-5).map(r2), a: a && { side: a.side, peak: r2(a.peak), now: r2(a.now), hook: a.hook, ext: a.ext, div: a.div, pc: a.pc, pkAgo: a.pkAgo } });
  out.push({ s: key, p: r.p, c: r.c, v: Math.round(r.v), d: r2(d), h: r2(h), D: slim(r.D, aD), H: slim(r.H, aH) });
}

// ---- follow open trades: TP1/TP2/TP3 and stop on 15m candles since the signal ----
// Strict 1:3: the trade closes at TP3 (+3R) or at the stop (-1R); TP1/TP2 are progress marks.
// If one candle touches both the stop and a target, the stop counts (safe side).
const expH = cfg.expireHours ?? 336;
await pool(sigs.filter(x => !x.res && x.tps), 4, async x => {
  const H = x.side === 'hot', R = Math.abs(x.stop - x.sp);
  let k;
  try { k = await get(`/api/v3/klines?symbol=${x.s}USDT&interval=15m&startTime=${x.lc ?? x.t}&limit=1000`); } catch { return; }
  const before = x.hit;
  for (const c of k) {
    if (c[0] + 15 * 60000 > now) break; // only closed candles
    const hi = +c[2], lo = +c[3];
    x.lc = c[0] + 15 * 60000;
    x.mf = r2(Math.max(x.mf ?? 0, (H ? x.sp - lo : hi - x.sp) / R));
    x.ma = r2(Math.max(x.ma ?? 0, (H ? hi - x.sp : x.sp - lo) / R));
    if (H ? hi >= x.stop : lo <= x.stop) { x.res = 'loss'; x.rp = x.stop; x.rt = x.lc; break; }
    while (x.hit < 3 && (H ? lo <= x.tps[x.hit] : hi >= x.tps[x.hit])) x.hit++;
    if (x.hit === 3) { x.res = 'win'; x.rp = x.tps[2]; x.rt = x.lc; break; }
  }
  if (!x.res && now - x.t > expH * 3600000) { x.res = 'expired'; x.rt = now; x.rp = k.length ? +k.at(-1)[4] : x.sp; }
  if (x.res) x.R = r2((H ? x.sp - x.rp : x.rp - x.sp) / R);
  for (let n = before + 1; n <= Math.min(x.hit, x.res === 'win' ? 2 : 3); n++) msgs.push({ sig: x, reply: true, text: tpCard(x, n) });
  if (x.res) msgs.push({ sig: x, reply: true, text: closeCard(x) });
});

// ---- Telegram (optional): one card per signal, updates reply to it ----
const { TELEGRAM_TOKEN: tok, TELEGRAM_CHAT_ID: chat } = process.env;
if (tok && chat) {
  for (const m of msgs) {
    try {
      const body = { chat_id: chat, text: m.text, parse_mode: 'HTML', disable_web_page_preview: true };
      if (m.reply && m.sig.msg) body.reply_parameters = { message_id: m.sig.msg, allow_sending_without_reply: true };
      const r = await fetch(`https://api.telegram.org/bot${tok}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) console.warn('Telegram', r.status, JSON.stringify(j));
      else if (!m.reply) m.sig.msg = j.result?.message_id;
      await new Promise(r => setTimeout(r, 400)); // stay under Telegram's rate limit
    } catch (e) { console.warn('Telegram failed', e.message); }
  }
}

hist = hist.slice(0, 300);
sigs = [...sigs.filter(x => !x.res), ...sigs.filter(x => x.res)].slice(0, 300);
out.sort((a, b) => b.v - a.v);

await fs.mkdir('data', { recursive: true });
await fs.writeFile('data/latest.json', JSON.stringify({ updated: now, cfg, count: out.length, rows: out }));
await fs.writeFile('data/state.json', JSON.stringify({ updated: now, port, hist, sigs, done: [...done].slice(-1500) }, null, 1));
console.log(`Scanned ${out.length} coins · watching ${Object.keys(port).length} · ${msgs.length} messages`);
