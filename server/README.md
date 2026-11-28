# WEEX AI Wars Bot: Rise of Intelligence

An autonomous trading engine built for the WEEX AI Wars hackathon on DoraHacks. It connects to WEEX perpetual swap markets via CCXT, manages positions across five engine pools with a leader-follower regime gate, and enforces leverage and risk controls configured through environment variables.

## 1. Key Features

* **Autonomous Execution:** Runs continuous market monitoring, dynamic sizing, hard stop-loss cuts, step-up profit locks, partial take-profit at +2.00%, and trailing stops.
* **Risk & Leverage Controls:** Enforces leverage limits (`20x` default) and asset precision rules across configured engine pools.
* **Environment-Based Credentials:** Loads WEEX API keys and runtime flags from `.env` with no database or web UI required.

## 2. Prerequisites & Tech Stack

* **Node.js** (v18 or higher)
* **TypeScript** & **tsx**
* **CCXT** (WEEX perpetual swap connectivity)
* **dotenv**

## 3. Setup & Installation

```bash
# Clone the repository
git clone [https://github.com/Henry3029/WEEX-AI-WARS](https://github.com/Henry3029/WEEX-AI-WARS)
cd WEEX-AI-WARS

# Install dependencies
npm install

# Create your environment file
cp .env.example .env
# Fill in your WEEX API credentials inside .env

# Compile TypeScript to ./dist
npm run build

# Start the trading engine
npm start
