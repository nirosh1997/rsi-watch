// Shared by the scanner (Node, GitHub Actions) and the web page (browser).

// Wilder's RSI for every candle. Values before the first full period are null.
export function rsiSeries(c, p = 14) {
  const out = new Array(c.length).fill(null);
  if (c.length <= p) return out;
  const val = (g, l) => (l === 0 ? 100 : 100 - 100 / (1 + g / l));
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; d > 0 ? (g += d) : (l -= d); }
  g /= p; l /= p; out[p] = val(g, l);
  for (let i = p + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (p - 1) + (d > 0 ? d : 0)) / p;
    l = (l * (p - 1) + (d < 0 ? -d : 0)) / p;
    out[i] = val(g, l);
  }
  return out;
}

// Raw Binance klines -> closed-candle arrays plus the live RSI of the forming candle.
export function fromKlines(k, period = 14) {
  const c = k.map(x => +x[4]), all = rsiSeries(c, period), n = c.length - 1;
  return {
    live: all[n],
    ser: all.slice(0, n),
    c: c.slice(0, n),
    hi: k.slice(0, n).map(x => +x[2]),
    lo: k.slice(0, n).map(x => +x[3]),
    t: k.slice(0, n).map(x => x[0]),
  };
}

// Look at the run of closed candles that is extreme right now:
// peak RSI, drop from the peak (hook), extreme price (stop), price confirm, divergence.
export function analyze(K, cfg) {
  if (!K) return null;
  const { ser, c, hi, lo, t } = K, n = ser.length, v = ser[n - 1];
  for (const side of ['hot', 'cold']) {
    const H = side === 'hot';
    const inz = x => x != null && (H ? x >= cfg.overbought : x <= cfg.oversold);
    if (!inz(v)) continue;
    let i = n - 1; while (i > 0 && inz(ser[i - 1])) i--;
    let pk = i; for (let j = i; j < n; j++) if (H ? ser[j] > ser[pk] : ser[j] < ser[pk]) pk = j;
    const drop = H ? ser[pk] - v : v - ser[pk];
    const ext = H ? Math.max(...hi.slice(i)) : Math.min(...lo.slice(i));
    const pc = n > 1 && (H ? c[n - 1] < lo[n - 2] : c[n - 1] > hi[n - 2]);
    let div = false, j = i - 1;
    while (j >= 0 && !inz(ser[j])) j--;
    if (j >= 0 && j >= n - 80) {
      const e = j; while (j > 0 && inz(ser[j - 1])) j--;
      const pr = ser.slice(j, e + 1), pp = H ? Math.max(...pr) : Math.min(...pr);
      const pe = H ? Math.max(...hi.slice(j, e + 1)) : Math.min(...lo.slice(j, e + 1));
      div = H ? ext > pe && ser[pk] < pp : ext < pe && ser[pk] > pp;
    }
    return { side, peak: ser[pk], now: v, drop, hook: pk < n - 1 && drop >= cfg.hookDrop, ext, pc, div, pt: t[pk], pkAgo: n - 1 - pk };
  }
  return null;
}

// Which watch table a coin belongs in, given its 1D and 4H RSI.
export function sideOf(d, h, cfg) {
  const t = (v, f) => v != null && f(v);
  const m = cfg.mode;
  // '1d4h': the daily decides what to watch; 4H only times the entry
  const test = f => (m === 'either' ? t(d, f) || t(h, f) : m === 'both' ? t(d, f) && t(h, f) : m === 'daily' || m === '1d4h' ? t(d, f) : t(h, f));
  return test(v => v >= cfg.overbought) ? 'hot' : test(v => v <= cfg.oversold) ? 'cold' : null;
}
