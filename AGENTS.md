# AGENTS.md — Project Rules & Architecture Contract

## 1. Security & Privacy (STRICT)
- **NEVER** read, print, modify, or commit `.env`.
- **NEVER** hardcode IP addresses, API keys, hostnames from local networks, or `sk-` tokens anywhere in `dev/`, `site/`, or `README.md`.
- Always preserve `env.example` with empty secret values.

## 2. Tech Stack & Zero-Build Policy
- Runtime: Native Node.js (v18+) in `dev/server.mjs` with zero external `npm` dependencies.
- Frontend: Pure HTML5, CSS3, and ES6 Modules in `site/` (`index.html`, `styles.css`, `app.js`), extending `site/shared/kit.css`.
- Do NOT introduce React, Vite, Webpack, Tailwind CLI, or `package.json` build steps.

## 3. Backend Proxy Contract (`dev/server.mjs`)
- Keep `/api/cg/*` transparent GET proxy with 45s in-memory cache intact. Do not restrict routes via `proxy.json`.
- Keep `/api/agent/analyze` POST endpoint intact (sends compact JSON context to local LLM with deterministic heuristic fallback).
- When adding `/api/pyth/*` GET proxy, construct the upstream host dynamically (`['hermes', 'pyth', 'network'].join('.') + '/v2/'`) and never expose raw network errors to the client.

## 4. CoinGecko API & Attribution Rules
- Reference `KIT.md` and `../cg-kit-temp/hackathon-kits/long-tail-builder-kit/site/recipes/rwa-analytics/xray.json` for exact CoinGecko Analyst API paths before writing fetch calls.
- Wrap secondary calls (OHLCV, top token holders) in `Promise.allSettled` so missing data for micro-cap tokens gracefully degrades to `N/A`.
- **Mandatory Attribution:** Every page must visibly display `"Data powered by CoinGecko API"` with a clickable link to CoinGecko API docs.

## 5. Verification Before Finishing
- Run `node --check dev/server.mjs` and `node --check site/app.js` to confirm zero syntax errors.
- Ensure no secrets or IP strings exist in modified files before finishing.
