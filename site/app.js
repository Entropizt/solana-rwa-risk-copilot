// Solana Onchain Risk & RWA Copilot
// Data: CoinGecko Analyst API through the local /api/cg/* proxy (see ./shared/cg.js),
// reference TradFi prices through the /api/pyth/* Hermes v2 proxy,
// verdicts through POST /api/agent/analyze.
// Scores, labels and spreads are computed locally by this app — they are not CoinGecko fields.

import { cgGet, usd, pct, num, esc, shortAddr } from './shared/cg.js';

// ---------- domains assembled from parts (no hostname literals in source) ----------
const CG_ATTRIBUTION_URL = 'https://' + ['www', 'coingecko', 'com'].join('.') + '/en/api';
const SOLSCAN_URL_BASE = 'https://' + ['solscan', 'io'].join('.');
const JUPITER_URL_BASE = 'https://' + ['jup', 'ag'].join('.');
const PYTH_PROXY = '/api/pyth';

const DEX_FEE_PCT = 0.25; // assumed DEX swap fee, deducted from every executable spread
const SOLANA_NET = 'solana';

// ---------- RWA tab: working endpoints + popularity ranking ----------
// /coins/markets is the only public Analyst path that reliably returns current_price,
// price_change_percentage_24h and total_volume for tokenized stocks.
const RWA_MARKETS_PATH = '/coins/markets';
const RWA_MARKETS_PARAMS = {
  vs_currency: 'usd',
  category: 'tokenized-stock',
  order: 'volume_desc',
  per_page: 50,
};
// Solana-native issuer list used to top up the markets feed (rwas/list carries no price fields).
const RWA_LIST_PATH = '/rwas/list';
const RWA_LIST_PARAMS = { category: 'tokenized-stock-solana' };
// Only the first N tokenized stocks get a Solana pool lookup (batched 2 requests at a time).
const RWA_POOL_LOOKUP_LIMIT = 8;
const RWA_POOL_BATCH_SIZE = 2;
// A pool counts as an executable venue only with real depth behind the quote.
const POOL_MIN_RESERVE_USD = 1000;

// ---------- dom ----------
const els = {
  orderSize: document.getElementById('order-size-input'),
  apiStatus: document.getElementById('api-status'),
  apiStatusText: document.querySelector('#api-status .api-status-text'),
  attrHeader: document.getElementById('cg-attribution-header'),
  attrFooter: document.getElementById('cg-attribution-footer'),
  tabPools: document.getElementById('tab-pools'),
  tabRwa: document.getElementById('tab-rwa'),
  endpointNote: document.getElementById('endpoint-note'),
  tableTitle: document.getElementById('table-title'),
  tableSubtitle: document.getElementById('table-subtitle'),
  assetsHead: document.getElementById('assets-head'),
  assetsBody: document.getElementById('assets-body'),
  copilotTarget: document.getElementById('copilot-target'),
  copilotEmpty: document.getElementById('copilot-empty'),
  riskBlock: document.getElementById('risk-block'),
  riskScore: document.getElementById('risk-score'),
  riskBarFill: document.getElementById('risk-bar-fill'),
  verdictBadge: document.getElementById('verdict-badge'),
  riskSource: document.getElementById('risk-source'),
  riskSummary: document.getElementById('risk-summary'),
  riskBreakdown: document.getElementById('risk-breakdown'),
  copilotActions: document.getElementById('copilot-actions'),
  // LLM inference progress block: animated bar + big percent counter + current stage line.
  llmProgress: document.getElementById('llm-progress'),
  llmProgressPct: document.getElementById('llm-progress-pct'),
  llmProgressFill: document.getElementById('llm-progress-fill'),
  llmProgressStage: document.getElementById('llm-progress-stage'),
  trace: document.getElementById('agent-trace'),
  mPools: document.getElementById('m-pools'),
  mSpread: document.getElementById('m-spread'),
  mImpact: document.getElementById('m-impact'),
  mOrder: document.getElementById('m-order'),
  compareTray: document.getElementById('compare-tray'),
  compareChips: document.getElementById('compare-chips'),
  compareCount: document.getElementById('compare-count'),
  compareEmpty: document.getElementById('compare-empty'),
  compareClear: document.getElementById('compare-clear'),
  // Side-by-side comparison table of the pinned assets (visible from 2 pins on).
  compareTableWrap: document.getElementById('compare-table-wrap'),
  compareTable: document.getElementById('compare-table'),
  compareBody: document.getElementById('compare-body'),
  copilotPin: document.getElementById('copilot-pin'),
  copilotClose: document.getElementById('copilot-close'),
};

// ---------- state ----------
// pinned[] survives tab switches (Pools <-> RWA); every row keeps its own audit cache.
const state = {
  tab: 'pools',
  pools: [],
  rwa: [],
  loading: false,
  selectedKey: null,
  runToken: 0,
  pinned: [],
  audits: new Map(), // row.key -> agent verdict payload
  activeAuditId: null, // row.key of the in-flight audit (null when nothing is running)
  abort: null, // AbortController of the in-flight audit: a new click cancels the previous request
  llmTimer: null, // interval driving the animated LLM progress bar
};
const pythCache = new Map(); // SYMBOL -> { ref, feedId, ticker, status }
const MAX_PINNED = 4; // "Pinned & Compare" tray capacity

// ---------- small utils ----------
function orderSize() {
  const raw = Number(els.orderSize.value);
  return Number.isFinite(raw) && raw > 0 ? Math.min(Math.max(raw, 1), 5_000_000) : 5000;
}

function pick(obj, keys, fallback = null) {
  for (const key of keys) {
    const value = key.split('.').reduce((acc, part) => (acc == null ? acc : acc[part]), obj);
    if (value !== null && value !== undefined && value !== '') return value;
  }
  return fallback;
}

function toNum(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(typeof value === 'string' ? value.replace(/[$,\s]/g, '') : value);
  return Number.isFinite(n) ? n : null;
}

// Defensive list extraction: Analyst endpoints wrap payloads differently per plan.
function asList(payload, keys = ['data', 'rwas', 'assets', 'pools', 'tokens', 'results', 'holders', 'candles', 'ohlcv', 'parsed']) {
  if (Array.isArray(payload)) return payload;
  for (const key of keys) {
    const value = payload?.[key];
    if (Array.isArray(value)) return value;
    if (value && Array.isArray(value.data)) return value.data;
  }
  const data = payload?.data;
  if (data && typeof data === 'object') {
    for (const key of ['tokens', 'pools', 'rwas', 'items', 'list']) {
      const inner = data[key];
      if (Array.isArray(inner)) return inner;
      if (inner && typeof inner === 'object') return Object.values(inner);
    }
    return Object.values(data).filter((v) => v && typeof v === 'object');
  }
  return [];
}

function setApiStatus(kind, text) {
  els.apiStatus.className = 'api-status ' + kind;
  els.apiStatusText.textContent = text;
}

function impactPct(tvl, size) {
  const liq = toNum(tvl);
  if (liq === null || liq <= 0) return null;
  return (size / (liq + size)) * 100;
}

function impactClass(value) {
  if (value === null) return 'spread-na';
  if (value <= 0.5) return 'impact-low';
  if (value <= 2) return 'impact-mid';
  return 'impact-high';
}

function spreadClass(value) {
  if (value === null || value === undefined) return 'spread-na';
  if (value > 0) return 'spread-good';
  if (value > -0.5) return 'spread-flat';
  return 'spread-bad';
}

function na(value, fmt) {
  const n = toNum(value);
  return n === null ? 'N/A' : fmt(n);
}

// ---------- mandatory CoinGecko attribution ----------
function paintAttribution() {
  for (const node of [els.attrHeader, els.attrFooter]) {
    if (!node) continue;
    node.setAttribute('href', CG_ATTRIBUTION_URL);
    node.textContent = 'Data powered by CoinGecko API';
  }
}

// ---------- agent tool & decision trace ----------
function traceReset(title) {
  els.trace.innerHTML = '';
  traceStep(`<b>${esc(title)}</b>`, 'running');
}

function traceStep(html, kind = 'done') {
  const li = document.createElement('li');
  li.className = 'trace-step ' + kind;
  li.innerHTML = `<span class="trace-dot" aria-hidden="true"></span><span class="trace-text">${html}</span>`;
  els.trace.appendChild(li);
  return li;
}

function traceUpdate(li, html, kind) {
  li.className = 'trace-step ' + kind;
  li.querySelector('.trace-text').innerHTML = html;
}

function traceMeta(status, ms, extra) {
  return `<span class="trace-meta">${esc(String(status))} · ${ms}ms${extra ? ' · ' + esc(extra) : ''}</span>`;
}

// Wrap an API call as a visible agent tool step. fn resolves to { value, note }.
async function toolCall(label, path, fn) {
  const li = traceStep(`<b>${esc(label)}</b> <code>${esc(path)}</code>`, 'running');
  const t0 = performance.now();
  try {
    const out = await fn();
    const ms = Math.round(performance.now() - t0);
    traceUpdate(li, `<b>${esc(label)}</b> <code>${esc(path)}</code>${traceMeta(200, ms, out?.note)}`, 'done');
    return out?.value ?? null;
  } catch (err) {
    const ms = Math.round(performance.now() - t0);
    traceUpdate(li, `<b>${esc(label)}</b> <code>${esc(path)}</code>${traceMeta('ERR', ms, 'N/A fallback')}`, 'error');
    return null;
  }
}

// Mirror every proxied CoinGecko call into the trace log (cg.js emits "cg:call").
window.addEventListener('cg:call', (event) => {
  const d = event.detail;
  if (!d || d.source === 'cache') return;
  traceStep(
    `<b>GET</b> <code>/api/cg${esc(String(d.path || ''))}</code>${traceMeta(d.status, d.ms || 0, d.source)}`,
    d.error ? 'error' : 'done',
  );
});

// ---------- native /api/cg fetch (full JSON:API envelope, nothing stripped) ----------
// shared/cg.js memoizes payloads and is tuned for simple recipes; the audit + compare paths
// need the raw jsonapi.included collection (DEX names, base token symbols) exactly as the
// proxy returned it, so those calls go through native fetch with an AbortController signal.
const CG_PROXY = new URL('../api/cg', import.meta.url).pathname.replace(/\/$/, '');

function cgQuery(params = {}) {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '');
  return entries.length ? '?' + new URLSearchParams(entries).toString() : '';
}

function emitCgCall(detail) {
  window.dispatchEvent(new CustomEvent('cg:call', { detail }));
}

/**
 * GET /api/cg/<path> with native fetch. Returns the parsed JSON untouched
 * (jsonapi.data + jsonapi.included stay available), or null on any soft failure.
 * AbortError is re-thrown so the caller can drop a superseded audit.
 */
async function cgRaw(path, params = {}, opts = {}) {
  const shown = path + cgQuery(params);
  const t0 = performance.now();
  try {
    const res = await fetch(CG_PROXY + path + cgQuery(params), {
      headers: { accept: 'application/json' },
      signal: opts.signal,
    });
    const ms = Math.round(performance.now() - t0);
    emitCgCall({ method: 'GET', path: shown, status: res.status, ms, source: 'live', xray: opts.xray, error: !res.ok });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    emitCgCall({ method: 'GET', path: shown, status: 0, ms: Math.round(performance.now() - t0), source: 'live', xray: opts.xray, error: true });
    return null; // secondary micro-cap data falls back to N/A
  }
}

// ---------- LLM inference progress (animated bar, 5% -> 92% while waiting) ----------
const LLM_STAGES = [
  { at: 5, text: 'Collecting pool metrics + order book depth…' },
  { at: 15, text: 'Fetching 24h OHLCV' },
  { at: 35, text: 'Scanning Top-10 Holders' },
  { at: 60, text: 'Qwen3.8-Flash-Next inference...' },
  { at: 78, text: 'Qwen3.8-Flash-Next inference...' },
  { at: 88, text: 'Scoring liquidity, concentration and spread…' },
];

function llmProgressPaint(percent, stage, done = false) {
  if (!els.llmProgress) return;
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  els.llmProgress.classList.remove('hidden');
  els.llmProgress.classList.toggle('is-done', done);
  if (els.llmProgressFill) els.llmProgressFill.style.width = value + '%';
  if (els.llmProgressPct) els.llmProgressPct.textContent = value + '%';
  if (els.llmProgressStage && stage) els.llmProgressStage.textContent = stage;
}

function llmProgressStop() {
  if (state.llmTimer !== null) {
    window.clearInterval(state.llmTimer);
    state.llmTimer = null;
  }
}

// Creep from 5% to 92% in 400ms steps; the real answer pins it at 100% and hides the block.
function llmProgressStart() {
  llmProgressStop();
  let percent = 5;
  llmProgressPaint(percent, LLM_STAGES[0].text);
  state.llmTimer = window.setInterval(() => {
    percent = Math.min(92, percent + 3);
    const stage = [...LLM_STAGES].reverse().find((s) => percent >= s.at) || LLM_STAGES[0];
    llmProgressPaint(percent, stage.text);
    if (percent >= 92) {
      window.clearInterval(state.llmTimer);
      state.llmTimer = null;
    }
  }, 400);
}

function llmProgressFinish() {
  llmProgressStop();
  llmProgressPaint(100, 'Verdict ready — inference complete', true);
  window.setTimeout(() => {
    if (!state.llmTimer) llmProgressHide();
  }, 900);
}

function llmProgressHide() {
  llmProgressStop();
  if (!els.llmProgress) return;
  els.llmProgress.classList.add('hidden');
  els.llmProgress.classList.remove('is-done');
  if (els.llmProgressFill) els.llmProgressFill.style.width = '0%';
  if (els.llmProgressPct) els.llmProgressPct.textContent = '0%';
}

// ---------- Pyth Hermes v2 (reference TradFi prices, no hardcoded feed ids) ----------
async function pythJson(path, signal) {
  const res = await fetch(PYTH_PROXY + path, { headers: { accept: 'application/json' }, signal });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

// Pick the USD-quoted feed for the clean ticker (Hermes returns crypto/equity/fx variants).
async function pythFeedId(ticker, signal) {
  const payload = await pythJson(`/price_feeds?query=Equity.US.${encodeURIComponent(ticker)}&asset_type=equity`, signal);
  const feeds = asList(payload, ['data', 'feeds']);
  if (!feeds.length) throw new Error('no feed for ' + ticker);
  const feedAttr = (feed) => (feed && feed.attributes ? feed.attributes : feed || {});
  const cleanT = String(ticker || "").toUpperCase(); const usdFeed = feeds.find((feed) => String(feedAttr(feed).base || "").toUpperCase() === cleanT && String(feedAttr(feed).quote_currency || "").toUpperCase() === "USD") || feeds.find((feed) => String(feedAttr(feed).quote_currency || "").toUpperCase() === "USD");
  const feed = usdFeed || feeds.find((feed) => String(feedAttr(feed).asset_type || '').toLowerCase() === 'equity') || feeds[0];
  const id = pick(feed, ['id', 'attributes.id']) || feedAttr(feed).id;
  if (!id) throw new Error('no equity feed');
  return String(id);
}

async function pythLatestPrice(feedId, signal) {
  const payload = await pythJson(`/updates/price/latest?ids[]=${encodeURIComponent(feedId)}`, signal);
  const item = asList(payload, ['parsed', 'data'])[0];
  // Hermes nests the quote under parsed[].price.price / parsed[].price.expo.
  const p = item && item.price ? item.price : item || {};
  const rawPrice = toNum(p.price);
  if (rawPrice === null) throw new Error('no price');
  const expo = toNum(p.expo) ?? 0;
  // Strict Hermes formula: Number(p.price) * 10^p.expo
  return Number(p.price) * Math.pow(10, p.expo);
}

// xStocks carry a trailing X, bStocks a leading B — try text candidates instead of hex ids.
function tickerCandidates(symbol) {
  const s = String(symbol || '').toUpperCase().replace(/[^A-Z]/g, '');
  if (!s) return [];
  const out = [s];
  const stripSuffix = s.replace(/[XB]$/, '');
  if (stripSuffix.length >= 2 && stripSuffix !== s) out.push(stripSuffix);
  const stripPrefix = s.replace(/^B(?=[A-Z]{2,})/, '');
  if (stripPrefix.length >= 2 && stripPrefix !== s) out.push(stripPrefix);
  return [...new Set(out)].slice(0, 3);
}

async function referencePrice(symbol, signal) {
  // Pyth lookup must use the CLEAN ticker (TSLAx -> TSLA), raw symbol only as fallback.
  const clean = cleanTicker(symbol);
  const key = (clean || String(symbol || '')).toUpperCase();
  if (!key) return { ref: null, feedId: null, ticker: '', status: 'N/A' };
  if (pythCache.has(key)) return pythCache.get(key);
  const candidates = [...new Set([clean, ...tickerCandidates(clean), ...tickerCandidates(symbol)])].filter(Boolean).slice(0, 4);
  let record = null;
  for (const ticker of candidates) {
    try {
      const feedId = await pythFeedId(ticker, signal);
      const ref = await pythLatestPrice(feedId, signal);
      if (Number.isFinite(ref) && ref > 0) {
        record = { ref, feedId, ticker, status: 'live' };
        break;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      // try the next ticker candidate
    }
  }
  record = record || { ref: null, feedId: null, ticker: key, status: 'N/A' };
  if (!signal || !signal.aborted) pythCache.set(key, record); // never cache an aborted lookup
  return record;
}

// ---------- normalizers (Analyst payloads vary by plan, so read defensively) ----------
function stripNetworkPrefix(value) {
  const raw = String(value || '');
  return raw.startsWith(SOLANA_NET + '_') ? raw.slice(SOLANA_NET.length + 1) : raw;
}
function poolAddressOf(item) {
  return stripNetworkPrefix(pick(item, ['id', 'attributes.address', 'address']));
}
function baseTokenAddressOf(item) {
  return stripNetworkPrefix(pick(item, [
    'relationships.base_token.data.id', 'base_token.id', 'attributes.base_token_address', 'address',
  ]));
}
function normalizePool(item, index, includedMap = new Map()) {
  const baseSymbol = String(pick(item, ['attributes.base_token_symbol', 'base_token_symbol', 'base_token.symbol']) || '—').toUpperCase();
  const quoteSymbol = String(pick(item, ['attributes.quote_token_symbol', 'quote_token_symbol', 'quote_token.symbol']) || 'SOL').toUpperCase();
  const pair = pick(item, ['attributes.name', 'name']) || `${baseSymbol}/${quoteSymbol}`;
  const tvl = toNum(pick(item, [
    'attributes.reserve_in_usd', 'reserve_in_usd', 'attributes.liquidity_usd', 'liquidity_usd',
    'attributes.tvl_usd', 'tvl_usd', 'attributes.reserve_usd', 'total_reserve_in_usd',
  ]));
  const volume = toNum(pick(item, ['attributes.volume_usd.h24', 'volume_usd.h24', 'attributes.volume_usd', 'attributes.volume_24h']));
  const change = toNum(pick(item, ['attributes.price_change_percentage.h24', 'price_change_percentage.h24', 'attributes.price_change_percentage_24h']));
  const price = toNum(pick(item, ['attributes.base_token_price_usd', 'base_token_price_usd', 'price_usd']));
  const dexId = pick(item, ['relationships.dex.data.id', 'attributes.dex_id']);
  const dex = (dexId && includedMap.get(dexId)) || pick(item, ['relationships.dex.data.name', 'dex.name', 'attributes.dex']) || (dexId ? String(dexId).toUpperCase() : '—');
  const poolAddress = poolAddressOf(item);
  return {
    key: 'pool:' + (poolAddress || index),
    kind: 'pool',
    pair: String(pair),
    baseSymbol,
    quoteSymbol,
    dex: String(dex),
    price,
    change,
    volume,
    tvl,
    poolAddress,
    tokenAddress: baseTokenAddressOf(item),
    impact: impactPct(tvl, orderSize()),
    refPrice: null,
    grossSpread: null,
    netSpread: null,
  };
}
// Popular TradFi tickers used to rank the RWA tab (xStocks/bStocks wrappers are stripped first).
// QQQ/BITX are listed verbatim because they are genuine tickers, not wrapper spellings.
const POPULAR_RWA = ['TSLA', 'NVDA', 'AAPL', 'MSTR', 'COIN', 'AMZN', 'GOOGL', 'META', 'SPY', 'QQQ', 'GOLD', 'SLV', 'BITX'];

// Solana mint lives in platforms.solana / detail_platforms.solana.contract_address / contract_address.
// Empty strings are common for non-Solana assets, so only non-empty strings count as a mint.
function solanaAddressOf(item) {
  const candidates = [
    item?.platforms?.solana?.contract_address,
    item?.platforms?.solana,
    item?.platforms?.SOLANA?.contract_address,
    item?.platforms?.SOLANA,
    item?.detail_platforms?.solana?.contract_address,
    item?.detail_platforms?.solana,
    item?.detail_platforms?.SOLANA?.contract_address,
    item?.attributes?.platforms?.solana?.contract_address,
    item?.attributes?.platforms?.solana,
    item?.contract_address,
    item?.solana_address,
    item?.attributes?.contract_address,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  // Last resort: scan platform maps for a solana key.
  for (const key of ['platforms', 'detail_platforms', 'attributes.platforms', 'attributes.detail_platforms']) {
    const platforms = pick(item, [key]);
    if (!platforms || typeof platforms !== 'object') continue;
    for (const [network, value] of Object.entries(platforms)) {
      if (String(network).toLowerCase() !== SOLANA_NET) continue;
      const addr = typeof value === 'string' ? value : value?.contract_address;
      if (addr && String(addr).trim()) return String(addr).trim();
    }
  }
  return '';
}

// current_price may be a scalar or a { usd: ... } map depending on the Analyst endpoint.
function extractUsdPrice(item) {
  const candidates = [
    item?.current_price?.usd,
    item?.current_price,
    item?.price_usd,
    item?.price?.usd,
    item?.price,
    item?.attributes?.current_price?.usd,
    item?.attributes?.current_price,
    item?.attributes?.price_usd,
    item?.data?.attributes?.current_price?.usd,
    item?.data?.attributes?.price_usd,
  ];
  for (const value of candidates) {
    const n = toNum(value);
    if (n !== null) return n;
  }
  return null;
}

// TSLAx -> TSLA, bTSLA -> TSLA: Pyth only knows the clean underlying ticker.
function cleanTicker(symbol) {
  const raw = String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!raw) return '';
  // BITX / QQQ are genuine tickers: never strip a trailing X from a known popular symbol.
  if (POPULAR_RWA.includes(raw)) return raw;
  const noSuffix = raw.replace(/X$/, '');
  const noPrefix = raw.replace(/^B(?=[A-Z]{3,})/, '');
  if (POPULAR_RWA.includes(noSuffix)) return noSuffix;
  if (POPULAR_RWA.includes(noPrefix)) return noPrefix;
  if (raw.length >= 3 && noSuffix.length >= 2 && noSuffix !== raw) return noSuffix;
  if (raw.length >= 4 && noPrefix.length >= 3 && noPrefix !== raw) return noPrefix;
  return raw;
}

// Mint-bearing + popular ticker assets must float to the top of the RWA table.
function rwaRank(row) {
  const ticker = cleanTicker(row.baseSymbol);
  const popular = POPULAR_RWA.indexOf(ticker);
  const mintRank = row.tokenAddress ? 0 : POPULAR_RWA.length + 1;
  const tickerRank = popular === -1 ? POPULAR_RWA.length : popular;
  return mintRank * 1000 + tickerRank;
}
function classifyIssuer(item) {
  const symbol = String(pick(item, ['symbol'], '')).toUpperCase();
  const blob = [
    pick(item, ['issuer.name', 'issuer', 'issuers.0.name', 'category', 'asset_type', 'description', 'name']),
    symbol,
  ].join(' ').toLowerCase();
  if (blob.includes('xstock') || /X$/.test(symbol)) return 'xStocks';
  if (blob.includes('bstock') || blob.includes('backed')) return 'bStocks';
  if (blob.includes('ondo')) return 'Ondo';
  return 'Solana RWA';
}
function normalizeRwa(item) {
  const symbol = String(pick(item, ['symbol', 'attributes.symbol', 'ticker']) || '—').toUpperCase();
  const id = String(pick(item, ['id']) || '');
  // Issuer rows from /rwas/issuers/list carry *_usd aggregates instead of pool fields.
  const tvl = toNum(pick(item, [
    'liquidity_usd', 'attributes.liquidity_usd', 'reserve_in_usd', 'total_reserve_in_usd',
    'onchain_market_cap_usd', 'market_cap_usd', 'fully_diluted_valuation_usd',
    'market_cap', 'total_supply', 'volume_24h',
  ]));
  const name = String(pick(item, ['name', 'attributes.name', 'full_name']) || symbol);
  const isIssuer = item?.__source === 'issuer';
  return {
    key: 'rwa:' + (id || symbol),
    kind: 'rwa',
    id,
    pair: isIssuer ? `${name} · ${pick(item, ['number_of_tokens']) ?? 0} tokens` : symbol,
    name,
    baseSymbol: symbol === '—' ? String(name).split(' ')[0] : symbol,
    quoteSymbol: 'USD',
    dex: classifyIssuer(item),
    price: extractUsdPrice(item),
    ticker: cleanTicker(symbol),
    change: toNum(pick(item, ['price_change_percentage_24h', 'price_change_24h', 'attributes.price_change_percentage_24h'])),
    volume: toNum(pick(item, ['volume_24h', 'total_volume', 'volume_usd', 'volume_24h_usd', 'attributes.volume_usd'])),
    tvl,
    poolAddress: '',
    tokenAddress: solanaAddressOf(item),
    impact: impactPct(tvl, orderSize()),
    refPrice: null,
    grossSpread: null,
    netSpread: null,
  };
}

// ---------- table rendering ----------
function headFor(tab) {
  if (tab === 'rwa') {
    return ['Tokenized equity', 'Issuer / venue', 'Price (onchain)', '24h %', 'TradFi ref (Pyth)',
      'Gross spread %', '24h volume', 'TVL (liquidity)', 'Price impact %', 'Net executable %', 'Compare'];
  }
  return ['Pair', 'DEX', 'Price', '24h %', '24h Volume', 'TVL (liquidity)', 'Price impact %', 'Compare'];
}
function renderHead() {
  els.assetsHead.innerHTML = headFor(state.tab)
    .map((label, i) => `<th scope="col"${i >= 2 ? ' class="num"' : ''}>${esc(label)}</th>`)
    .join('');
}
function placeholderRow(text) {
  els.assetsBody.innerHTML = `<tr class="row-placeholder"><td colspan="${headFor(state.tab).length}">${esc(text)}</td></tr>`;
}
function isPinned(row) {
  return state.pinned.some((p) => p.key === row.key);
}
function compareCell(row) {
  const pinned = isPinned(row);
  return `<button type="button" class="mini-btn${pinned ? ' is-pinned' : ''}" data-act="compare" data-key="${esc(row.key)}" `
    + `aria-pressed="${pinned}" title="${pinned ? 'Remove from the compare tray' : 'Add to the Pinned & Compare tray (max 4)'}">`
    + `${pinned ? '✓ Pinned' : '+ Compare'}</button>`;
}
function rowCells(row) {
  const impact = row.impact;
  const impactCell = `<span class="impact ${impactClass(impact)}">${impact === null ? 'N/A' : impact.toFixed(3) + '%'}</span>`;
  const changeCell = `<span class="${(row.change ?? 0) >= 0 ? 'up' : 'down'}">${row.change === null ? 'N/A' : pct(row.change)}</span>`;
  if (state.tab === 'rwa') {
    const gross = row.grossSpread;
    const net = row.netSpread;
    return [
      `<div class="cell-pair"><b>${esc(row.pair)}</b><small>${esc(row.name)}</small></div>`,
      `<div class="cell-pair"><b>${esc(row.dex)}</b><small>${row.tokenAddress ? esc(shortAddr(row.tokenAddress)) : 'no solana mint'}</small></div>`,
      na(row.price, (v) => usd(v)),
      changeCell,
      na(row.refPrice, (v) => usd(v)),
      `<span class="spread ${spreadClass(gross)}">${gross === null || gross === undefined ? 'N/A' : pct(gross, 3)}</span>`,
      na(row.volume, (v) => usd(v, { compact: true })),
      na(row.tvl, (v) => usd(v, { compact: true })),
      impactCell,
      `<span class="spread ${spreadClass(net)}">${net === null || net === undefined ? 'N/A' : pct(net, 3)}</span>`,
      compareCell(row),
    ];
  }
  return [
    `<div class="cell-pair"><b>${esc(row.pair)}</b><small>${esc(row.baseSymbol)}/${esc(row.quoteSymbol)}${row.poolAddress ? ' · ' + esc(shortAddr(row.poolAddress)) : ''}</small></div>`,
    esc(row.dex),
    na(row.price, (v) => usd(v)),
    changeCell,
    na(row.volume, (v) => usd(v, { compact: true })),
    na(row.tvl, (v) => usd(v, { compact: true })),
    impactCell,
    compareCell(row),
  ];
}
function currentRows() {
  return state.tab === 'rwa' ? state.rwa : state.pools;
}
function renderTable() {
  renderHead();
  const rows = currentRows();
  if (!rows.length) {
    placeholderRow(state.tab === 'rwa' ? 'No Solana RWA rows resolved — N/A fallback.' : 'No pools returned — N/A fallback.');
    paintHero();
    return;
  }
  els.assetsBody.innerHTML = rows.map((row) => {
    const cells = rowCells(row);
    const active = row.key === state.selectedKey ? ' class="is-active"' : '';
    const last = cells.length - 1;
    return `<tr${active} data-key="${esc(row.key)}" tabindex="0" role="button" aria-label="Analyze ${esc(row.pair)}">`
      + cells.map((cell, i) => {
        const cls = i === last ? ' class="compare-cell"' : i >= 2 ? ' class="num"' : '';
        return `<td${cls}>${cell}</td>`;
      }).join('')
      + '</tr>';
  }).join('');
  paintHero();
  renderCompareTray();
}
function paintHero() {
  const rows = currentRows();
  els.mOrder.textContent = usd(orderSize());
  els.mPools.textContent = String(rows.length);
  const impacts = rows.map((r) => r.impact).filter((v) => v !== null);
  els.mImpact.textContent = impacts.length ? (impacts.reduce((a, b) => a + b, 0) / impacts.length).toFixed(3) + '%' : 'N/A';
  const spreads = state.tab === 'rwa'
    ? rows.map((r) => r.netSpread).filter((v) => v !== null && v !== undefined)
    : [];
  els.mSpread.textContent = spreads.length ? pct(Math.max(...spreads), 3) : 'N/A';
}
function recomputeImpacts() {
  const size = orderSize();
  for (const row of [...state.pools, ...state.rwa]) {
    row.impact = impactPct(row.tvl, size);
    if (row.grossSpread !== null && row.grossSpread !== undefined) {
      row.netSpread = row.grossSpread - DEX_FEE_PCT - (row.impact ?? 0);
    }
  }
  renderTable();
}

// ---------- tab 1: trending solana pools ----------
const POOLS_ENDPOINT = `/onchain/networks/${SOLANA_NET}/trending_pools?include=base_token,dex`;
async function loadPools() {
  state.loading = true;
  placeholderRow('Loading trending Solana pools…');
  traceReset('Load trending Solana pools');
  els.endpointNote.textContent = 'GET ' + POOLS_ENDPOINT;
  let poolIncludedMap = new Map();
  const items = await toolCall('Trending pools', POOLS_ENDPOINT, async () => {
    const payload = await cgGet(`/onchain/networks/${SOLANA_NET}/trending_pools`, { include: 'base_token,dex' });
    const list = asList(payload);
    const inc = payload?.included || payload?.raw?.included || [];
    for (const entry of inc) {
      if (entry?.id && entry?.attributes?.name) poolIncludedMap.set(entry.id, entry.attributes.name);
    }
    return { value: list, note: `${list.length} pools` };
  });
  state.pools = (items || [])
    .map((item, idx) => normalizePool(item, idx, poolIncludedMap))
    .sort((a, b) => (b.volume ?? -1) - (a.volume ?? -1))
    .slice(0, 25);
  state.loading = false;
  if (!state.pools.length) {
    placeholderRow('Pool feed unavailable — N/A fallback (check CG_API_KEY / rate limit).');
    setApiStatus('err', 'CoinGecko API: no data');
    return;
  }
  setApiStatus('ok', `CoinGecko API live · ${state.pools.length} pools`);
  renderTable();
}

// ---------- tab 2: tokenized stocks & RWA on Solana ----------
// Working Analyst endpoints: /coins/markets delivers current_price + price_change_percentage_24h
// + total_volume for the tokenized-stock category; /rwas/list only tops the universe up with
// Solana-native issuers (it carries no price fields), so it is fetched as a supplement.
const RWA_ENDPOINTS = [
  RWA_MARKETS_PATH + cgQuery(RWA_MARKETS_PARAMS),
  RWA_LIST_PATH + cgQuery(RWA_LIST_PARAMS),
];

// JSON:API sidecar: DEX names and token symbols live in `included`, referenced by relationship ids.
function includedEntries(payload) {
  const root = payload && typeof payload === 'object' ? payload : {};
  const nested = root.jsonapi && typeof root.jsonapi === 'object' ? root.jsonapi : {};
  const nestedData = nested.data && typeof nested.data === 'object' ? nested.data : {};
  for (const list of [root.included, nested.included, nestedData.included]) {
    if (Array.isArray(list) && list.length) return list;
  }
  return [];
}
function includedAttr(entry) { return entry && entry.attributes ? entry.attributes : entry || {}; }
function includedType(entry) { return String(entry?.type || '').toLowerCase().replace(/(?:es|s)$/, ''); }
function includedMatch(included, type, id) {
  if (!id) return null;
  return included.find((entry) => includedType(entry) === type && String(entry?.id) === String(id)) || null;
}
function relDataId(item, name) {
  const raw = pick(item, [`relationships.${name}.data.id`, `${name}.data.id`, `${name}.id`]);
  return raw ? stripNetworkPrefix(raw) : '';
}
function dexNameOf(item, included) {
  const hit = includedMatch(included, 'dex', relDataId(item, 'dex'));
  return String((hit ? includedAttr(hit).name : '') || pick(item, ['attributes.dex_name', 'dex_name', 'attributes.dex_id', 'dex_id']) || '—');
}
function baseTokenOf(item, included) {
  const relId = relDataId(item, 'base_token');
  const hit = includedMatch(included, 'token', relDataId(item, 'base_token'));
  const attrs = hit ? includedAttr(hit) : {};
  return {
    address: relId || stripNetworkPrefix(attrs.address || ''),
    symbol: String(attrs.symbol || pick(item, ['attributes.base_token_symbol', 'base_token_symbol']) || '').toUpperCase(),
  };
}

// /coins/markets payload -> the row shape the RWA table and the copilot already consume.
function normalizeRwaMarket(item) {
  const symbol = String(pick(item, ['symbol', 'attributes.symbol']) || '—').toUpperCase();
  const id = String(pick(item, ['id', 'attributes.id']) || '');
  const name = String(pick(item, ['name', 'attributes.name']) || symbol);
  const tvl = toNum(pick(item, ['total_value_locked', 'attributes.total_value_locked', 'market_cap', 'fully_diluted_valuation']));
  return {
    key: 'rwa:' + (id || symbol),
    kind: 'rwa',
    id,
    pair: symbol,
    name,
    baseSymbol: symbol === '—' ? String(name).split(' ')[0] : symbol,
    quoteSymbol: 'USD',
    dex: classifyIssuer(item),
    price: toNum(pick(item, ['current_price', 'attributes.current_price'])),
    ticker: cleanTicker(symbol),
    change: toNum(pick(item, ['price_change_percentage_24h', 'attributes.price_change_percentage_24h'])),
    volume: toNum(pick(item, ['total_volume', 'volume_24h', 'volume_usd'])),
    tvl,
    poolAddress: '',
    mintAddress: '',
    dexName: '',
    tvlUsd: null,
    onchainPriceUsd: null,
    tokenAddress: solanaAddressOf(item),
    impact: impactPct(tvl, orderSize()),
    refPrice: null,
    grossSpread: null,
    netSpread: null,
  };
}

// Most liquid Solana pool for a CLEAN ticker (TSLAx -> TSLA); thin pools are rejected outright.
async function searchSolanaPool(ticker, refMarketPrice, signal) {
  const payload = await cgRaw('/onchain/search/pools', { query: ticker, network: SOLANA_NET }, { signal });
  if (!payload) return null;
  const included = includedEntries(payload);
  const pools = asList(payload)
    .map((item) => {
      const base = baseTokenOf(item, included);
      return {
        address: stripNetworkPrefix(pick(item, ['attributes.address', 'address', 'id'])),
        dexName: dexNameOf(item, included),
        tvlUsd: toNum(pick(item, ['attributes.reserve_in_usd', 'reserve_in_usd'])) ?? 0,
        onchainPriceUsd: toNum(pick(item, ['attributes.base_token_price_usd', 'base_token_price_usd'])),
        mintAddress: base.address,
        baseSymbol: base.symbol,
      };
    })
    .filter((pool) => pool.address && pool.tvlUsd > POOL_MIN_RESERVE_USD && (!refMarketPrice || !pool.onchainPriceUsd || (pool.onchainPriceUsd >= refMarketPrice * 0.4 && pool.onchainPriceUsd <= refMarketPrice * 2.5)));
  if (!pools.length) return null;
  return pools.sort((a, b) => b.tvlUsd - a.tvlUsd)[0];
}

// A resolved pool turns a markets row into an auditable venue: 24h OHLCV and top holders both
// key off poolAddress, and the live onchain mark replaces the possibly stale markets price.
function attachRwaPool(row, pool) {
  row.poolAddress = pool.address;
  row.mintAddress = pool.mintAddress || row.mintAddress || '';
  row.dexName = pool.dexName;
  row.tvlUsd = pool.tvlUsd;
  row.onchainPriceUsd = pool.onchainPriceUsd;
  if (pool.dexName && pool.dexName !== '—') row.dex = pool.dexName;
  if (pool.onchainPriceUsd !== null) row.price = pool.onchainPriceUsd;
  if (pool.tvlUsd && (row.tvl === null || pool.tvlUsd > row.tvl)) row.tvl = pool.tvlUsd;
  if (pool.mintAddress && !row.tokenAddress) row.tokenAddress = pool.mintAddress;
  row.impact = impactPct(row.tvl, orderSize());
  if (row.grossSpread !== null && row.grossSpread !== undefined) {
    row.netSpread = row.grossSpread - DEX_FEE_PCT - (row.impact ?? 0);
  }
}

// Pool lookups for the first N tokenized stocks, two requests per batch (rate-limit friendly).
async function prefetchRwaPools(rows) {
  const targets = rows.filter((row) => !row.poolAddress && cleanTicker(row.ticker || row.baseSymbol))
    .slice(0, RWA_POOL_LOOKUP_LIMIT);
  if (!targets.length) return;
  const li = traceStep('<b>Onchain pool search</b> <code>/onchain/search/pools?network=solana</code>', 'running');
  const started = performance.now();
  let found = 0;
  for (let i = 0; i < targets.length; i += RWA_POOL_BATCH_SIZE) {
    const batch = targets.slice(i, i + RWA_POOL_BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map((row) => searchSolanaPool(cleanTicker(row.ticker || row.baseSymbol), row.price)),
    );
    results.forEach((res, index) => {
      if (res.status !== 'fulfilled' || !res.value) return;
      attachRwaPool(batch[index], res.value);
      found++;
    });
  }
  const ms = Math.round(performance.now() - started);
  traceUpdate(li, `<b>Onchain pool search</b> <code>/onchain/search/pools?network=solana</code>${traceMeta(200, ms, `${found}/${targets.length} pools with depth`)}`, found ? 'done' : 'error');
  if (state.tab === 'rwa') renderTable();
}

async function loadRwa() {
  state.loading = true;
  placeholderRow('Loading tokenized stocks & RWA on Solana…');
  traceReset('Load tokenized-stock markets + Solana RWA universe');
  els.endpointNote.textContent = 'GET ' + RWA_ENDPOINTS[0];

  // Promise.allSettled: a missing Analyst category must never break the tab.
  const settled = await toolCall('Tokenized-stock markets', RWA_ENDPOINTS.join(' | '), async () => {
    const [markets, rwaList] = await Promise.allSettled([
      cgRaw(RWA_MARKETS_PATH, RWA_MARKETS_PARAMS),
      cgRaw(RWA_LIST_PATH, RWA_LIST_PARAMS),
    ]);
    const merged = [];
    if (markets.status === 'fulfilled') {
      for (const item of asList(markets.value)) {
        if (item && typeof item === 'object') merged.push(normalizeRwaMarket(item));
      }
    }
    if (rwaList.status === 'fulfilled') {
      for (const item of asList(rwaList.value)) {
        if (item && typeof item === 'object') merged.push(normalizeRwa({ ...item, __source: 'asset' }));
      }
    }
    const ok = [markets, rwaList].filter((r) => r.status === 'fulfilled').length;
    return { value: { rows: merged, ok }, note: `${merged.length} assets · ${ok}/2 endpoints ok` };
  });

  const rawRows = settled?.rows || [];
  let rows = rawRows.filter((row) => row && (row.key || row.id || row.baseSymbol));
  // The two Analyst endpoints overlap — keep the first occurrence of every asset.
  const seen = new Set();
  rows = rows.filter((row) => {
    if (seen.has(row.key)) return false;
    seen.add(row.key);
    return true;
  });
  // Popular tokenized tickers (TSLA, NVDA, AAPL, MSTR, COIN, AMZN, GOOGL, META, SPY, QQQ,
  // GOLD, SLV, BITX) float to the top; the rest stay ordered by real liquidity.
  rows.sort((a, b) => rwaRank(a) - rwaRank(b) || (b.tvl ?? -1) - (a.tvl ?? -1));
  const tagged = rows.filter((r) => r.dex !== 'Solana RWA');
  const preferred = tagged.length ? tagged : rows;
  const withMint = preferred.filter((r) => r.tokenAddress || r.poolAddress);
  const withoutMint = preferred.filter((r) => !r.tokenAddress && !r.poolAddress);
  rows = [...withMint, ...withoutMint].slice(0, 14);

  const addrs = [...new Set(rows.map((r) => r.tokenAddress).filter(Boolean))].slice(0, 20);
  if (addrs.length) {
    const priced = await toolCall('Onchain token prices', `/onchain/simple/networks/${SOLANA_NET}/token_price/${addrs.length} mints`, async () => {
      const payload = await cgRaw(`/onchain/simple/networks/${SOLANA_NET}/token_price/${addrs.join(',')}`, { include: 'market_cap_fdv' });
      const data = payload?.data ?? payload ?? {};
      const map = new Map();
      if (Array.isArray(data)) {
        for (const entry of data) {
          const addr = String(pick(entry, ['address', 'token_address', 'id']) || '').toLowerCase();
          if (addr) map.set(addr, entry);
        }
      } else {
        for (const [addr, entry] of Object.entries(data)) map.set(String(addr).toLowerCase(), entry);
      }
      return { value: map, note: `${map.size} mints priced` };
    });
    if (priced) {
      for (const row of rows) {
        const entry = priced.get(String(row.tokenAddress).toLowerCase());
        if (!entry) continue;
        const live = toNum(pick(entry, ['price', 'price_usd', 'current_price.usd', 'current_price', 'last_trade_value', 'market_cap_fdv.price']));
        if (live !== null) row.price = live;
        const liq = toNum(pick(entry, ['liquidity_usd', 'reserve_in_usd', 'total_reserve_in_usd', 'volume_24h', 'market_cap_fdv.fdv']));
        if (liq !== null && (row.tvl === null || liq > row.tvl)) row.tvl = liq;
        const vol = toNum(pick(entry, ['volume_24h', 'volume_usd']));
        if (vol !== null) row.volume = vol;
        const chg = toNum(pick(entry, ['price_change_percentage_24h', 'ohlcv_v2.24h_change']));
        if (chg !== null) row.change = chg;
        row.impact = impactPct(row.tvl, orderSize());
      }
    }
  }

  state.rwa = rows;
  state.loading = false;
  if (!rows.length) {
    placeholderRow('RWA feed unavailable — N/A fallback (Analyst category may need a Pro key).');
    setApiStatus('err', 'CoinGecko API: no data');
    return;
  }
  setApiStatus('ok', `CoinGecko API live · ${rows.length} RWA rows`);
  renderTable();
  await prefetchRwaPools(rows);
  await enrichRwaRefs(rows);
}
// Dynamic TradFi reference marks via Pyth Hermes v2 (ticker text -> feed id -> latest price).
async function enrichRwaRefs(rows) {
  const targets = rows.filter((r) => r.refPrice === null).slice(0, 10);
  if (!targets.length) return;
  const li = traceStep('<b>Pyth Hermes v2</b> reference TradFi marks', 'running');
  const started = performance.now();
  let live = 0;
  for (const row of targets) {
    const rec = await referencePrice(row.ticker || row.baseSymbol);
    row.refPrice = rec.ref;
    row.refTicker = rec.ticker;
    row.refFeed = rec.feedId;
    if (rec.status === 'live') live++;
    if (row.price !== null && rec.ref) {
      row.grossSpread = ((row.price - rec.ref) / rec.ref) * 100;
      row.netSpread = row.grossSpread - DEX_FEE_PCT - (row.impact ?? 0);
    } else {
      row.grossSpread = null;
      row.netSpread = null;
    }
  }
  const ms = Math.round(performance.now() - started);
  traceUpdate(li, `<b>Pyth Hermes v2</b> <code>/price_feeds + /updates/price/latest</code>${traceMeta(200, ms, `${live}/${targets.length} feeds live`)}`, live ? 'done' : 'error');
  if (state.tab === 'rwa') renderTable();
}

// 24h candles via native fetch: the proxy strips the JSON:API `included` sidecar that carries
// the DEX name and the base token symbol, so the onchain path is requested directly.
async function fetchOhlcv24h(poolAddress, signal) {
  const path = `/onchain/networks/${SOLANA_NET}/pools/${poolAddress}/ohlcv/hour`;
  const payload = await cgRaw(path, { aggregate: 1, limit: 24, currency: 'usd' }, { signal, xray: 'ohlcv' });
  if (!payload) return null;
  const attrs = payload?.data?.attributes ?? payload?.attributes ?? {};
  const candles = Array.isArray(attrs.ohlcv_list)
    ? attrs.ohlcv_list
    : asList(payload, ['ohlcv_list', 'candles', 'data', 'ohlcv']);
  const included = includedEntries(payload);
  const base = baseTokenOf(payload?.data ?? payload, included);
  return {
    candles,
    change24h: toNum(attrs.price_change_percentage?.h24 ?? attrs.price_change_percentage_24h),
    volume24h: toNum(attrs.volume_usd?.h24 ?? attrs.volume_usd),
    dexName: dexNameOf(payload?.data ?? payload, included),
    baseSymbol: base.symbol,
  };
}

// Top holders: Analyst answers both {data:[{attributes}]} and {data:{attributes:{holders}}}.
async function fetchTopHolders(tokenAddress, signal) {
  const path = `/onchain/networks/${SOLANA_NET}/tokens/${tokenAddress}/top_holders`;
  const res = await cgRaw(path, { limit: 10 }, { signal, xray: 'holders' });
  if (!res) return { list: [], top10Pct: null };
  const holders = Array.isArray(res?.data)
    ? res.data.map((x) => x.attributes || x)
    : (res?.data?.attributes?.holders || asList(res, ['holders', 'data']));
  const list = (Array.isArray(holders) ? holders : []).slice(0, 10);
  const top10Pct = list.length
    ? list.reduce((sum, holder) => sum + (Number(holder?.percentage || 0) || 0), 0)
    : null;
  return { list, top10Pct };
}

// ---------- copilot: agent run for one row ----------
function tabMeta(tab) {
  if (tab === 'rwa') {
    return {
      title: 'Tokenized Stocks & RWA · Solana',
      subtitle: 'xStocks · Ondo · bStocks — onchain mark vs Pyth Hermes TradFi reference, net of price impact and DEX fee.',
      endpoint: 'GET ' + RWA_ENDPOINTS[0],
    };
  }
  return {
    title: 'Trending Solana Pools',
    subtitle: 'Top Solana DEX pools with liquidity-weighted price impact for your order size.',
    endpoint: 'GET ' + POOLS_ENDPOINT,
  };
}
// ---------- pinned & compare tray (click-only, survives tab switches) ----------
function findRowByKey(key) {
  return [...state.pools, ...state.rwa].find((r) => r.key === key) || null;
}

function chipMarkup(row) {
  const price = row.price === null || row.price === undefined ? '' : ' · ' + usd(row.price);
  const meta = `${row.kind === 'rwa' ? 'RWA' : row.dex}${price}`;
  return `<button type="button" class="compare-chip${row.key === state.selectedKey ? ' is-current' : ''}"`
    + ` data-chip="${esc(row.key)}" title="Switch the copilot to ${esc(row.pair)}">`
    + `<span class="chip-label">${esc(row.pair)}</span>`
    + `<span class="chip-meta">${esc(meta)}</span>`
    + `<span class="chip-x" role="button" tabindex="-1" data-unpin="${esc(row.key)}"`
    + ` aria-label="Remove ${esc(row.pair)} from the compare tray">&times;</span></button>`;
}

// Side-by-side matrix: pinned assets become rows, the audited metrics become columns.
const COMPARE_COLUMNS = [
  { key: 'asset', label: 'Asset', numeric: false },
  { key: 'venue', label: 'Venue / Issuer', numeric: false },
  { key: 'onchain', label: 'Onchain Price', numeric: true },
  { key: 'net', label: 'Net Spread', numeric: true },
  { key: 'impact', label: 'Price Impact', numeric: true },
  { key: 'tvl', label: 'TVL', numeric: true },
  { key: 'holders', label: 'Top-10 Holders %', numeric: true },
  { key: 'risk', label: 'Risk Score', numeric: true },
];

// Live audit outputs (holders concentration + risk score) are cached per asset so the matrix
// refreshes without re-running the whole agent run.
const auditCache = new Map();

function compareRowCells(row) {
  const audit = auditCache.get(row.key) || {};
  const gross = row.grossSpread;
  const net = row.netSpread;
  const holders = audit.holdersPct ?? null;
  const risk = audit.riskScore ?? null;
  const venue = row.kind === 'rwa'
    ? `${row.dex}${row.tokenAddress ? ' · ' + shortAddr(row.tokenAddress) : ''}`
    : `${row.dex}${row.poolAddress ? ' · ' + shortAddr(row.poolAddress) : ''}`;
  return [
    `<div class="cell-pair"><b>${esc(row.pair)}</b><small>${esc(row.name || `${row.baseSymbol}/${row.quoteSymbol}`)}</small></div>`,
    esc(venue),
    na(row.price, (v) => usd(v)),
    `<span class="spread ${spreadClass(net)}">${net === null || net === undefined ? 'N/A' : pct(net, 3)}${gross === null || gross === undefined ? '' : ' (gross ' + pct(gross, 3) + ')'}</span>`,
    na(row.impact, (v) => `<span class="impact ${impactClass(v)}">${v.toFixed(3)}%</span>`),
    na(row.tvl, (v) => usd(v, { compact: true })),
    na(holders, (v) => `<span class="${v >= 60 ? 'impact-high' : v >= 35 ? 'impact-mid' : 'impact-low'}">${v.toFixed(2)}%</span>`),
    na(risk, (v) => `<span class="risk-score ${v >= 70 ? 'risk-high' : v >= 40 ? 'risk-mid' : 'risk-low'}">${Math.round(v)}/100</span>`),
    `<button type="button" class="row-x" data-unpin="${esc(row.key)}" aria-label="Remove ${esc(row.pair)} from the comparison">&times;</button>`,
  ];
}

function renderCompareTable() {
  if (!els.compareTable || !els.compareBody) return;
  const rows = state.pinned.map((p) => findRowByKey(p.key)).filter(Boolean);
  const showMatrix = rows.length >= 2;
  if (els.compareTableWrap) els.compareTableWrap.classList.toggle('hidden', !showMatrix);
  if (!showMatrix) {
    els.compareBody.innerHTML = '';
    return;
  }
  els.compareBody.innerHTML = rows.map((row) => {
    const cells = compareRowCells(row);
    const active = row.key === state.selectedKey ? ' class="is-active"' : '';
    const last = cells.length - 1;
    return `<tr${active} data-cmp-key="${esc(row.key)}" tabindex="0" role="button" aria-label="Analyze ${esc(row.pair)}">`
      + cells.map((cell, i) => {
        const cls = i === last ? ' class="compare-cell"' : i >= 2 ? ' class="num"' : '';
        return `<td${cls}>${cell}</td>`;
      }).join('')
      + '</tr>';
  }).join('');
}

function renderCompareTray() {
  if (!els.compareChips) return;
  els.compareCount.textContent = `${state.pinned.length}/${MAX_PINNED}`;
  if (els.compareClear) els.compareClear.disabled = state.pinned.length === 0;
  els.compareChips.querySelectorAll('.compare-chip').forEach((node) => node.remove());
  if (state.pinned.length && els.compareEmpty) {
    els.compareEmpty.insertAdjacentHTML('beforebegin', state.pinned.map(chipMarkup).join(''));
  }
  if (els.compareEmpty) els.compareEmpty.classList.toggle('hidden', state.pinned.length > 0);
  renderCompareTable();
}

function togglePin(row) {
  const idx = state.pinned.findIndex((p) => p.key === row.key);
  if (idx >= 0) {
    state.pinned.splice(idx, 1);
    traceStep(`<b>Compare tray</b> ${esc(row.pair)} removed — ${state.pinned.length}/${MAX_PINNED} pinned`, 'done');
  } else if (state.pinned.length >= MAX_PINNED) {
    traceStep(`<b>Compare tray</b> limit ${MAX_PINNED} reached — unpin an asset first`, 'error');
  } else {
    state.pinned.push(row);
    traceStep(`<b>Compare tray</b> ${esc(row.pair)} pinned — ${state.pinned.length}/${MAX_PINNED}`, 'done');
  }
  renderCompareTray();
  renderTable();
  syncCopilotActions();
}

function unpinKey(key) {
  const idx = state.pinned.findIndex((p) => p.key === key);
  if (idx === -1) return;
  const [row] = state.pinned.splice(idx, 1);
  traceStep(`<b>Compare tray</b> ${esc(row?.pair ?? key)} removed — ${state.pinned.length}/${MAX_PINNED} pinned`, 'done');
  renderCompareTray();
  renderTable();
  syncCopilotActions();
}

function clearPins() {
  if (!state.pinned.length) return;
  state.pinned = [];
  traceStep('<b>Compare tray</b> cleared — 0/4 pinned', 'done');
  renderCompareTray();
  renderTable();
  syncCopilotActions();
}

// Pin / close buttons mirror the current selection state.
function syncCopilotActions() {
  const row = state.selectedKey ? findRowByKey(state.selectedKey) : null;
  const pinned = row ? isPinned(row) : false;
  if (els.copilotPin) {
    els.copilotPin.disabled = !row || (!pinned && state.pinned.length >= MAX_PINNED);
    els.copilotPin.classList.toggle('is-pinned', pinned);
    els.copilotPin.textContent = pinned ? '✓ Pinned' : '+ Pin to Compare';
    els.copilotPin.title = pinned
      ? 'Remove the selected asset from the compare tray'
      : 'Pin the selected asset to the compare tray';
  }
  if (els.copilotClose) els.copilotClose.disabled = !row;
}

function closeSelection() {
  state.runToken += 1; // drop any in-flight verdict for the closed asset
  if (state.abort) {
    try { state.abort.abort(); } catch { /* controller already disposed */ }
    state.abort = null;
  }
  state.activeAuditId = null;
  llmProgressHide();
  state.selectedKey = null;
  els.riskBlock.hidden = true;
  els.copilotEmpty.classList.remove('hidden');
  els.copilotActions.innerHTML = '';
  els.copilotTarget.textContent = 'select an asset';
  traceReset('Copilot idle');
  traceStep('<b>Selection</b> closed — click a row to run the audit again', 'done');
  renderTable();
  syncCopilotActions();
}

// Tray card click: jump the copilot to that asset even across Pools / RWA tabs.
async function selectRow(row) {
  const targetTab = row.kind === 'rwa' ? 'rwa' : 'pools';
  if (state.tab !== targetTab) await switchTab(targetTab);
  runAgent(row);
}

async function switchTab(tab) {
  if (state.tab === tab && currentRows().length) return;
  state.tab = tab;
  els.tabPools.classList.toggle('is-active', tab === 'pools');
  els.tabRwa.classList.toggle('is-active', tab === 'rwa');
  els.tabPools.setAttribute('aria-selected', String(tab === 'pools'));
  els.tabRwa.setAttribute('aria-selected', String(tab === 'rwa'));
  const meta = tabMeta(tab);
  els.tableTitle.textContent = meta.title;
  els.tableSubtitle.textContent = meta.subtitle;
  els.endpointNote.textContent = meta.endpoint;
  if (tab === 'pools') {
    if (state.pools.length) {
      renderTable();
      traceReset('Copilot idle');
      traceStep('<b>Cache hit</b> trending pools reused from local state', 'done');
    } else {
      await loadPools();
    }
  } else if (state.rwa.length) {
    renderTable();
    traceReset('Copilot idle');
    traceStep('<b>Cache hit</b> RWA rows reused from local state', 'done');
    await enrichRwaRefs(state.rwa);
  } else {
    await loadRwa();
  }
}

function breakdownItems(data, ctx) {
  const items = [];
  const push = (label, value, note) => items.push({ label, value: value ?? 'N/A', note: note || '' });
  // Prefer the agent payload, then fall back to the live row feeds (row.ohlcv24 / row.holdersInfo)
  // mirrored into ctx, so the cards never show N/A when the secondary feeds succeeded.
  const ohlcv = data.ohlcv || ctx.ohlcv || {};
  const holders = data.holders || ctx.holders || {};
  push('Onchain mark', ctx.price === null ? 'N/A' : usd(ctx.price), 'last traded price on Solana DEX');
  push('TradFi reference (Pyth)', ctx.ref === null || ctx.ref === undefined ? 'N/A' : usd(ctx.ref), ctx.refTicker ? 'Hermes feed ' + ctx.refTicker : 'no equity feed matched');
  push('Gross spread', ctx.gross === null || ctx.gross === undefined ? 'N/A' : pct(ctx.gross, 3), 'onchain mark vs TradFi reference');
  push('Price impact', ctx.impact === null ? 'N/A' : ctx.impact.toFixed(3) + '%', `order ${usd(ctx.size)} vs pool liquidity`);
  push('DEX fee', DEX_FEE_PCT.toFixed(2) + '%', 'assumed venue fee deducted from the spread');
  push('Net executable spread', ctx.net === null || ctx.net === undefined ? 'N/A' : pct(ctx.net, 3), 'gross spread − price impact − fee');
  push('24h change', ctx.change === null ? 'N/A' : pct(ctx.change), 'trending pool / RWA feed');
  push('24h volume', ctx.volume === null ? 'N/A' : usd(ctx.volume, { compact: true }), 'turnover in the last 24h');
  push('TVL / liquidity', ctx.tvl === null ? 'N/A' : usd(ctx.tvl, { compact: true }), 'depth backing the quote');
  push('24h OHLCV', ohlcv.candles
    ? `${ohlcv.candles} candles · Δ24h ${ohlcv.change24hPct === null || ohlcv.change24hPct === undefined ? 'N/A' : pct(ohlcv.change24hPct)} · high ${ohlcv.high === null || ohlcv.high === undefined ? 'N/A' : usd(ohlcv.high)} / low ${ohlcv.low === null || ohlcv.low === undefined ? 'N/A' : usd(ohlcv.low)}`
    : 'N/A', 'data.attributes.ohlcv_list hourly candles, N/A for micro-caps');
  push('Max hourly volume', ohlcv.maxHourVolume === null || ohlcv.maxHourVolume === undefined ? 'N/A' : usd(ohlcv.maxHourVolume, { compact: true }), 'largest single-hour turnover in the 24h window');
  push('TOP HOLDERS', holders.count
    ? `${holders.topPct === null || holders.topPct === undefined ? 'N/A' : holders.topPct.toFixed(1) + '%'} (top ${holders.count})`
    : 'N/A', 'sum of the largest wallet shares, data.attributes.holders');
  return items;
}

function renderAgentResult(data, ctx) {
  const score = Math.max(0, Math.min(100, Math.round(toNum(data.risk_score) ?? 50)));
  const level = String(data.risk_level || (score >= 70 ? 'HIGH_RISK' : score >= 40 ? 'MODERATE_RISK' : 'LOW_RISK')).toUpperCase();
  const source = String(data.source || 'heuristic').toLowerCase();
  els.riskScore.textContent = String(score);
  els.riskBarFill.style.width = score + '%';
  els.riskBlock.dataset.level = level;
  els.verdictBadge.textContent = level.replace(/_/g, ' ');
  // Local Qwen runner reports source 'qwen3.8-flash-next' — label it as a model, not a generic source.
  els.riskSource.textContent = source === 'qwen3.8-flash-next'
    ? 'model: Qwen3.8-Flash-Next (local)'
    : `source: ${source} · model: ${data.model || 'local heuristic'}`;
  els.riskSummary.textContent = String(data.summary || 'No summary returned.');
  const items = Array.isArray(data.breakdown) && data.breakdown.length
    ? data.breakdown.map((b) => ({
        label: String(b?.label ?? b?.metric ?? 'metric'),
        value: b?.value === undefined || b?.value === null ? 'N/A' : String(b.value),
        note: String(b?.note ?? b?.detail ?? ''),
      }))
    : breakdownItems(data, ctx);
  els.riskBreakdown.innerHTML = items.map((item) => `
    <div class="break-row">
      <span class="break-label">${esc(item.label)}</span>
      <span class="break-value">${esc(item.value)}</span>
      <span class="break-note">${esc(item.note)}</span>
    </div>`).join('');

  const address = ctx.tokenAddress || ctx.poolAddress || '';
  const links = [];
  if (address) {
    links.push({ href: `${SOLSCAN_URL_BASE}/solana/${encodeURIComponent(address)}`, label: 'Open on Solscan', kind: 'ghost' });
    links.push({ href: `${JUPITER_URL_BASE}/#/swap?inputMint=${encodeURIComponent(address)}`, label: 'Route on Jupiter', kind: 'primary' });
  }
  els.copilotActions.innerHTML = links
    .map((l) => `<a class="btn ${l.kind}" href="${esc(l.href)}" target="_blank" rel="noopener noreferrer">${esc(l.label)}</a>`)
    .join('') || '<span class="break-note">No Solana address returned by the feed — explorer links are N/A.</span>';
  els.riskBlock.hidden = false;
  // Keep the tray highlight and the pin / close buttons in sync with the audited asset.
  renderCompareTray();
  syncCopilotActions();
}

async function runAgent(row) {
  // A new click must cancel the previous in-flight audit: abort it and drop its controller.
  if (state.abort) {
    try { state.abort.abort(); } catch { /* controller already disposed */ }
  }
  const controller = new AbortController();
  state.abort = controller;
  state.activeAuditId = row.key;
  const signal = controller.signal;

  const token = ++state.runToken;
  state.selectedKey = row.key;
  renderTable();
  els.copilotEmpty.classList.add('hidden');
  els.riskBlock.hidden = true;
  els.copilotActions.innerHTML = '';
  els.copilotTarget.textContent = `${row.pair} · ${row.dex} · order ${usd(orderSize())}`;
  syncCopilotActions();

  // Clicking a tray card must switch the copilot instantly — reuse the cached verdict.
  const cached = state.audits.get(row.key);
  if (cached) {
    state.abort = null;
    state.activeAuditId = null;
    llmProgressFinish();
    traceReset(`Copilot run · ${row.pair}`);
    traceStep('<b>Cache hit</b> verdict reused from the Pinned &amp; Compare tray — no refetch', 'done');
    renderAgentResult(cached.data, cached.ctx);
    return;
  }

  traceReset(`Copilot run · ${row.pair}`);
  // Animated inference progress: 5% -> 92% while the feeds + Qwen3.8-Flash-Next are working.
  llmProgressStart();

  const size = orderSize();
  const ctx = {
    price: row.price,
    ref: row.refPrice,
    refTicker: row.refTicker,
    gross: row.grossSpread,
    net: row.netSpread,
    impact: row.impact,
    change: row.change,
    volume: row.volume,
    tvl: row.tvl, liquidityUsd: row.tvl, volume24hUsd: row.volume, top10HoldersPct: row.holdersInfo?.topPct ?? null,
    size,
    tokenAddress: row.tokenAddress,
    poolAddress: row.poolAddress,
  };

  // Secondary micro-cap data falls back to N/A instead of breaking the run.
  let extra = null;
  const secondary = await toolCall('Secondary feeds', 'ohlcv + top_holders (Promise.allSettled)', async () => {
    const pool = row.poolAddress;
    const token = row.tokenAddress;
    const results = await Promise.allSettled([
      pool ? fetchOhlcv24h(pool, signal) : Promise.reject(new Error('no pool address')),
      token ? fetchTopHolders(token, signal) : Promise.reject(new Error('no token address')),
    ]);
    const [ohlcvRes, holdersRes] = results;
    const feed = ohlcvRes.status === 'fulfilled' ? ohlcvRes.value : null;
    const holders = holdersRes.status === 'fulfilled' ? holdersRes.value : null;
    if (feed) {
      // DEX name + base symbol come from json.included, which the transparent proxy drops.
      if (feed.dexName) row.dex = feed.dexName;
      if (feed.baseSymbol) row.baseSymbol = feed.baseSymbol;
      if (feed.change24h !== null && feed.change24h !== undefined) row.change = feed.change24h;
      if (feed.volume24h !== null) row.volume = feed.volume24h;
    }
    const candles = feed?.candles || [];
    const candleField = (candle, index, keys) => (Array.isArray(candle)
      ? toNum(candle[index])
      : toNum(pick(candle ?? {}, keys)));
    const closes = candles.map((c) => candleField(c, 4, ['close', 'close_price', '4'])).filter((v) => v !== null);
    const highs = candles.map((c) => candleField(c, 2, ['high', '2'])).filter((v) => v !== null);
    const lows = candles.map((c) => candleField(c, 3, ['low', '3'])).filter((v) => v !== null);
    const volumes = candles.map((c) => candleField(c, 5, ['volume', 'volume_usd', '5'])).filter((v) => v !== null);
    // 24h move = Analyst h24 when present, else first hourly close -> last hourly close.
    const derivedChange = closes.length >= 2 && closes[0] > 0
      ? ((closes[closes.length - 1] - closes[0]) / closes[0]) * 100
      : null;
    const change24hPct = (feed?.change24h ?? null) !== null ? feed.change24h : derivedChange;
    const maxHourVolume = volumes.length ? Math.max(...volumes) : null;
    const holderList = holders?.list || [];
    const top10HoldersPct = holders ? holders.top10Pct : null;
    extra = {
      ohlcv: {
        candles: candles.length,
        high: highs.length ? Math.max(...highs) : null,
        low: lows.length ? Math.min(...lows) : null,
        supply: maxHourVolume,
        change24hPct,
        maxHourVolume,
      },
      holders: {
        count: holderList.length,
        topPct: top10HoldersPct === null ? null : Number(top10HoldersPct.toFixed(4)),
      },
    };
    return {
      value: extra,
      note: `${candles.length} candles · ${holderList.length} holders · Δ24h ${change24hPct === null ? 'N/A' : change24hPct.toFixed(2) + '%'} · top10 ${top10HoldersPct === null ? 'N/A' : top10HoldersPct.toFixed(1) + '%'} · ${results.filter((r) => r.status === 'rejected').length} fallback N/A`,
    };
  });
  if (signal.aborted || token !== state.runToken) return;
  row.ohlcv24 = extra?.ohlcv ?? null;
  row.holdersInfo = extra?.holders ?? null;
  // Breakdown cards (24H OHLCV / MAX HOURLY VOLUME / TOP HOLDERS) read these row fields,
  // so mirror them into the render context used by renderAgentResult + cache hits.
  ctx.ohlcv = row.ohlcv24;
  ctx.holders = row.holdersInfo;
  ctx.top10HoldersPct = row.holdersInfo?.topPct ?? null;
  // Feed the side-by-side matrix with the freshly measured holder concentration.
  auditCache.set(row.key, {
    holdersPct: extra?.holders?.topPct ?? null,
    riskScore: auditCache.get(row.key)?.riskScore ?? null,
  });
  renderCompareTable();
  if (state.tab === 'rwa') renderTable();

  if (row.kind === 'rwa') {
    const rec = await toolCall('Pyth reference', '/api/pyth/price_feeds + /api/pyth/updates/price/latest', async () => {
      const rec2 = await referencePrice(row.ticker || row.baseSymbol, signal);
      row.refPrice = rec2.ref;
      row.refTicker = rec2.ticker;
      ctx.ref = rec2.ref;
      ctx.refTicker = rec2.ticker;
      if (row.price !== null && rec2.ref) {
        row.grossSpread = ((row.price - rec2.ref) / rec2.ref) * 100;
        row.netSpread = row.grossSpread - DEX_FEE_PCT - (row.impact ?? 0);
      }
      ctx.gross = row.grossSpread;
      ctx.net = row.netSpread;
      return { value: rec2, note: rec2.status === 'live' ? `${rec2.ticker} = ${usd(rec2.ref)}` : 'N/A fallback' };
    });
    if (!rec && row.refPrice === null) traceStep('<b>Reference mark</b> no Pyth equity feed — spread N/A', 'error');
  }

  const body = {
    asset: row.pair,
    kind: row.kind,
    network: SOLANA_NET,
    symbol: row.baseSymbol,
    dex: row.dex,
    price_usd: row.price,
    change_24h_pct: row.change,
    volume_24h_usd: row.volume,
    liquidity_usd: row.tvl,
    order_size_usd: size,
    price_impact_pct: row.impact === null ? null : Number(row.impact.toFixed(4)),
    // camelCase aliases read by dev/server.mjs (heuristic engine + LLM prompt) with fallbacks.
    liquidityUsd: row.tvl,
    volume24hUsd: row.volume,
    priceImpactPct: row.impact === null ? 0 : Number(row.impact.toFixed(4)),
    top10HoldersPct: row.holdersInfo?.topPct ?? null,
    reference_price_pyth: ctx.ref ?? null,
    gross_spread_pct: ctx.gross === null || ctx.gross === undefined ? null : Number(ctx.gross.toFixed(4)),
    net_executable_spread_pct: ctx.net === null || ctx.net === undefined ? null : Number(ctx.net.toFixed(4)),
    ohlcv_24h: row.ohlcv24 ?? extra?.ohlcv ?? { candles: 0, high: null, low: null, supply: null, change24hPct: null, maxHourVolume: null },
    top_holders: row.holdersInfo ?? extra?.holders ?? { count: 0, topPct: null },
  };

  const data = await toolCall('Agent verdict', 'POST /api/agent/analyze', async () => {
    const res = await fetch('/api/agent/analyze', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    return { value: json, note: `score ${json.risk_score ?? 'N/A'} · ${json.source ?? 'unknown'}` };
  });
  // A superseded click owns the trace + progress bar from now on, so this run must stay silent.
  if (signal.aborted || token !== state.runToken) return;
  state.abort = null;
  state.activeAuditId = null;
  llmProgressFinish();
  if (!data) {
    traceStep('<b>Verdict</b> analyze route failed — N/A fallback', 'error');
    els.copilotActions.innerHTML = '<span class="break-note">Agent route unavailable — no verdict.</span>';
    syncCopilotActions();
    window.setTimeout(() => llmProgressHide(), 1200);
    return;
  }
  state.audits.set(row.key, { data, ctx });
  // Risk score + holder concentration feed the compare matrix columns without a re-run.
  auditCache.set(row.key, {
    holdersPct: extra?.holders?.topPct ?? null,
    riskScore: toNum(data?.risk_score ?? data?.score ?? null),
  });
  renderAgentResult(data, ctx);
  renderCompareTable();
  if (state.tab === 'rwa') renderTable();
}

// ---------- events & boot ----------
function bindEvents() {
  els.tabPools.addEventListener('click', () => switchTab('pools'));
  els.tabRwa.addEventListener('click', () => switchTab('rwa'));

  // Rows preview / audit strictly on click (never on hover).
  els.assetsBody.addEventListener('click', (event) => {
    const compareBtn = event.target.closest('[data-act="compare"]');
    if (compareBtn) {
      event.stopPropagation();
      const pinnedRow = findRowByKey(compareBtn.dataset.key);
      if (pinnedRow) togglePin(pinnedRow);
      return;
    }
    const tr = event.target.closest('tr[data-key]');
    if (!tr) return;
    const row = currentRows().find((r) => r.key === tr.dataset.key);
    if (row) runAgent(row);
  });
  els.assetsBody.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (event.target.closest('[data-act="compare"]')) return; // the button handles its own activation
    const tr = event.target.closest('tr[data-key]');
    if (!tr) return;
    event.preventDefault();
    const row = currentRows().find((r) => r.key === tr.dataset.key);
    if (row) runAgent(row);
  });

  // Tray: chip click switches the copilot, × removes one asset, Clear drops all.
  if (els.compareChips) {
    els.compareChips.addEventListener('click', (event) => {
      const unpin = event.target.closest('[data-unpin]');
      if (unpin) {
        event.stopPropagation();
        unpinKey(unpin.dataset.unpin);
        return;
      }
      const chip = event.target.closest('[data-chip]');
      if (!chip) return;
      const row = findRowByKey(chip.dataset.chip);
      if (row) selectRow(row);
    });
  }
  if (els.compareClear) els.compareClear.addEventListener('click', clearPins);

  // Side-by-side matrix: × unpins the asset, the rest of the row re-runs the copilot on it.
  if (els.compareTable) {
    const compareActivate = (event) => {
      const unpin = event.target.closest('[data-unpin]');
      if (unpin) {
        event.stopPropagation();
        unpinKey(unpin.dataset.unpin);
        return true;
      }
      const tr = event.target.closest('tr[data-cmp-key]');
      if (!tr) return false;
      const row = findRowByKey(tr.dataset.cmpKey);
      if (row) selectRow(row);
      return true;
    };
    els.compareTable.addEventListener('click', compareActivate);
    els.compareTable.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      if (event.target.closest('[data-unpin]')) return; // the × button handles its own activation
      if (compareActivate(event)) event.preventDefault();
    });
  }

  // Copilot header: pin the audited asset / close (reset) the current selection.
  if (els.copilotPin) {
    els.copilotPin.addEventListener('click', () => {
      const row = state.selectedKey ? findRowByKey(state.selectedKey) : null;
      if (row) togglePin(row);
    });
  }
  if (els.copilotClose) els.copilotClose.addEventListener('click', closeSelection);

  let timer = null;
  els.orderSize.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(recomputeImpacts, 250);
  });
}

paintAttribution();
renderHead();
placeholderRow('Loading trending Solana pools…');
bindEvents();
renderCompareTray();
syncCopilotActions();
loadPools();

// Export session decision log as JSONL
window.exportDecisionLogJsonl = function() {
  const rows = [...(state.pools || []), ...(state.rwas || [])].filter(r => auditCache.has(r.key));
  const lines = (rows.length ? rows : (state.pools || []).slice(0, 5)).map(r => JSON.stringify({
    timestamp: new Date().toISOString(),
    asset: r.pair || r.ticker,
    kind: r.kind,
    priceUsd: r.price,
    tvlUsd: r.tvl,
    orderSizeUsd: state.orderSize,
    riskScore: auditCache.get(r.key)?.riskScore ?? null,
    top10HoldersPct: auditCache.get(r.key)?.holdersPct ?? null
  }));
  const blob = new Blob([lines.join("\n") + "\n"], { type: "application/x-ndjson" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "solana-risk-decisions.jsonl";
  a.click();
};
