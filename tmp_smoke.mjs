// Temporary smoke test: evals the REAL buildHeuristicAudit source out of dev/server.mjs
// (no network, no listener) and checks the fallback never prints "TVL ($0)".
import { readFileSync } from 'node:fs';

const src = readFileSync('dev/server.mjs', 'utf8');
const start = src.indexOf('function firstNumber');
const end = src.indexOf('const server = http.createServer');
if (start < 0 || end < 0 || end < start) {
  console.error('could not locate buildHeuristicAudit source');
  process.exit(1);
}
const snippet = src.slice(start, end);
// eslint-disable-next-line no-eval
const buildHeuristicAudit = eval(`(() => { ${snippet}; return buildHeuristicAudit; })()`);

const cases = [
  ['A camelCase liquidityUsd', { asset: 'TSLAx', liquidityUsd: 184000, volume24hUsd: 92000, top10HoldersPct: 63.4 }],
  ['B tvlUsd alias', { asset: 'TSLAx', kind: 'rwa', tvlUsd: 184000, volume24hUsd: 92000, top10Pct: 63.4 }],
  ['C all null', { asset: 'SCAM', liquidityUsd: null, volume24hUsd: null, top10HoldersPct: null }],
  ['D legacy snake_case', { asset: 'OLD', liquidity_usd: 520000, volume_24h_usd: 31000, top_10_holders_pct: 12.5 }],
  ['E wash trading', { asset: 'VOL', liquidityUsd: 9000, volume24hUsd: 400000, top10HoldersPct: 5 }],
  ['F tvl only', { asset: 'TVLONLY', tvl: 42000 }],
];

let bad = 0;
for (const [label, ctx] of cases) {
  const out = buildHeuristicAudit(ctx);
  const hasZeroDollar = /\$0\b/.test(out.summary) || out.metrics_breakdown.some((f) => /\$0\b/.test(f));
  if (hasZeroDollar) bad++;
  console.log(`--- ${label}: score=${out.risk_score} verdict=${out.verdict}${hasZeroDollar ? '  <<< PRINTS $0' : ''}`);
  console.log('    summary:', out.summary);
  console.log('    flags:', JSON.stringify(out.metrics_breakdown));
}
console.log(bad === 0 ? 'OK: no "$0" anywhere' : `FAIL: ${bad} case(s) print $0`);
process.exit(bad === 0 ? 0 : 1);
