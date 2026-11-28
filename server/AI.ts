import 'dotenv/config';

import https from 'https';
import { IncomingMessage } from 'http';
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
}

const WEEX_API_KEY = process.env.WEEX_API_KEY;
const WEEX_SECRET_KEY = process.env.WEEX_SECRET_KEY || process.env.WEEX_SECRET;
const WEEX_PASSPHRASE = process.env.WEEX_PASSPHRASE;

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
  let position: ExtendedPositionState = createInitialPositionState();

  console.log(`🚀 [${engineName}] Engine Initialized across pool: ${assetPool.join(', ')}`);

  while (true) {
    try {
      if (!position.isHoldingPosition && !CONFIG.DRY_RUN) {
        const syncedPosition = await syncOpenExchangePosition(exchange, assetPool);
        if (syncedPosition) {
          position = syncedPosition;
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

      if (position.isHoldingPosition) {
        if (
          engineName !== 'ENGINE_1' &&
          regimeState.hasEngine1SyncedOnce &&
          !regimeState.isEngine1Active
        ) {
          const soldSuccessfully = await executeSell(
            exchange,
            position.activeAsset,
            position.tradeAmountUnits,
            currentPrice,
            'ENGINE_1_COLLAPSE_EMERGENCY_SELL'
          );

          if (soldSuccessfully) {
            position = createInitialPositionState();
            position.lastExitReason = 'ENGINE_1_COLLAPSE_EMERGENCY_SELL';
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

          if (
            exitReason === 'HARD_STOP_LOSS_HIT' ||
            exitReason === 'ENGINE_1_MINUS_1_PCT_CUT'
          ) {
            currentAssetIndex = (currentAssetIndex + 1) % assetPool.length;
          }

          if (engineName === 'ENGINE_1') {
            regimeState.isEngine1Active = false;
          }
        }
      } else {
        if (
          engineName !== 'ENGINE_1' &&
          (!regimeState.hasEngine1SyncedOnce || !regimeState.isEngine1Active)
        ) {
          await sleep(CONFIG.POLL_INTERVAL_MS);
          continue;
        }

        let fetchedBalance = 0;
        try {
          const balance = await exchange.fetchBalance();
          fetchedBalance = parseFloat(balance.USDT?.free || 0);
        } catch (balErr: any) {
          console.warn(`⚠️ [${engineName}] Balance fetch failed: ${balErr.message}`);
        }

        const currentAvailableUSDT =
          fetchedBalance > 0 ? fetchedBalance : CONFIG.DRY_RUN ? 20000 : 0;

        if (currentAvailableUSDT > peakAvailableUSDT) {
          peakAvailableUSDT = currentAvailableUSDT;
        }

        const effectiveCapitalBase =
          peakAvailableUSDT > 0 ? peakAvailableUSDT : currentAvailableUSDT;
        const dynamicMargin = effectiveCapitalBase * marginAllocationRatio;

        if (dynamicMargin < 1) {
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
          await sleep(CONFIG.POLL_INTERVAL_MS);
          continue;
        }

        const tradeAmount = parseFloat(
          exchange.amountToPrecision(activeAsset, rawTradeAmount)
        );
        const entryPrice = currentPrice;
        let orderSuccessful = false;

        if (!CONFIG.DRY_RUN) {
          try {
            await exchange.createMarketBuyOrder(activeAsset, tradeAmount, {
              positionSide: 'LONG',
            });
            orderSuccessful = true;
          } catch (_tradeError: any) {
            try {
              await exchange.createMarketBuyOrder(activeAsset, tradeAmount);
              orderSuccessful = true;
            } catch (_fallbackError: any) {
              orderSuccessful = false;
            }
          }
        } else {
          orderSuccessful = true;
        }

        if (orderSuccessful) {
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

          if (engineName === 'ENGINE_1') {
            regimeState.isEngine1Active = true;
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

  startSelfPinger();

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

  for (const asset of allAssets) {
    try {
      await exchange.setLeverage(CONFIG.LEVERAGE_LIMIT, asset);
    } catch (_err: any) {
      // Skip if leverage setup fails for a specific asset
    }
  }

  const regimeState: RegimeState = {
    isEngine1Active: false,
    hasEngine1SyncedOnce: false,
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
