import 'dotenv/config';

import http, { IncomingMessage } from 'http';
import https from 'https';
import ccxt from 'ccxt';
import { CONFIG } from './src/config';
import { calculateDynamicAmount } from './src/strategy';
import {
  createInitialPositionState,
  processActivePosition,
  executeSell,
  ExtendedPositionState,
} from './src/tradeManager';

interface RegimeState {
  isEngine1Active: boolean;
  hasEngine1SyncedOnce: boolean;
  engine1HardStopTriggered: boolean;
}

const ENTRY_RISE_THRESHOLD_PCT = 0.50;
const DRY_RUN_ENABLED =
  typeof (CONFIG as any).DRY_RUN === 'boolean'
    ? (CONFIG as any).DRY_RUN
    : process.env.DRY_RUN !== 'false';
const DRY_RUN_BALANCE_USDT =
  Number((CONFIG as any).DRY_RUN_BALANCE_USDT ?? process.env.DRY_RUN_BALANCE_USDT ?? 20000) ||
  20000;

const WEEX_API_KEY = process.env.WEEX_API_KEY;
const WEEX_SECRET_KEY = process.env.WEEX_SECRET_KEY || process.env.WEEX_SECRET;
const WEEX_PASSPHRASE = process.env.WEEX_PASSPHRASE;

const PORT = Number(process.env.PORT) || 3000;

http
  .createServer((req, res) => {
    if (req.url === '/health' || req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 2 });
      res.end('OK');
      return;
    }

    res.writeHead(404);
    res.end();
  })
  .listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 Health check server listening on port ${PORT}`);
  });

if (!WEEX_API_KEY || !WEEX_SECRET_KEY) {
  console.error('❌ Missing WEEX_API_KEY or WEEX_SECRET_KEY in environment variables.');
  process.exit(1);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startSelfPinger() {
  setInterval(() => {
    if (!CONFIG.RENDER_URL || CONFIG.RENDER_URL.includes('your-app-name')) return;
    console.log('[Pinger] Firing self-ping...');
    https
      .get(CONFIG.RENDER_URL, (res: IncomingMessage) => {
        console.log(`[Pinger] Response status: ${res.statusCode}`);
      })
      .on('error', (err: Error) => {
        console.error('[Pinger] Ping failed:', err.message);
      });
  }, 600000);
}

async function fetchInitialBaselinePrice(
  exchange: any,
  symbol: string,
  fallbackPrice: number
): Promise<number> {
  try {
    // Seed baseline from the current 1h candle open so deploys don't miss an ongoing +0.50% move
    const candles = await exchange.fetchOHLCV(symbol, '1h', undefined, 1);
    if (Array.isArray(candles) && candles.length > 0 && candles[0][1] > 0) {
      return Number(candles[0][1]);
    }
  } catch (err: any) {
    console.warn(`⚠️ [Baseline Seed Warning] Using live tick for ${symbol}: ${err.message}`);
  }
  return fallbackPrice;
}

async function syncOpenExchangePosition(
  exchange: any,
  assetPool: string[]
): Promise<ExtendedPositionState | null> {
  try {
    const positions = await exchange.fetchPositions();
    if (!positions || !Array.isArray(positions)) return null;

    const active = positions.find((p: any) => {
      const size = parseFloat(p.contracts || p.size || p.amount || 0);
      return size > 0 && assetPool.includes(p.symbol);
    });

    if (active) {
      const symbol = active.symbol;
      const entryPrice = parseFloat(active.entryPrice || active.price || 0);
      const units = parseFloat(active.contracts || active.size || active.amount || 0);

      if (entryPrice > 0 && units > 0) {
        console.log(
          `\n🔍 [EXCHANGE SYNC] Found active live trade: ${units} units of ${symbol} @ $${entryPrice}`
        );
        return {
          isHoldingPosition: true,
          activeAsset: symbol,
          entryPrice,
          takeProfitPrice: entryPrice * 1.0200,
          stopLossPrice: entryPrice * 0.9900,
          tradeAmountUnits: units,
          entryTime: Date.now(),
          hasTakenPartialProfit: false,
          highestPriceSinceEntry: entryPrice,
          tierTargetLocked: false,
          lockedProfitPct: 0,
        };
      }
    }
  } catch (err: any) {
    console.warn(`[Sync Check Warning] Could not sync positions: ${err.message}`);
  }
  return null;
}

async function runTradingEngine(
  engineName: string,
  exchange: any,
  assetPool: string[],
  marginAllocationRatio: number,
  regimeState: RegimeState
) {
  let currentAssetIndex = 0;
  let peakAvailableUSDT = 0;
  let referencePrice: number | null = null;
  let watchedAsset: string | null = null;
  let hasInitializedBaseline = false;
  let position: ExtendedPositionState = createInitialPositionState();
  const BASELINE_DROP_RESET_PCT = -1.00;

  console.log(`🚀 [${engineName}] Engine Initialized across pool: ${assetPool.join(', ')}`);

  while (true) {
    try {
      if (!position.isHoldingPosition && !DRY_RUN_ENABLED) {
        const syncedPosition = await syncOpenExchangePosition(exchange, assetPool);
        if (syncedPosition) {
          position = syncedPosition;
          referencePrice = null;
          watchedAsset = null;
        }
      }

      if (engineName === 'ENGINE_1') {
        regimeState.isEngine1Active = position.isHoldingPosition;
        regimeState.hasEngine1SyncedOnce = true;
      }

      const activeAsset = position.isHoldingPosition
        ? position.activeAsset
        : assetPool[currentAssetIndex];

      const ticker = await exchange.fetchTicker(activeAsset);
      const currentPrice = ticker.last as number;

      if (!currentPrice || currentPrice <= 0) {
        await sleep(CONFIG.POLL_INTERVAL_MS);
        continue;
      }

      if (position.isHoldingPosition) {
        // Force follower engines to sell immediately if ENGINE_1 hit its hard stop loss
        if (engineName !== 'ENGINE_1' && regimeState.engine1HardStopTriggered) {
          const soldSuccessfully = await executeSell(
            exchange,
            position.activeAsset,
            position.tradeAmountUnits,
            currentPrice,
            'ENGINE_1_HARD_STOP_CASCADE_SELL'
          );

          if (soldSuccessfully) {
            console.log(
              `🚨 [${engineName}] Force-sold ${position.activeAsset} because ENGINE_1 hit hard stop loss.`
            );
            position = createInitialPositionState();
            position.lastExitReason = 'ENGINE_1_HARD_STOP_CASCADE_SELL';
            referencePrice = currentPrice;
            watchedAsset = activeAsset;
            await sleep(CONFIG.POLL_INTERVAL_MS);
            continue;
          }
        }

        const wasHoldingBefore = position.isHoldingPosition;
        position = await processActivePosition(
          exchange,
          position,
          currentPrice,
          undefined,
          engineName
        );

        if (wasHoldingBefore && !position.isHoldingPosition) {
          const exitReason = position.lastExitReason || '';
          const hitHardStop =
            exitReason === 'HARD_STOP_LOSS_HIT' ||
            exitReason === 'ENGINE_1_MINUS_1_PCT_CUT';

          if (hitHardStop) {
            currentAssetIndex = (currentAssetIndex + 1) % assetPool.length;
          }

          if (engineName === 'ENGINE_1') {
            regimeState.isEngine1Active = false;
            regimeState.engine1HardStopTriggered = hitHardStop;
          }

          referencePrice = currentPrice;
          watchedAsset = position.activeAsset || activeAsset;
        }
      } else {
        // Follower engines wait ONLY for ENGINE_1 to start (and not be in hard-stop cascade), then enter immediately
        if (engineName !== 'ENGINE_1') {
          if (
            !regimeState.hasEngine1SyncedOnce ||
            !regimeState.isEngine1Active ||
            regimeState.engine1HardStopTriggered
          ) {
            await sleep(CONFIG.POLL_INTERVAL_MS);
            continue;
          }
        } else {
          // ENGINE_1 checks for +0.50% move from baseline
          if (watchedAsset !== activeAsset || referencePrice === null) {
            referencePrice = !hasInitializedBaseline
              ? await fetchInitialBaselinePrice(exchange, activeAsset, currentPrice)
              : currentPrice;
            hasInitializedBaseline = true;
            watchedAsset = activeAsset;
            const initialMovePct = ((currentPrice - referencePrice) / referencePrice) * 100;
            console.log(
              `👀 [ENGINE_1] Watching ${activeAsset} from baseline $${referencePrice.toFixed(4)} | Current: $${currentPrice.toFixed(4)} (${initialMovePct >= 0 ? '+' : ''}${initialMovePct.toFixed(2)}%, needs +${ENTRY_RISE_THRESHOLD_PCT.toFixed(2)}%)`
            );
          }

          const moveFromBaselinePct =
            ((currentPrice - referencePrice) / referencePrice) * 100;
            
            if (moveFromBaselinePct <= BASELINE_DROP_RESET_PCT) {
  const oldBaseline = referencePrice;
  referencePrice = currentPrice;
  console.log(
    `📉 [ENGINE_1] Baseline reset from $${oldBaseline.toFixed(4)} to $${referencePrice.toFixed(4)} after ${moveFromBaselinePct.toFixed(2)}% dip`
  );
  await sleep(CONFIG.POLL_INTERVAL_MS);
  continue;
}

          if (moveFromBaselinePct < ENTRY_RISE_THRESHOLD_PCT) {
            await sleep(CONFIG.POLL_INTERVAL_MS);
            continue;
          }
        }

        let fetchedBalance = 0;
        if (!DRY_RUN_ENABLED) {
          try {
            const balance = await exchange.fetchBalance();
            fetchedBalance = parseFloat(balance.USDT?.free || 0);
          } catch (balErr: any) {
            console.warn(`⚠️ [${engineName}] Balance fetch failed: ${balErr.message}`);
          }
        }

        const currentAvailableUSDT = DRY_RUN_ENABLED
          ? DRY_RUN_BALANCE_USDT
          : fetchedBalance;

        if (currentAvailableUSDT > peakAvailableUSDT) {
          peakAvailableUSDT = currentAvailableUSDT;
        }

        const effectiveCapitalBase =
          peakAvailableUSDT > 0 ? peakAvailableUSDT : currentAvailableUSDT;
        const dynamicMargin = effectiveCapitalBase * marginAllocationRatio;

        if (dynamicMargin < 1) {
          console.warn(
            `⚠️ [${engineName}] Entry blocked: dynamicMargin ($${dynamicMargin.toFixed(2)}) < $1`
          );
          await sleep(CONFIG.POLL_INTERVAL_MS);
          continue;
        }

        const rawTradeAmount = calculateDynamicAmount(
          exchange,
          activeAsset,
          currentPrice,
          dynamicMargin,
          CONFIG.LEVERAGE_LIMIT
        );

        if (rawTradeAmount <= 0) {
          console.warn(
            `⚠️ [${engineName}] Entry blocked: rawTradeAmount <= 0 for ${activeAsset} @ $${currentPrice}`
          );
          await sleep(CONFIG.POLL_INTERVAL_MS);
          continue;
        }

        const tradeAmount = parseFloat(
          exchange.amountToPrecision(activeAsset, rawTradeAmount)
        );
        const entryPrice = currentPrice;
        let orderSuccessful = false;

        if (!DRY_RUN_ENABLED) {
          try {
            await exchange.createMarketBuyOrder(activeAsset, tradeAmount, {
              positionSide: 'LONG',
            });
            orderSuccessful = true;
          } catch (_tradeError: any) {
            try {
              await exchange.createMarketBuyOrder(activeAsset, tradeAmount);
              orderSuccessful = true;
            } catch (fallbackError: any) {
              console.error(`❌ [${engineName}] Live order failed: ${fallbackError.message}`);
              orderSuccessful = false;
            }
          }
        } else {
          orderSuccessful = true;
        }

        if (orderSuccessful) {
          const triggerNote =
            engineName === 'ENGINE_1' && referencePrice
              ? ` (+${(((entryPrice - referencePrice) / referencePrice) * 100).toFixed(2)}% from $${referencePrice.toFixed(4)})`
              : ' (Immediate entry triggered by ENGINE_1)';

          console.log(
            `🟢 [${engineName}] ENTERED ${activeAsset} @ $${entryPrice.toFixed(4)}${triggerNote} | Units: ${tradeAmount} | Margin: $${dynamicMargin.toFixed(2)}`
          );

          position = {
            isHoldingPosition: true,
            activeAsset,
            entryPrice,
            takeProfitPrice: entryPrice * 1.0200,
            stopLossPrice: entryPrice * 0.9900,
            tradeAmountUnits: tradeAmount,
            entryTime: Date.now(),
            hasTakenPartialProfit: false,
            highestPriceSinceEntry: entryPrice,
            tierTargetLocked: false,
            lockedProfitPct: 0,
          };
          referencePrice = null;

          if (engineName === 'ENGINE_1') {
            regimeState.isEngine1Active = true;
            regimeState.engine1HardStopTriggered = false;
          }
        }
      }
    } catch (networkError: any) {
      console.warn(`[${engineName} Network Warning] ${networkError.message}`);
    }

    await sleep(CONFIG.POLL_INTERVAL_MS);
  }
}

async function startTradingSystem() {
  console.log('╔════════════════════════════════════════════════════════╗');
  console.log('║          WEEX SINGLE-ACCOUNT AI ENGINE ACTIVE          ║');
  console.log('╚════════════════════════════════════════════════════════╝');
  console.log(
    `⚙️ Mode: ${DRY_RUN_ENABLED ? `DRY_RUN ($${DRY_RUN_BALANCE_USDT.toLocaleString()} simulated USDT)` : 'LIVE TRADING'}`
  );

 // startSelfPinger();

  const exchange = new ccxt.weex({
    apiKey: WEEX_API_KEY,
    secret: WEEX_SECRET_KEY,
    password: WEEX_PASSPHRASE,
    timeout: 10000,
    enableRateLimit: true,
    options: { defaultType: 'swap' },
  });

  await exchange.loadMarkets();

  const allAssets = Array.from(
    new Set([
      ...CONFIG.ENGINE_ONE,
      ...CONFIG.ENGINE_TWO,
      ...CONFIG.ENGINE_THREE,
      ...CONFIG.ENGINE_FOUR,
      ...CONFIG.ENGINE_FIVE,
    ])
  );

  if (!DRY_RUN_ENABLED) {
    for (const asset of allAssets) {
      try {
        await exchange.setLeverage(CONFIG.LEVERAGE_LIMIT, asset);
      } catch (_err: any) {
        // Skip if leverage setup fails for a specific asset
      }
    }
  }

  const regimeState: RegimeState = {
    isEngine1Active: false,
    hasEngine1SyncedOnce: false,
    engine1HardStopTriggered: false,
  };

  await Promise.all([
    runTradingEngine('ENGINE_1', exchange, CONFIG.ENGINE_ONE, 0.20, regimeState),
    runTradingEngine('ENGINE_2', exchange, CONFIG.ENGINE_TWO, 0.10, regimeState),
    runTradingEngine('ENGINE_3', exchange, CONFIG.ENGINE_THREE, 0.10, regimeState),
    runTradingEngine('ENGINE_4', exchange, CONFIG.ENGINE_FOUR, 0.10, regimeState),
    runTradingEngine('ENGINE_5', exchange, CONFIG.ENGINE_FIVE, 0.10, regimeState),
  ]);
}

startTradingSystem();
