// Runs on GitHub Actions every 15 minutes (or locally: `node scanner/scan.mjs`).
// Reads config.json + data/state.json, scans Binance, writes data/latest.json + data/state.json,
// and sends Telegram alerts if TELEGRAM_TOKEN and TELEGRAM_CHAT_ID are set.
import fs from 'node:fs/promises';
import { fromKlines, analyze, sideOf } from '../lib/rsi.js';

const API = ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api1.binance.com'];
const SKIP = /^(USDC|FDUSD|TUSD|BUSD|DAI|USDP|EUR|AEUR|PAXG|USD1|XUSD|USDE|BFUSD)USDT$|(UP|DOWN|BULL|BEAR)USDT$/;

const readJson = async (f, d) => { try { return JSON.parse(await fs.readFile(f, 'utf8')); } catch { return d; } };
const cfg = { overbought: 87, oversold: 15, hookDrop: 2, priceConfirm: false, mode: 'either', coins: 200, watchUsesClosedCandle: false, ...(await readJson('config.json', {})) };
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
const tick = await get('/api/v3/ticker/24hr');
const list = tick
  .filter(x => x.symbol.endsWith('USDT') && !SKIP.test(x.symbol) && +x.quoteVolume > 0)
  .sort((a, b) => b.quoteVolume - a.quoteVolume)
  .slice(0, cfg.coins);

const rows = [];
await pool(list, 8, async x => {
  try {
    const [kd, kh] = await Promise.all([
      get(`/api/v3/klines?symbol=${x.symbol}&interval=1d&limit=300`),
      get(`/api/v3/klines?symbol=${x.symbol}&interval=4h&limit=300`),
    ]);
    rows.push({ s: x.symbol.replace(/USDT$/, ''), p: x.lastPrice.replace(/\.?0+$/, ''), c: +x.priceChangePercent, v: +x.quoteVolume, D: fromKlines(kd), H: fromKlines(kh) });
  } catch (e) { console.warn('skip', x.symbol, e.message); }
});
if (rows.length < list.length * 0.5) { console.error(`Only ${rows.length}/${list.length} coins loaded, keeping old data`); process.exit(1); }

// ---- update watchlist, setups, history (same rules as the page used to run in the browser) ----
const now = Date.now();
const tfs = cfg.mode === 'daily' ? ['D'] : cfg.mode === '4h' ? ['H'] : ['D', 'H'];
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
    const id = key + tf + a.side + a.pt;
    if (done.has(id)) continue;
    done.add(id);
    sigs.unshift({ id, s: key, side: a.side, kind: 'hook', tf, t: now, sp: p, peak: r2(a.peak), at: r2(a.now), stop: a.ext, div: a.div, pc: a.pc });
    alerts.push(`🎯 ${key} HOOK – ${a.side === 'hot' ? 'SHORT' : 'LONG'} setup\n${tf === 'D' ? '1D' : '4H'} RSI ${fmt(a.peak)} → ${fmt(a.now)}${a.div ? ' · divergence' : ''}${a.pc ? ' · price confirmed' : ''}\nPrice $${r.p} · stop ${a.ext}`);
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
      sigs.unshift({ id: key + 'x' + now, s: key, side: cur.side, kind: 'exit', tf: '', t: now, sp: p, peak: r2(cur.peak), stop: cur.px ?? p, div: false });
      alerts.push(`↩️ ${key} back inside limit – ${cur.side === 'hot' ? 'SHORT' : 'LONG'} setup\n$${r.p} · stop ${cur.px}`);
    }
    delete port[key];
  }

  const slim = (K, a) => ({ live: r2(K.live), prev: K.ser.slice(-5).map(r2), a: a && { side: a.side, peak: r2(a.peak), now: r2(a.now), hook: a.hook, ext: a.ext, div: a.div, pc: a.pc, pkAgo: a.pkAgo } });
  out.push({ s: key, p: r.p, c: r.c, v: Math.round(r.v), d: r2(d), h: r2(h), D: slim(r.D, aD), H: slim(r.H, aH) });
}

hist = hist.slice(0, 300);
sigs = sigs.slice(0, 100);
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
