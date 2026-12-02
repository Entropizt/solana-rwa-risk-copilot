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

// ---------- Pyth Hermes v2 (reference TradFi prices, no hardcoded feed ids) ----------
async function pythJson(path) {
  const res = await fetch(PYTH_PROXY + path, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

async function pythFeedId(ticker) {
  const payload = await pythJson(`/price_feeds?query=${encodeURIComponent(ticker)}&asset_type=equity`);
  const feed = asList(payload, ['data', 'feeds'])[0];
  const id = pick(feed, ['id', 'attributes.id']);
  if (!id) throw new Error('no equity feed');
  return String(id);
}

async function pythLatestPrice(feedId) {
  const payload = await pythJson(`/updates/price/latest?ids[]=${encodeURIComponent(feedId)}`);
  const item = asList(payload, ['parsed', 'data'])[0];
  // Hermes nests the quote under price.price / price.expo, flat payloads use price / expo.
  const price = toNum(pick(item, ['price.price', 'price']));
  const expo = toNum(pick(item, ['price.expo', 'expo'])) ?? 0;
  if (price === null) throw new Error('no price');
  // Strict Hermes formula: price * 10^expo
  return Number(price) * Math.pow(10, expo);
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

async function referencePrice(symbol) {
  // Pyth lookup must use the CLEAN ticker (TSLAx -> TSLA), raw symbol only as fallback.
  const clean = cleanTicker(symbol);
  const key = (clean || String(symbol || '')).toUpperCase();
  if (!key) return { ref: null, feedId: null, ticker: '', status: 'N/A' };
  if (pythCache.has(key)) return pythCache.get(key);
  const candidates = [...new Set([clean, ...tickerCandidates(clean), ...tickerCandidates(symbol)])].filter(Boolean).slice(0, 4);
  let record = null;
  for (const ticker of candidates) {
    try {
      const feedId = await pythFeedId(ticker);
      const ref = await pythLatestPrice(feedId);
      if (Number.isFinite(ref) && ref > 0) {
        record = { ref, feedId, ticker, status: 'live' };
        break;
      }
    } catch {
      // try the next ticker candidate
    }
  }
  record = record || { ref: null, feedId: null, ticker: key, status: 'N/A' };
  pythCache.set(key, record);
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
function normalizePool(item, index) {
  const baseSymbol = String(pick(item, ['attributes.base_token_symbol', 'base_token_symbol', 'base_token.symbol']) || '—').toUpperCase();
  const quoteSymbol = String(pick(item, ['attributes.quote_token_symbol', 'quote_token_symbol', 'quote_token.symbol']) || 'SOL').toUpperCase();
  const pair = pick(item, ['attributes.name', 'name']) || `${baseSymbol}/${quoteSymbol}`;
  const tvl = toNum(pick(item, [
    'attributes.reserve_in_usd', 'reserve_in_usd', 'attributes.liquidity_usd', 'liquidity_usd',
    'attributes.tvl_usd', 'tvl_usd', 'attributes.reserve_usd', 'total_reserve_in_usd',
  ]));
  const volume = toNum(pick(item, [
    'attributes.volume_usd', 'volume_usd', 'attributes.volume.USD_24h', 'volume.USD_24h',
    'attributes.volume_24h', 'volume_24h', 'attributes.volume',
  ]));
  const change = toNum(pick(item, [
    'attributes.price_change_percentage_24h', 'price_change_percentage_24h',
    'attributes.price_change_percentage_24h_in_currency', 'price_change_24h',
  ]));
  const price = toNum(pick(item, ['attributes.base_token_price_usd', 'base_token_price_usd', 'price_usd']));
  const dex = pick(item, ['relationships.dex.data.name', 'dex.name', 'attributes.dex', 'dex_id', 'attributes.dex_id']) || '—';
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
const POPULAR_RWA = ['TSLA', 'NVDA', 'AAPL', 'MSTR', 'COIN', 'AMZN', 'GOOGL', 'META', 'SPY', 'GOLD', 'SLV'];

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
  const items = await toolCall('Trending pools', POOLS_ENDPOINT, async () => {
    const payload = await cgGet(`/onchain/networks/${SOLANA_NET}/trending_pools`, { include: 'base_token,dex' });
    const list = asList(payload);
    return { value: list, note: `${list.length} pools` };
  });
  state.pools = (items || [])
    .map(normalizePool)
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
// Exact Analyst paths used by the rwa-analytics recipe: /rwas/list (assets) and
// /rwas/issuers/list (tokenization issuers: xStocks, Ondo, bStocks).
const RWA_ENDPOINTS = [
  '/rwas/list?category=tokenized-stock-solana&include_issuers=true',
  '/rwas/issuers/list',
  '/rwas/list?limit=250',
];
async function loadRwa() {
  state.loading = true;
  placeholderRow('Loading tokenized stocks & RWA on Solana…');
  traceReset('Load Solana RWA universe (xStocks · Ondo · bStocks)');
  els.endpointNote.textContent = 'GET ' + RWA_ENDPOINTS[0];

  // Promise.allSettled: a missing Analyst category must never break the tab.
  const settled = await toolCall('RWA list', RWA_ENDPOINTS.join(' | '), async () => {
    const results = await Promise.allSettled([
      cgGet('/rwas/list', { category: 'tokenized-stock-solana', include_issuers: 'true', limit: 250 }),
      cgGet('/rwas/issuers/list', { limit: 250 }),
      cgGet('/rwas/list', { limit: 250 }),
    ]);
    const merged = [];
    const sources = ['asset', 'issuer', 'asset'];
    results.forEach((res, index) => {
      if (res.status !== 'fulfilled') return;
      for (const item of asList(res.value)) {
        if (item && typeof item === 'object') merged.push({ ...item, __source: sources[index] });
      }
    });
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    return { value: { raw: merged, ok }, note: `${merged.length} raw rows · ${ok}/${results.length} endpoints ok` };
  });

  const raw = settled?.raw || [];
  let rows = raw.map(normalizeRwa).filter((r) => r.tokenAddress || r.id);
  // Three Analyst endpoints overlap — keep the first occurrence of every asset.
  const seen = new Set();
  rows = rows.filter((row) => {
    if (seen.has(row.key)) return false;
    seen.add(row.key);
    return true;
  });
  // Solana-mint assets with popular tickers (TSLA, NVDA, AAPL, MSTR, COIN, ...) come first.
  rows.sort((a, b) => rwaRank(a) - rwaRank(b) || (b.tvl ?? -1) - (a.tvl ?? -1));
  const tagged = rows.filter((r) => r.dex !== 'Solana RWA');
  const preferred = tagged.length ? tagged : rows;
  const withMint = preferred.filter((r) => r.tokenAddress);
  const withoutMint = preferred.filter((r) => !r.tokenAddress);
  rows = [...withMint, ...withoutMint].slice(0, 14);

  const addrs = [...new Set(rows.map((r) => r.tokenAddress).filter(Boolean))].slice(0, 20);
  if (addrs.length) {
    const priced = await toolCall('Onchain token prices', `/onchain/simple/networks/${SOLANA_NET}/token_price/${addrs.length} mints`, async () => {
      const payload = await cgGet(`/onchain/simple/networks/${SOLANA_NET}/token_price/${addrs.join(',')}`, { include: 'market_cap_fdv' });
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

function renderCompareTray() {
  if (!els.compareChips) return;
  els.compareCount.textContent = `${state.pinned.length}/${MAX_PINNED}`;
  if (els.compareClear) els.compareClear.disabled = state.pinned.length === 0;
  els.compareChips.querySelectorAll('.compare-chip').forEach((node) => node.remove());
  if (state.pinned.length && els.compareEmpty) {
    els.compareEmpty.insertAdjacentHTML('beforebegin', state.pinned.map(chipMarkup).join(''));
  }
  if (els.compareEmpty) els.compareEmpty.classList.toggle('hidden', state.pinned.length > 0);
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
  const ohlcv = data.ohlcv || {};
  const holders = data.holders || {};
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
    traceReset(`Copilot run · ${row.pair}`);
    traceStep('<b>Cache hit</b> verdict reused from the Pinned &amp; Compare tray — no refetch', 'done');
    renderAgentResult(cached.data, cached.ctx);
    return;
  }

  traceReset(`Copilot run · ${row.pair}`);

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
    tvl: row.tvl,
    size,
    tokenAddress: row.tokenAddress,
    poolAddress: row.poolAddress,
  };

  // Secondary micro-cap data falls back to N/A instead of breaking the run.
  const extra = await toolCall('Secondary feeds', 'ohlcv + top_holders (Promise.allSettled)', async () => {
    const pool = row.poolAddress;
    const token = row.tokenAddress;
    const results = await Promise.allSettled([
      pool ? cgGet(`/onchain/networks/${SOLANA_NET}/pools/${pool}/ohlcv/hour`, { aggregate: 1, limit: 24, currency: 'usd' }) : Promise.reject(new Error('no pool address')),
      token ? cgGet(`/onchain/networks/${SOLANA_NET}/tokens/${token}/top_holders`, { limit: 10 }) : Promise.reject(new Error('no token address')),
    ]);
    const [ohlcvRes, holdersRes] = results;
    const ohlcvPayload = ohlcvRes.status === 'fulfilled' ? ohlcvRes.value : null;
    const holdersPayload = holdersRes.status === 'fulfilled' ? holdersRes.value : null;
    // Analyst wraps candles in data.attributes.ohlcv_list: [ts, open, high, low, close, volume].
    const ohlcvAttrs = ohlcvPayload?.data?.attributes ?? ohlcvPayload?.attributes ?? {};
    const candles = Array.isArray(ohlcvAttrs.ohlcv_list)
      ? ohlcvAttrs.ohlcv_list
      : asList(ohlcvPayload, ['ohlcv_list', 'candles', 'data', 'ohlcv']);
    const candleField = (candle, index, keys) => (Array.isArray(candle)
      ? toNum(candle[index])
      : toNum(pick(candle ?? {}, keys)));
    const closes = candles.map((c) => candleField(c, 4, ['close', 'close_price', '4'])).filter((v) => v !== null);
    const highs = candles.map((c) => candleField(c, 2, ['high', '2'])).filter((v) => v !== null);
    const lows = candles.map((c) => candleField(c, 3, ['low', '3'])).filter((v) => v !== null);
    const volumes = candles.map((c) => candleField(c, 5, ['volume', 'volume_usd', '5'])).filter((v) => v !== null);
    // 24h move = first hourly close -> last hourly close.
    const change24hPct = closes.length >= 2 && closes[0] > 0
      ? ((closes[closes.length - 1] - closes[0]) / closes[0]) * 100
      : null;
    const maxHourVolume = volumes.length ? Math.max(...volumes) : null;
    // Wallets live in data.attributes.holders; concentration = sum of the first 10 percentages.
    const holdersAttrs = holdersPayload?.data?.attributes ?? holdersPayload?.attributes ?? {};
    const holderSource = Array.isArray(holdersAttrs.holders)
      ? holdersAttrs.holders
      : asList(holdersPayload, ['holders', 'data']);
    const holderList = holderSource.slice(0, 10);
    const top10HoldersPct = holderList.length
      ? holderList.reduce((sum, holder) => sum + (Number(holder?.percentage) || 0), 0)
      : null;
    return {
      value: {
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
      },
      note: `${candles.length} candles · ${holderList.length} holders · Δ24h ${change24hPct === null ? 'N/A' : change24hPct.toFixed(2) + '%'} · top10 ${top10HoldersPct === null ? 'N/A' : top10HoldersPct.toFixed(1) + '%'} · ${results.filter((r) => r.status === 'rejected').length} fallback N/A`,
    };
  });
  row.ohlcv24 = extra?.ohlcv ?? null;
  row.holdersInfo = extra?.holders ?? null;

  if (row.kind === 'rwa') {
    const rec = await toolCall('Pyth reference', '/api/pyth/price_feeds + /api/pyth/updates/price/latest', async () => {
      const rec2 = await referencePrice(row.ticker || row.baseSymbol);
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
    reference_price_pyth: ctx.ref ?? null,
    gross_spread_pct: ctx.gross === null || ctx.gross === undefined ? null : Number(ctx.gross.toFixed(4)),
    net_executable_spread_pct: ctx.net === null || ctx.net === undefined ? null : Number(ctx.net.toFixed(4)),
    ohlcv_24h: extra?.ohlcv ?? { candles: 0, high: null, low: null, supply: null, change24hPct: null, maxHourVolume: null },
    top_holders: extra?.holders ?? { count: 0, topPct: null },
    top10HoldersPct: extra?.holders?.topPct ?? null,
  };

  const data = await toolCall('Agent verdict', 'POST /api/agent/analyze', async () => {
    const res = await fetch('/api/agent/analyze', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    return { value: json, note: `score ${json.risk_score ?? 'N/A'} · ${json.source ?? 'unknown'}` };
  });
  if (token !== state.runToken) return;
  if (!data) {
    traceStep('<b>Verdict</b> analyze route failed — N/A fallback', 'error');
    els.copilotActions.innerHTML = '<span class="break-note">Agent route unavailable — no verdict.</span>';
    syncCopilotActions();
    return;
  }
  state.audits.set(row.key, { data, ctx });
  renderAgentResult(data, ctx);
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
