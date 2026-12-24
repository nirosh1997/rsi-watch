# RSI extremes watchlist

A web page on GitHub Pages plus a GitHub Actions job that scans Binance every 15 minutes, even when your browser is closed.

- Coins with RSI(14) **≥ 87** or **≤ 15** on the **1D** or **4H** chart go into the watch tables. Each table shows the last 5 closed RSI values and the live value.
- When RSI **hooks** back from its peak (for example 93 → 91 on a closed candle), the coin becomes an **entry setup**. Each setup shows a stop price (the extreme of the move) and a divergence flag.
- When RSI comes back inside the limit, the coin is removed from the watch table on its own and saved in the history.
- Everything is saved in `data/state.json` in this repo, so nothing is lost.
- Every setup is graded on its own: **Win** if price reaches the target before the stop, **Loss** if the stop breaks first, **Expired** if neither happens in time. The page shows the win rate.
- Optional **Telegram alerts** for new watches, hooks and exits.

```
index.html                  the web page (GitHub Pages)
lib/rsi.js                  RSI + hook/divergence logic, shared by page and scanner
scanner/scan.mjs            the scanner (Node 20+)
config.json                 your settings
data/latest.json            last scan (written by the bot)
data/state.json             watchlist, setups, history (written by the bot)
.github/workflows/scan.yml  runs the scanner every 15 minutes
```

## Set up (about 10 minutes)

1. **Create a repo.** On GitHub, click **New repository**, name it e.g. `rsi-watch`, and make it **Public**. Pages and Actions are free for public repos.
2. **Upload the files.** The easiest way is git:
   ```bash
   cd rsi-watch
   git init -b main
   git add .
   git commit -m "RSI watchlist"
   git remote add origin https://github.com/YOUR-USER/rsi-watch.git
   git push -u origin main
   ```
   If you use the web "Upload files" page instead, make sure the hidden `.github` folder is included.
3. **Allow the bot to save data.** Go to **Settings → Actions → General → Workflow permissions**, choose **Read and write permissions**, and click Save.
4. **Run the first scan.** Go to the **Actions** tab. If asked, enable workflows. Then open **RSI scan** and click **Run workflow**. It takes about 1–2 minutes.
5. **Turn on the website.** Go to **Settings → Pages**. Under Source, pick **Deploy from a branch**, then branch **main** and folder **/ (root)**, and click Save. After a minute your page is at:
   `https://YOUR-USER.github.io/rsi-watch/`

After that, the scan runs on its own every 15 minutes.

## Telegram alerts (optional)

1. In Telegram, message **@BotFather**, send `/newbot`, and copy the **token** it gives you.
2. Send any message to your new bot. Then open `https://api.telegram.org/botYOUR_TOKEN/getUpdates` in a browser and copy the number at `"chat":{"id": ...}`.
3. In the repo, go to **Settings → Secrets and variables → Actions → New repository secret** and add two secrets:
   - `TELEGRAM_TOKEN`: the bot token
   - `TELEGRAM_CHAT_ID`: the chat id

You'll get messages like:
```
🎯 PUMP HOOK – SHORT setup
4H RSI 93.1 → 91.0 · divergence
Price $4.89419 · stop 5.0213
```

## Change settings

Edit `config.json` on GitHub (click the file, then the pencil icon). The next scan uses the new values.

| key | meaning | default |
|---|---|---|
| `overbought` | RSI at or above this goes into Overbought | 87 |
| `oversold` | RSI at or below this goes into Oversold | 15 |
| `hookDrop` | RSI points it must fall back from the peak to count as a hook | 2 |
| `priceConfirm` | `true` = a hook also needs the candle to close past the previous candle's low/high | false |
| `rsiPeriod` | RSI length (14 standard, 6 matches Binance's default chart) | 14 |
| `mode` | `1d4h` (1D decides what to watch, 4H hook is the entry), `either` (1D or 4H), `both`, `daily`, `4h` | 1d4h |
| `coins` | how many top-volume USDT coins to scan | 200 |
| `rr` | reward:risk of the final target (TP3); TP1 and TP2 sit at 1/3 and 2/3 of it | 3 |
| `minRiskPct` | skip a signal when the stop is closer than this % (too tight to trade) | 0.5 |
| `expireHours` | a trade with no TP3 or stop after this many hours is closed at market | 336 |
| `watchUsesClosedCandle` | `true` = watch tables use the last closed candle instead of the live one | false |

To scan more or less often, change the `cron` line in `.github/workflows/scan.yml`. For example, `*/30 * * * *` scans every 30 minutes.

## Backtest

Actions tab → **RSI backtest** → **Run workflow**. It replays the strategy over the last 5 years of Binance data (about 20–60 minutes) and saves `backtest/REPORT.md`, `backtest/results.json` and `backtest/trades.csv`.

## Good to know

- GitHub's scheduler can start runs a few minutes late when it's busy. This is normal.
- GitHub's servers are in the US, where `api.binance.com` is blocked. The scanner uses Binance's public market-data host `data-api.binance.vision` first, which works from there. If a run fails, check the log in the Actions tab.
- If the repo has had no activity for 60 days, GitHub may pause scheduled workflows. Re-enable it in the Actions tab if that happens.
- The ✕ on a setup hides it on that device only. The bot's saved list stays the same.
- Run a scan on your own PC: `node scanner/scan.mjs`. To view the page locally, serve the folder with `npx serve .` or `python -m http.server`, because opening `index.html` directly from disk won't load the data files.

This is a scanner to help with timing, not trading advice.
