#!/usr/bin/env node
/*
 * Markets collector: runs on GitHub Actions every 5 minutes (.github/workflows/markets.yml), with nobody's
 * computer on. It fetches real prices (Yahoo Finance chart data, delayed by the exchange where it says so) and real
 * headlines (RSS from CNBC, MarketWatch, Yahoo Finance, the Fed, the ECB, the BoJ, the FDA), works out the indicators
 * and the day and swing setups, and writes three JSON files the site reads:
 *   latest.json  quotes, indicators, scanners, and when each source last worked
 *   news.json    every headline seen in the last 14 days, rated red / orange / yellow / green
 *   moves.json   big moves and unusual volume, kept 14 days
 * Nothing is invented: a symbol or feed that fails keeps its last good data and is listed under errors.
 * No API keys, no dependencies (Node 20+). Usage: node markets/collect.mjs <out-dir>
 * The setups are rules applied to prices, for study; they are not advice, and nothing here places a trade.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

const OUT = process.argv[2] || "out";
const UA = "Mozilla/5.0";   // Yahoo refuses (HTTP 429) a full browser user-agent that has no cookies
const DAY = 864e5, KEEP = 14 * DAY;

/* ---------- what is watched ---------- */
export const UNIVERSE = [
  // [symbol, name, region, kind, words that mean this company in a headline]
  ["^GSPC", "S&P 500", "US", "index"], ["^IXIC", "Nasdaq", "US", "index"], ["^DJI", "Dow Jones", "US", "index"], ["^VIX", "VIX", "US", "index"],
  ["^STOXX50E", "Euro Stoxx 50", "Europe", "index"], ["^GDAXI", "DAX", "Europe", "index"], ["^FTSE", "FTSE 100", "Europe", "index"], ["^FCHI", "CAC 40", "Europe", "index"],
  ["^N225", "Nikkei 225", "Japan", "index"], ["^HSI", "Hang Seng", "China", "index"], ["000001.SS", "Shanghai Composite", "China", "index"], ["^KS11", "KOSPI", "Asia", "index"],
  ["AAPL", "Apple", "US", "stock", "apple"], ["MSFT", "Microsoft", "US", "stock", "microsoft"], ["NVDA", "Nvidia", "US", "stock", "nvidia"],
  ["AMZN", "Amazon", "US", "stock", "amazon"], ["GOOGL", "Alphabet", "US", "stock", "alphabet|google"], ["META", "Meta", "US", "stock", "meta platforms|facebook"],
  ["TSLA", "Tesla", "US", "stock", "tesla"], ["AMD", "AMD", "US", "stock", "advanced micro"], ["AVGO", "Broadcom", "US", "stock", "broadcom"],
  ["JPM", "JPMorgan", "US", "stock", "jpmorgan"], ["LLY", "Eli Lilly", "US", "stock", "eli lilly|lilly"], ["NFLX", "Netflix", "US", "stock", "netflix"],
  ["PLTR", "Palantir", "US", "stock", "palantir"], ["XOM", "Exxon Mobil", "US", "stock", "exxon"], ["UNH", "UnitedHealth", "US", "stock", "unitedhealth"],
  ["ASML.AS", "ASML", "Europe", "stock", "asml"], ["SAP.DE", "SAP", "Europe", "stock", "\\bsap\\b"], ["SIE.DE", "Siemens", "Europe", "stock", "siemens"],
  ["MC.PA", "LVMH", "Europe", "stock", "lvmh"], ["NESN.SW", "Nestlé", "Europe", "stock", "nestl[eé]"], ["NOVO-B.CO", "Novo Nordisk", "Europe", "stock", "novo nordisk|wegovy|ozempic"],
  ["SHEL.L", "Shell", "Europe", "stock", "\\bshell\\b"], ["AZN.L", "AstraZeneca", "Europe", "stock", "astrazeneca"],
  ["7203.T", "Toyota", "Japan", "stock", "toyota"], ["6758.T", "Sony", "Japan", "stock", "\\bsony\\b"], ["9984.T", "SoftBank Group", "Japan", "stock", "softbank"],
  ["8306.T", "MUFG", "Japan", "stock", "mitsubishi ufj|mufg"], ["6861.T", "Keyence", "Japan", "stock", "keyence"], ["7974.T", "Nintendo", "Japan", "stock", "nintendo"],
  ["8035.T", "Tokyo Electron", "Japan", "stock", "tokyo electron"], ["6501.T", "Hitachi", "Japan", "stock", "hitachi"],
  ["0700.HK", "Tencent", "China", "stock", "tencent"], ["9988.HK", "Alibaba", "China", "stock", "alibaba"], ["3690.HK", "Meituan", "China", "stock", "meituan"],
  ["1211.HK", "BYD", "China", "stock", "\\bbyd\\b"], ["9618.HK", "JD.com", "China", "stock", "jd\\.com"], ["2318.HK", "Ping An", "China", "stock", "ping an"],
  ["600519.SS", "Kweichow Moutai", "China", "stock", "moutai"], ["300750.SZ", "CATL", "China", "stock", "\\bcatl\\b|contemporary amperex"],
];

const FEEDS = [
  ["CNBC", "https://www.cnbc.com/id/100003114/device/rss/rss.html"],
  ["CNBC Markets", "https://www.cnbc.com/id/20910258/device/rss/rss.html"],
  ["CNBC Earnings", "https://www.cnbc.com/id/15839135/device/rss/rss.html"],
  ["CNBC Asia", "https://www.cnbc.com/id/19832390/device/rss/rss.html"],
  ["MarketWatch", "https://feeds.content.dowjones.io/public/rss/mw_topstories"],
  ["MarketWatch Pulse", "https://feeds.content.dowjones.io/public/rss/mw_marketpulse"],
  ["Federal Reserve", "https://www.federalreserve.gov/feeds/press_all.xml"],
  ["ECB", "https://www.ecb.europa.eu/rss/press.html"],
  ["Bank of Japan", "https://www.boj.or.jp/en/rss/whatsnew.xml"],
  ["FDA", "https://www.fda.gov/about-fda/contact-fda/stay-informed/rss-feeds/press-releases/rss.xml"],
];

/* ---------- fetching, with retries ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url, kind = "text", tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { "user-agent": UA, accept: "*/*" }, redirect: "follow", signal: AbortSignal.timeout(15000) });
      if (r.status === 429 || r.status >= 500) throw new Error("HTTP " + r.status);
      if (!r.ok) throw Object.assign(new Error("HTTP " + r.status), { final: true });
      return kind === "json" ? await r.json() : await r.text();
    } catch (e) { last = e; if (e.final) break; await sleep((/429/.test(e.message) ? 5000 : 800) * 2 ** i); }   // back off (longer when rate-limited), then try again
  }
  throw last;
}
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

/* ---------- indicators (exported for the tests) ---------- */
export const sma = (a, n, i = a.length - 1) => { if (i + 1 < n) return null; let s = 0; for (let k = i - n + 1; k <= i; k++) s += a[k]; return s / n; };
export function ema(a, n) { const k = 2 / (n + 1), out = []; let e = null; for (let i = 0; i < a.length; i++) { e = e === null ? a[i] : a[i] * k + e * (1 - k); out.push(i >= n - 1 ? e : null); } return out; }
export function rsi(c, n = 14) {
  if (c.length <= n) return null;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; if (d > 0) g += d; else l -= d; }
  g /= n; l /= n;
  for (let i = n + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
export function macd(c) {
  const f = ema(c, 12), s = ema(c, 26), line = c.map((_, i) => (f[i] != null && s[i] != null ? f[i] - s[i] : null));
  const valid = line.filter(v => v != null), sig = ema(valid, 9), pad = line.length - valid.length;
  const signal = line.map((_, i) => (i < pad ? null : sig[i - pad]));
  const at = i => (line[i] == null || signal[i] == null ? null : { macd: line[i], signal: signal[i], hist: line[i] - signal[i] });
  return { now: at(c.length - 1), crossUp: [1, 2, 3].some(k => at(c.length - k)?.hist > 0 && at(c.length - k - 1)?.hist <= 0), crossDown: [1, 2, 3].some(k => at(c.length - k)?.hist < 0 && at(c.length - k - 1)?.hist >= 0) };
}
export function atr(h, l, c, n = 14) {
  if (c.length <= n) return null;
  const tr = c.map((_, i) => (i ? Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])) : h[i] - l[i]));
  let a = tr.slice(1, n + 1).reduce((x, y) => x + y, 0) / n;
  for (let i = n + 1; i < tr.length; i++) a = (a * (n - 1) + tr[i]) / n;
  return a;
}
const r2 = v => (v == null || !isFinite(v) ? null : Math.round(v * 100) / 100);
const pct = (a, b) => (a != null && b ? (a / b - 1) * 100 : null);

/* ---------- one symbol: daily bars (a year) and 5-minute bars (two days, with pre and after hours) ---------- */
const clean = r => {
  const q = r.indicators?.quote?.[0] || {}, t = r.timestamp || [], o = [];
  t.forEach((ts, i) => { if (q.close?.[i] != null && q.high?.[i] != null) o.push({ t: ts, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume?.[i] || 0 }); });
  return o;
};
let hostN = 0;
async function symbol([sym, name, region, kind]) {
  // two hosts, one request at a time per worker, a pause between: a burst of 100 requests was refused (HTTP 429)
  const host = () => `https://query${(hostN++ % 2) + 1}.finance.yahoo.com/v8/finance/chart/` + encodeURIComponent(sym);
  const d = await get(host() + "?range=1y&interval=1d", "json"); await sleep(250);
  const m = await get(host() + "?range=2d&interval=5m&includePrePost=true", "json"); await sleep(250);
  const D = d.chart?.result?.[0], M = m.chart?.result?.[0];
  if (!D || !M) throw new Error("no chart data");
  const meta = M.meta, bars = clean(D), intra = clean(M);
  if (bars.length < 30) throw new Error("too little history");
  const C = bars.map(b => b.c), H = bars.map(b => b.h), L = bars.map(b => b.l), V = bars.map(b => b.v);
  const now = Date.now() / 1000, per = meta.currentTradingPeriod || {};
  const reg = per.regular || {}, pre = per.pre || {}, post = per.post || {};
  const session = now >= reg.start && now < reg.end ? "open" : now >= pre.start && now < pre.end ? "pre" : now >= post.start && now < post.end ? "post" : "closed";
  const price = meta.regularMarketPrice ?? C.at(-1);
  // yesterday's close: the daily bar before today's (the chart's own previous close can be days old on a range query)
  const lastDay = new Date(bars.at(-1).t * 1000).toISOString().slice(0, 10), mktDay = new Date((meta.regularMarketTime || now) * 1000).toISOString().slice(0, 10);
  const prevIdx = lastDay === mktDay ? bars.length - 2 : bars.length - 1, prev = C[prevIdx];
  // VWAP over the regular session: today's, or before the open the last session's (same hours, an earlier day)
  const inReg = b => reg.start && ((b.t - reg.start) % 86400 + 86400) % 86400 < reg.end - reg.start;
  const today = intra.filter(b => b.t >= reg.start && b.t < reg.end);
  const regBars = today.length ? today : intra.filter(b => inReg(b) && new Date(b.t * 1000).toISOString().slice(0, 10) === mktDay);
  let pv = 0, vv = 0; for (const b of regBars) { pv += (b.h + b.l + b.c) / 3 * b.v; vv += b.v; }
  const vwap = vv ? pv / vv : null;
  const extPrice = b => (b.length ? b.at(-1).c : null);
  const prePrice = session === "pre" || (pre.start && now >= pre.start) ? extPrice(intra.filter(b => b.t >= pre.start && b.t < pre.end)) : null;
  const postPrice = extPrice(intra.filter(b => b.t >= post.start && b.t < post.end)) ?? (now < (reg.start || 0) ? extPrice(intra.filter(b => b.t >= (post.start || 0) - 86400 && b.t < (post.end || 0) - 86400)) : null);
  const avgVol = V.length > 21 ? V.slice(prevIdx - 19, prevIdx + 1).reduce((a, b) => a + b, 0) / 20 : null;
  const volToday = meta.regularMarketVolume ?? (lastDay === mktDay ? V.at(-1) : 0);
  const C2 = lastDay === mktDay ? C.slice(0, -1).concat(price) : C.concat(price);   // today's price as the last close
  const mc = macd(C2), a14 = atr(H, L, C, 14);
  const hi20 = Math.max(...H.slice(prevIdx - 19, prevIdx + 1)), lo20 = Math.min(...L.slice(prevIdx - 19, prevIdx + 1));
  const hi55 = Math.max(...H.slice(Math.max(0, prevIdx - 54), prevIdx + 1)), hi52 = Math.max(...H), lo52 = Math.min(...L);
  const pH = H[prevIdx], pL = L[prevIdx], pC = prev, P = (pH + pL + pC) / 3;
  return {
    sym, name, region, kind, currency: meta.currency, exchange: meta.exchangeName, delay: meta.exchangeDataDelayedBy || 0, session,
    price: r2(price), prev: r2(prev), chg: r2(price - prev), chgPct: r2(pct(price, prev)), marketTime: meta.regularMarketTime,
    pre: r2(prePrice), post: r2(postPrice), volume: volToday, avgVol: Math.round(avgVol || 0), relVol: avgVol ? r2(volToday / avgVol) : null,
    dayHigh: r2(meta.regularMarketDayHigh), dayLow: r2(meta.regularMarketDayLow), vwap: r2(vwap),
    sma20: r2(sma(C2, 20)), sma50: r2(sma(C2, 50)), sma200: r2(sma(C2, 200)), rsi: r2(rsi(C2)), macd: mc.now && { macd: r2(mc.now.macd), signal: r2(mc.now.signal), hist: r2(mc.now.hist) },
    macdCrossUp: mc.crossUp, macdCrossDown: mc.crossDown, atr: r2(a14), hi20: r2(hi20), lo20: r2(lo20), hi55: r2(hi55), hi52: r2(hi52), lo52: r2(lo52),
    pivot: { p: r2(P), r1: r2(2 * P - pL), s1: r2(2 * P - pH), r2: r2(P + pH - pL), s2: r2(P - pH + pL) },
    daily: bars.slice(-130).map(b => [b.t, r2(b.o), r2(b.h), r2(b.l), r2(b.c), b.v]),
    intraday: intra.slice(-160).map(b => [b.t, r2(b.c), b.v]),
  };
}

/* ---------- scanners ---------- */
export function dayScan(q, newsCount = 0) {
  if (q.kind !== "stock" || q.price == null) return null;
  const why = []; let s = 0;
  const up = q.chgPct >= 0, mv = Math.abs(q.chgPct || 0);
  if (q.relVol >= 2) { s += Math.min(30, q.relVol * 8); why.push(`Unusual volume: ${q.relVol}× the 20-day average so far`); }
  else if (q.relVol >= 1.3) { s += 8; why.push(`Volume above average (${q.relVol}×)`); }
  if (mv >= 2) { s += Math.min(25, mv * 4); why.push(`Strong momentum: ${q.chgPct > 0 ? "+" : ""}${q.chgPct}% today`); }
  if (q.vwap) { const a = q.price > q.vwap; if (a === up && mv >= 1) { s += 10; why.push(`${a ? "Holding above" : "Below"} VWAP (${q.vwap}) in the direction of the move`); } else if (mv >= 1.5) { s += 6; why.push(`Price ${a ? "back above" : "back below"} VWAP against the day's move: possible intraday reversal`); } }
  if (q.dayHigh && q.pivot.r1 && q.price > q.pivot.r1) { s += 10; why.push(`Broke above yesterday's R1 pivot (${q.pivot.r1})`); }
  if (q.dayLow && q.pivot.s1 && q.price < q.pivot.s1) { s += 10; why.push(`Broke below yesterday's S1 pivot (${q.pivot.s1})`); }
  if (q.pre && q.prev && Math.abs(pct(q.pre, q.prev)) >= 2) { s += 12; why.push(`Premarket mover: ${r2(pct(q.pre, q.prev))}% before the open`); }
  if (newsCount) { s += Math.min(15, newsCount * 5); why.push(`${newsCount} headline${newsCount > 1 ? "s" : ""} in the last 24 hours`); }
  if (s < 15) return null;
  return { sym: q.sym, name: q.name, region: q.region, session: q.session, score: Math.round(Math.min(100, s)), bias: up ? "long" : "short", price: q.price, chgPct: q.chgPct, relVol: q.relVol, vwap: q.vwap, why };
}
export function swingScan(q) {
  if (q.kind !== "stock" || !q.sma50 || !q.atr || q.price == null) return null;
  const p = q.price, A = q.atr, why = []; let setup = null, score = 0, entry, stop, target;
  const upTrend = q.sma200 ? p > q.sma50 && q.sma50 > q.sma200 : p > q.sma50, downTrend = q.sma200 ? p < q.sma50 && q.sma50 < q.sma200 : p < q.sma50;
  if (upTrend) { score += 20; why.push(`Uptrend: price above the 50-day (${q.sma50})${q.sma200 ? " and the 50-day above the 200-day (" + q.sma200 + ")" : ""}`); }
  if (downTrend) { score += 15; why.push(`Downtrend: price below the 50-day (${q.sma50})${q.sma200 ? " and the 50-day below the 200-day" : ""}`); }
  if (p > q.hi55 && q.relVol >= 1.2) { setup = "Breakout"; score += 35; why.push(`Closed above the 55-day high (${q.hi55}) with ${q.relVol}× volume`); entry = [q.hi55, r2(q.hi55 + .5 * A)]; }
  else if (upTrend && q.rsi >= 38 && q.rsi <= 55 && Math.abs(p / q.sma20 - 1) < .03) { setup = "Pullback"; score += 30; why.push(`Pullback to the 20-day average (${q.sma20}) with RSI ${q.rsi}`); entry = [r2(q.sma20 - .5 * A), r2(q.sma20 + .25 * A)]; }
  else if (upTrend && q.macdCrossUp) { setup = "MACD turn"; score += 22; why.push("MACD crossed above its signal line in the last 3 days"); entry = [r2(p - .5 * A), r2(p)]; }
  else if (downTrend && (q.macdCrossDown || p < q.lo20)) { setup = p < q.lo20 ? "Breakdown" : "MACD turn down"; score += 25; why.push(p < q.lo20 ? `Below the 20-day low (${q.lo20})` : "MACD crossed below its signal line"); entry = [r2(p), r2(p + .5 * A)]; }
  if (!setup) return null;
  if (q.rsi > 70) { score -= 10; why.push(`RSI ${q.rsi}: stretched, wait for a pause`); }
  if (q.rsi < 30) { score -= 5; why.push(`RSI ${q.rsi}: oversold, bounces are common`); }
  const long = !setup.startsWith("Breakdown") && setup !== "MACD turn down";
  if (long) { stop = r2(entry[0] - 1.5 * A); const risk = entry[1] - stop; target = [r2(entry[1] + 2 * risk), r2(Math.max(entry[1] + 3 * risk, q.hi52 > entry[1] ? q.hi52 : 0))]; }
  else { stop = r2(entry[1] + 1.5 * A); const risk = stop - entry[0]; target = [r2(entry[0] - 2 * risk), r2(entry[0] - 3 * risk)]; }
  const riskPct = r2(Math.abs((long ? entry[1] - stop : stop - entry[0]) / p) * 100);
  return { sym: q.sym, name: q.name, region: q.region, setup, bias: long ? "long" : "short", score: Math.max(0, Math.min(100, score)), price: p, entry, stop, target, riskPct, risk: riskPct < 4 ? "Low" : riskPct < 8 ? "Medium" : "High", rsi: q.rsi, why };
}

/* ---------- news ---------- */
const RULES = [
  ["red", /\b(fomc|federal open market|rate decision|raises (interest )?rates|cuts (interest )?rates|rate (cut|hike)s?\b.*(announce|decid|deliver)|monetary policy (statement|decision))/i, "Central bank rate decision: moves every market"],
  ["red", /\bfda\b.*\b(approv|reject|complete response|clear)|\b(approv|clear)\w* by (the )?fda/i, "FDA decision: can move a drug maker's shares sharply"],
  ["red", /\b(to acquire|agrees? to (buy|acquire)|merger agreement|takeover (bid|offer)|to be acquired|buyout)\b/i, "Merger or acquisition"],
  ["red", /\b(bankrupt|chapter 11|default(s|ed)? on|trading halt|halts trading|delist)/i, "Bankruptcy, default or trading halt"],
  ["red", /\b(ceo|chief executive)\b.*\b(resign|steps? down|ousted|fired|depart|exit|replac)/i, "CEO change"],
  ["red", /\b(plunge|plummet|crash|soar|skyrocket|tumble|jump|sink)s?\b.*\b([1-9]\d|[89])(\.\d+)?%|\b([1-9]\d|[89])(\.\d+)?%.*\b(plunge|plummet|crash|soar|tumble|jump|sink)/i, "Very large price move (8% or more)"],
  ["red", /\b(invasion|invades|missile|airstrike|war\b|sanction|tariffs? (on|of|hike)|export ban|blockade)/i, "Geopolitical development"],
  ["orange", /\b(earnings|quarterly results|q[1-4] results|beats|misses|revenue|profit warning|guidance|outlook)\b/i, "Earnings or guidance"],
  ["orange", /\b(upgrade|downgrade|price target|initiat\w+ coverage|outperform|underperform)/i, "Analyst rating change"],
  ["orange", /\b(contract|deal worth|awarded|partnership|order worth|billion(-dollar)? deal)\b/i, "Major contract or deal"],
  ["orange", /\b(cpi|inflation|pce|payrolls|jobs report|unemployment rate|gdp|powell|lagarde|ueda|treasury yields?)\b/i, "Macro data or central banker"],
  ["orange", /\b(layoffs?|job cuts|recall|probe|investigation|lawsuit|antitrust|fine[sd]?)\b/i, "Regulatory or company risk"],
  ["yellow", /\b(stocks?|shares|futures|index|nasdaq|s&p|dow|nikkei|hang seng|dax|ftse|bond|yields?|oil|dollar|yen|bitcoin)\b/i, "General market news"],
];
const decode = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/\s+/g, " ").trim();
export function parseRSS(xml) {
  const items = [];
  for (const m of xml.matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/g)) {
    const x = m[0], tag = t => { const r = x.match(new RegExp(`<${t}\\b[^>]*>([\\s\\S]*?)</${t}>`, "i")); return r ? decode(r[1]) : ""; };
    const link = tag("link") || (x.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || tag("guid");
    const date = tag("pubDate") || tag("published") || tag("updated") || tag("dc:date");
    const title = tag("title");
    if (title && link) items.push({ title, link: link.trim(), desc: tag("description").slice(0, 400), date });
  }
  return items;
}
const NAMES = UNIVERSE.filter(u => u[4]).map(([sym, , , , w]) => [sym, new RegExp(w, "i")]);
export function rate(item, tickers = []) {
  const text = item.title + " " + (item.desc || "");
  const hit = new Set(tickers);
  for (const [sym, re] of NAMES) if (re.test(text)) hit.add(sym);
  for (const [level, re, why] of RULES) if (re.test(level === "yellow" ? text : item.title) || (level === "orange" && re.test(text) && hit.size)) return { level, why, tickers: [...hit] };
  return { level: hit.size ? "yellow" : "green", why: hit.size ? "Mentions a stock you track" : "Background", tickers: [...hit] };
}
const hash = s => { let h = 5381; for (let i = 0; i < s.length; i++) h = (h * 33) ^ s.charCodeAt(i); return (h >>> 0).toString(36); };

async function news(old) {
  const seen = new Map(old.map(n => [n.id, n])), errors = {}, ok = {};
  const jobs = FEEDS.map(([src, url]) => [src, url, []]);
  // Yahoo Finance headlines per company, a few tickers per request
  const stocks = UNIVERSE.filter(u => u[3] === "stock").map(u => u[0]);
  for (let i = 0; i < stocks.length; i += 6) { const s = stocks.slice(i, i + 6); jobs.push(["Yahoo Finance", `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${s.join(",")}&region=US&lang=en-US`, s.length === 1 ? s : []]); }
  await pool(jobs, 3, async ([src, url, tk]) => {
    try {
      for (const it of parseRSS(await get(url))) {
        const id = hash(it.link.replace(/[?#].*$/, ""));
        if (seen.has(id)) continue;
        const t = Date.parse(it.date) || Date.now();
        if (Date.now() - t > KEEP) continue;
        const r = rate(it, tk);
        seen.set(id, { id, title: it.title, link: it.link, source: src, published: new Date(t).toISOString(), firstSeen: new Date().toISOString(), level: r.level, why: r.why, tickers: r.tickers, summary: it.desc.slice(0, 280) });
      }
      ok[src] = new Date().toISOString();
    } catch (e) { errors[src] = String(e.message || e); }
  });
  const list = [...seen.values()].filter(n => Date.now() - Date.parse(n.published) < KEEP).sort((a, b) => b.published.localeCompare(a.published)).slice(0, 2500);
  return { list, errors, ok };
}

/* ---------- run ---------- */
async function readJSON(f, fb) { try { return JSON.parse(await readFile(join(OUT, f), "utf8")); } catch { return fb; } }
async function main() {
  await mkdir(OUT, { recursive: true });
  const prevLatest = await readJSON("latest.json", { quotes: [] }), prevNews = await readJSON("news.json", { items: [] }), prevMoves = await readJSON("moves.json", { items: [] });
  const old = new Map((prevLatest.quotes || []).map(q => [q.sym, q]));
  const errors = {}, started = new Date().toISOString();
  const quotes = (await pool(UNIVERSE, 2, async u => {
    try { const q = await symbol(u); q.updated = new Date().toISOString(); return q; }
    catch (e) { errors[u[0]] = String(e.message || e); const o = old.get(u[0]); return o ? { ...o, stale: true } : null; }   // keep the last good one, marked
  })).filter(Boolean);
  const n = await news(prevNews.items || []);
  const day = Date.now() - DAY, mentions = s => n.list.filter(x => x.tickers.includes(s) && Date.parse(x.published) > day).length;
  const dayTrades = quotes.map(q => dayScan(q, mentions(q.sym))).filter(Boolean).sort((a, b) => b.score - a.score).slice(0, 15);
  const swingTrades = quotes.map(swingScan).filter(Boolean).sort((a, b) => b.score - a.score).slice(0, 15);
  // big moves and unusual volume, one entry per stock per day (the latest numbers)
  const moves = new Map((prevMoves.items || []).filter(m => Date.now() - Date.parse(m.t) < KEEP).map(m => [m.sym + m.day, m]));
  for (const q of quotes) if (q.kind === "stock" && !q.stale && (Math.abs(q.chgPct) >= 3 || q.relVol >= 2.5)) {
    const dayKey = new Date((q.marketTime || Date.now() / 1000) * 1000).toISOString().slice(0, 10), k = q.sym + dayKey, was = moves.get(k);
    moves.set(k, { sym: q.sym, name: q.name, region: q.region, day: dayKey, t: was?.t || new Date().toISOString(), last: new Date().toISOString(), chgPct: q.chgPct, relVol: q.relVol, price: q.price });
  }
  const ok = quotes.some(q => !q.stale);
  const latest = {
    updated: new Date().toISOString(), started, lastPriceSuccess: ok ? new Date().toISOString() : prevLatest.lastPriceSuccess || null,
    source: { prices: "Yahoo Finance chart data (exchange delays apply, shown per symbol)", news: "Publisher RSS feeds, linked to the original" },
    errors: { prices: errors, news: n.errors }, newsOk: n.ok, quotes, dayTrades, swingTrades,
  };
  await writeFile(join(OUT, "latest.json"), JSON.stringify(latest));
  await writeFile(join(OUT, "news.json"), JSON.stringify({ updated: latest.updated, items: n.list }));
  await writeFile(join(OUT, "moves.json"), JSON.stringify({ updated: latest.updated, items: [...moves.values()].sort((a, b) => b.last.localeCompare(a.last)) }));
  console.log(`quotes ${quotes.length} (${Object.keys(errors).length} failed), news ${n.list.length} (${Object.keys(n.errors).length} feeds failed), day ${dayTrades.length}, swing ${swingTrades.length}`);
  if (!ok && !n.list.length) process.exitCode = 1;
}
if (import.meta.url === `file://${process.argv[1]}`) main();
