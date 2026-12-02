# AGENTS.md — Engineering & Security Guardrails

## 1. Execution & Token Budget (CRITICAL)
- Keep `<think>` blocks strictly under 400 tokens. Do not write full code inside thoughts.
- Modify or create **at most 2 files per turn** to prevent output truncation.
- Read `KIT.md`, `dev/server.mjs`, `site/shared/cg.js`, and `../cg-kit-temp/hackathon-kits/long-tail-builder-kit/site/recipes/rwa-analytics/xray.json` in a single parallel batch before coding.

## 2. Security & Privacy (STRICT)
- **NEVER** read, print, modify, or commit `.env`.
- **NEVER** hardcode IP addresses, API keys, local network hostnames, or `sk-` tokens anywhere in `dev/`, `site/`, or `README.md`.
- Preserve `env.example` with empty secret values.

## 3. Tech Stack & Zero-Build Policy
- Runtime: Native Node.js (v18+) in `dev/server.mjs` with zero external `npm` dependencies.
- Frontend: Pure HTML5, CSS3, and ES6 Modules in `site/` (`index.html`, `styles.css`, `app.js`), extending `site/shared/kit.css`.
- Do NOT introduce React, Vite, Webpack, Tailwind CLI, or `package.json`.

## 4. Backend Proxy Contract (`dev/server.mjs`)
- Keep `/api/cg/*` transparent GET proxy (45s RAM cache) and `/api/agent/analyze` POST route intact.
- For `/api/pyth/*` GET proxy, construct host dynamically via `['hermes', 'pyth', 'network'].join('.') + '/v2/'` and never expose raw network error messages to clients.

## 5. CoinGecko API & Attribution Rules
- Use exact CoinGecko Analyst API paths from `KIT.md` and `rwa-analytics/xray.json`.
- Wrap secondary fetches (24h OHLCV, top token holders) in `Promise.allSettled` so missing micro-cap data safely falls back to `N/A`.
- **Mandatory Attribution:** Header and footer must display `"Data powered by CoinGecko API"` linking to `'https://' + ['www', 'coingecko', 'com'].join('.') + '/en/api'`.

## 6. Verification
- Run `node --check dev/server.mjs` and `node --check site/app.js` before finishing.
