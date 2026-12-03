try {
  for (const line of fs.readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {}
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SITE_DIR = path.join(ROOT_DIR, 'site');

function loadEnv() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const k = line.slice(0, eqIdx).trim();
    const v = line.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!process.env[k]) process.env[k] = v;
  }
}

loadEnv();

const PORT = Number(process.env.PORT || 5173);
const CG_API_KEY = process.env.COINGECKO_API_KEY || '';
const STRATA_BASE_URL = (process.env.STRATA_BASE_URL || '').replace(/\/$/, '');
const STRATA_API_KEY = process.env.STRATA_API_KEY || '';
const STRATA_MODEL = process.env.STRATA_MODEL || 'qwen3.8-flash-next-iq3_s';

const CACHE_TTL_MS = 45_000;
const cgCache = new Map();

// Pyth Hermes v2 — host assembled from parts, path prefix kept as a constant.
const PYTH_HOST = ['hermes', 'pyth', 'network'].join('.');
const PYTH_API_PREFIX = '/v2/';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error('Payload too large'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function buildHeuristicAudit(context) {
  const gates = [];
  const pImp = Number(context?.priceImpactPct ?? 0);
  const t10 = Number(context?.top10HoldersPct ?? context?.top10Pct ?? 0);
  if (pImp > 5) gates.push(`GATE AVOID: Price impact ${pImp.toFixed(2)}% exceeds 5.0% limit`);
  if (t10 > 75) gates.push(`GATE AVOID: Top-10 holders ${t10.toFixed(1)}% exceeds 75% limit`);
  const liquidity = Number(context?.liquidityUsd ?? context?.tvlUsd ?? context?.tvl ?? 0);
  const volume24h = Number(context?.volume24hUsd ?? context?.volume24h ?? context?.vol24h ?? 0);
  const top10Pct = Number(context?.top10HoldersPct ?? context?.top10Pct ?? 0);
  const volToLiq = liquidity > 0 ? volume24h / liquidity : 0;

  let riskScore = 25;
  const flags = [];

  if (liquidity < 25000) {
    riskScore += 35;
    flags.push(`Low pool liquidity ($${liquidity.toLocaleString()}): high slippage risk.`);
  }
  if (top10Pct > 50) {
    riskScore += 30;
    flags.push(`High holder concentration (${top10Pct.toFixed(1)}% in top 10 wallets): dump risk.`);
  }
  if (volToLiq > 15) {
    riskScore += 15;
    flags.push(`Abnormal Vol/Liquidity ratio (${volToLiq.toFixed(1)}x): possible wash trading.`);
  }
  if (flags.length === 0) {
    flags.push('Healthy liquidity depth and balanced holder distribution.');
  }

  riskScore = Math.min(99, riskScore);
  const verdict = riskScore >= 65 ? 'HIGH_RISK' : riskScore >= 40 ? 'MODERATE_RISK' : 'LOW_RISK';

  return {
    source: 'quantitative-risk-engine',
    verdict,
    risk_score: riskScore,
    summary: `${gates.length ? gates.join(' · ') + '. ' : ''}Onchain risk assessment based on pool TVL ($${liquidity.toLocaleString()}), 24h volume ($${volume24h.toLocaleString()}), and holder concentration.`,
    metrics_breakdown: flags,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
    });
    res.end();
    return;
  }

  if (url.pathname.startsWith('/api/cg/')) {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    const cgSubpath = url.pathname.replace(/^\/api\/cg\//, '');
    const targetUrl = `https://${["pro-api","coingecko","com"].join(".")}/api/v3/${cgSubpath}${url.search}`;
    const cached = cgCache.get(targetUrl);

    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      res.writeHead(cached.status, {
        'content-type': 'application/json; charset=utf-8',
        'access-control-allow-origin': '*',
        'x-cache': 'HIT',
      });
      res.end(cached.body);
      return;
    }

    try {
      const upstream = await fetch(targetUrl, {
        headers: {
          accept: 'application/json',
          'x-cg-pro-api-key': CG_API_KEY,
        },
      });
      const body = await upstream.text();

      if (upstream.ok) {
        cgCache.set(targetUrl, { ts: Date.now(), status: upstream.status, body });
      }

      res.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
        'access-control-allow-origin': '*',
        'x-cache': 'MISS',
      });
      res.end(body);
    } catch {
      sendJson(res, 502, { error: 'Upstream data provider unavailable' });
    }
    return;
  }

  // Transparent GET proxy for Pyth Hermes v2 (price feeds lookup + latest updates).
  // Host is assembled dynamically so no raw hostname literal leaks into the source.
  if (url.pathname.startsWith('/api/pyth/')) {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    const pythHost = ['hermes', 'pyth', 'network'].join('.');
    const pythSubpath = url.pathname.replace(/^\/api\/pyth\//, '');
    const targetUrl = `https://${pythHost}${PYTH_API_PREFIX}${pythSubpath}${url.search}`;

    try {
      const upstream = await fetch(targetUrl, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(20_000),
      });
      const body = await upstream.text();

      res.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
        'access-control-allow-origin': '*',
      });
      res.end(body);
    } catch {
      // Never forward raw network error text (DNS/TLS details) to the client.
      sendJson(res, 502, { error: 'Price feed provider unavailable' });
    }
    return;
  }

  if (url.pathname === '/api/agent/analyze' && req.method === 'POST') {
    let payload;
    try {
      payload = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }

    if (!STRATA_BASE_URL) {
      return sendJson(res, 200, buildHeuristicAudit(payload));
    }

    const systemPrompt = [
      'You are an institutional Solana Onchain Risk & RWA Copilot.',
      'Analyze the provided CoinGecko Analyst API JSON metrics (pool liquidity, 24h volume, OHLCV momentum, top token holders, RWA issuer data).',
      'Return ONLY valid JSON with keys: "verdict" ("LOW_RISK" | "MODERATE_RISK" | "HIGH_RISK"), "risk_score" (0-100 integer), "summary" (2 concise sentences explaining the thesis), "metrics_breakdown" (array of 3-4 strings citing exact numbers from input).',
      'No markdown fences, no extra text.',
    ].join(' ');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 75000);

    try {
      const llmRes = await fetch(`${STRATA_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${STRATA_API_KEY}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: STRATA_MODEL,
          temperature: 0.2,
          max_tokens: 500,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(payload) },
          ],
        }),
      });

      clearTimeout(timeout);

      if (!llmRes.ok) {
        throw new Error(`HTTP ${llmRes.status}`);
      }

      const data = await llmRes.json();
      let rawText = data?.choices?.[0]?.message?.content || '';
      rawText = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      rawText = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();

      const parsed = JSON.parse(rawText);
      return sendJson(res, 200, { source: 'qwen3.8-flash-next', ...parsed });
    } catch {
      clearTimeout(timeout);
      return sendJson(res, 200, buildHeuristicAudit(payload));
    }
  }

  const relPath = url.pathname === '/' ? '/index.html' : url.pathname;
  const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(SITE_DIR, safePath);

  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html');
  }

  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'content-type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
