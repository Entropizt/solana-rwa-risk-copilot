# Solana Onchain Risk & RWA Copilot

An onchain risk analysis and tokenized equity (RWA) arbitrage terminal built on **Solana**, powered by **CoinGecko Analyst API** and **Pyth Hermes** reference feeds.

> **Data powered by CoinGecko API**

---

## Key Features

- **Real-Time Solana Pool Risk Engine:** Screens trending Solana pools (`/onchain/networks/solana/trending_pools`) and computes exact order-size price impact against pool liquidity depth, DEX fees, and top-10 wallet concentration.
- **Tokenized Equity & RWA Arbitrage Scanner:** Compares live onchain Solana DEX marks for tokenized stocks (`TSLAx`, `NVDAx`, `AAPLx`, `COINx`, `AMZNx`, etc.) against live TradFi reference prices from **Pyth Hermes v2** to surface gross and net executable spreads.
- **Sticky Click-to-Audit & Side-by-Side Comparison Matrix:** Pin up to 4 pools or tokenized equities via click (`+ Compare`) to compare prices, net spreads, price impact, TVL, top-10 holder concentration, and risk scores side by side while navigating the terminal.
- **Hybrid AI Risk Copilot (`POST /api/agent/analyze`):** Evaluates 24h hourly OHLCV candles, holder distribution, and spread viability into an actionable `0–100` risk score with full tool-call execution tracing.

---

## How CoinGecko API is Used

All onchain market data, pool reserves, historical candles, wallet holder distributions, and RWA token metadata are fetched via a server-side caching proxy (`dev/server.mjs`) using the **CoinGecko Analyst API**:

- `GET /onchain/networks/solana/trending_pools?include=base_token,dex` — Live Solana pool discovery, reserve depth (`reserve_in_usd`), and base/quote token price marks.
- `GET /onchain/networks/solana/pools/{pool_address}/ohlcv/hour` — 24-hour hourly OHLCV candle series used to measure intraday volatility and peak hourly volume.
- `GET /onchain/networks/solana/tokens/{token_address}/top_holders` — Top-10 holder wallet concentration analysis to flag centralization and rug-pull risk.
- `GET /coins/markets?category=tokenized-stock` & `GET /rwas/list` — Tokenized equity and RWA discovery, 24h performance, and market cap ranking.
- `GET /onchain/search/pools?network=solana` — Resolving active Solana DEX liquidity pools and mint addresses for tokenized equities.

---

## How Solana is Used

- **Solana Onchain Liquidity & Pool Depth Analysis:** Evaluates SPL token and tokenized RWA liquidity pools across Solana DEX venues (Raydium, Orca, Meteora) to simulate slippage (`Order Size vs. Pool TVL`) before execution.
- **SPL Token Holder Concentration:** Inspects top SPL token accounts on Solana to calculate top-10 holder dominance.
- **Cross-Venue Solana vs. TradFi Spread Execution:** Identifies executable arbitrage spreads between Solana onchain RWA markets and real-time Pyth Network oracle prices on Solana.

---

## Screenshots

> *(Add 2–4 screenshots of your terminal UI into `docs/screenshots/` and update links below)*

- `docs/screenshots/01-trending-pools.png` — Trending Solana Pools & Sticky Risk Copilot
- `docs/screenshots/02-compare-matrix.png` — Side-by-Side 4-Asset Comparison Matrix
- `docs/screenshots/03-rwa-stocks.png` — Tokenized Stocks & RWA Arbitrage Desk

---

## Local Setup & Run

1. **Clone the repository:**
   ```bash
   git clone https://github.com
   cd solana-rwa-risk-copilot
   ```

2. **Configure environment variables:**
   ```bash
   cp env.example .env
   ```
   Open `.env` and add your CoinGecko Analyst API key:
   ```env
   COINGECKO_API_KEY=your_coingecko_api_key_here
   PORT=5173
   ```

3. **Start the server (requires Node.js 18+):**
   ```bash
   node dev/server.mjs
   ```
   Open `http://localhost:5173` in your browser.
