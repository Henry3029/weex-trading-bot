import 'dotenv/config';

import http from 'http';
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
const BASELINE_DROP_RESET_PCT = -1.00;
const MARGIN_STEP_BLOCK_USDT = 11;
const HARD_MARGIN_CAP_USDT = 20;
const SELF_PING_INTERVAL_MS = 540000; // every 4 minutes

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

process.on('unhandledRejection', (reason: any) => {
  console.error('❌ [Unhandled Rejection]', reason?.message || reason);
});

process.on('uncaughtException', (err: Error) => {
  console.error('❌ [Uncaught Exception]', err.message);
});

const server = http.createServer((req, res) => {
  const reqPath = (req.url || '/').split('?')[0].replace(/\/+$/, '') || '/';
  if (reqPath === '/health' || reqPath === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 2 });
    res.end('OK');
    return;
  }

  res.writeHead(404);
  res.end();
});


server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🌐 Health check server listening on port ${PORT}`);
});

if (!WEEX_API_KEY || !WEEX_SECRET_KEY) {
  console.error('❌ Missing WEEX_API_KEY or WEEX_SECRET_KEY in environment variables.');
  process.exit(1);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startMemoryMonitor() {
  setInterval(() => {
    const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
    const heapMb = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(1);
    console.log(`🧠 [Memory] RSS: ${rssMb} MB | Heap: ${heapMb} MB`);
  }, 600000);
}

function startSelfPinger() {
  const rawBaseUrl =
    (CONFIG as any).RENDER_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    `http://127.0.0.1:${PORT}`;
  const pingTarget = `${String(rawBaseUrl).replace(/\/+$/, '')}/health`;

  const sendPing = async () => {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);
      const response = await fetch(pingTarget, { signal: controller.signal });
      clearTimeout(timeoutId);
      console.log(`🏓 [Self-Ping] ${pingTarget} -> ${response.status}`);
    } catch (err: any) {
      console.warn(`⚠️ [Self-Ping Warning] ${pingTarget} failed: ${err?.message || err}`);
    }
  };

  setInterval(sendPing, SELF_PING_INTERVAL_MS);
  console.log(
    `🏓 [Self-Ping] Scheduled every ${SELF_PING_INTERVAL_MS / 1000}s to ${pingTarget}`
  );
}

function normalizeSwapSymbol(symbol: string): string {
  return String(symbol || '').split(':')[0].trim().toUpperCase();
}

function extractPositionSize(pos: any): number {
  return Math.abs(
    parseFloat(
      pos?.contracts ??
        pos?.size ??
        pos?.amount ??
        pos?.info?.size ??
        pos?.info?.holdVol ??
        0
    )
  );
}

function calculateSteppedCappedMargin(
  freeBalanceUSDT: number,
  marginAllocationRatio: number
): number {
  if (!Number.isFinite(freeBalanceUSDT) || freeBalanceUSDT <= 0) {
    return 0;
  }

  const fullBlocks = Math.floor(freeBalanceUSDT / MARGIN_STEP_BLOCK_USDT);
  const steppedBase =
    fullBlocks >= 1 ? fullBlocks * MARGIN_STEP_BLOCK_USDT : freeBalanceUSDT;

  const rawTargetMargin = steppedBase * marginAllocationRatio;
  return Math.min(rawTargetMargin, HARD_MARGIN_CAP_USDT, freeBalanceUSDT);
}

async function fetchInitialBaselinePrice(
  exchange: any,
  symbol: string,
  fallbackPrice: number
): Promise<number> {
  try {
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
  assetPool: string[],
  engineName: string
): Promise<ExtendedPositionState | null> {
  try {
    const positions = await exchange.fetchPositions();
    if (!positions || !Array.isArray(positions)) {
      console.warn(`[${engineName} Sync] fetchPositions() returned no array.`);
      return null;
    }

    const normalizedPool = assetPool.map(normalizeSwapSymbol);
    const nonZeroPositions = positions.filter((p: any) => extractPositionSize(p) > 0);

    if (nonZeroPositions.length > 0 && engineName === 'ENGINE_1') {
      console.log(
        `[Sync Debug] Non-zero positions returned by WEEX:`,
        nonZeroPositions.map((p: any) => ({
          symbol: p.symbol,
          size: extractPositionSize(p),
          entryPrice: p.entryPrice ?? p.price ?? p.info?.avgOpenPrice,
        }))
      );
    }

    const active = nonZeroPositions.find((p: any) =>
      normalizedPool.includes(normalizeSwapSymbol(p.symbol))
    );

    if (active) {
      const matchedPoolSymbol =
        assetPool.find(
          (s) => normalizeSwapSymbol(s) === normalizeSwapSymbol(active.symbol)
        ) || active.symbol;

      const entryPrice = parseFloat(
        active.entryPrice ?? active.price ?? active.info?.avgOpenPrice ?? 0
      );
      const units = extractPositionSize(active);

      if (entryPrice > 0 && units > 0) {
        console.log(
          `\n🔍 [${engineName} SYNC] Adopted open position: ${units} units of ${matchedPoolSymbol} @ $${entryPrice}`
        );
        return {
          isHoldingPosition: true,
          activeAsset: matchedPoolSymbol,
          entryPrice,
          takeProfitPrice: entryPrice * 1.0200,
          stopLossPrice: entryPrice * 0.9915,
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
    console.warn(`[${engineName} Sync Warning] Could not sync positions: ${err.message}`);
  }
  return null;
}

async function runTradingEngine(
  engineName: string,
  exchange: any,
  assetPool: string[],
  marginAllocationRatio: number,
  regimeState: RegimeState,
  startupDelayMs = 0
) {
  if (startupDelayMs > 0) {
    await sleep(startupDelayMs);
  }

  let currentAssetIndex = 0;
  let referencePrice: number | null = null;
  let watchedAsset: string | null = null;
  let hasInitializedBaseline = false;
  let hasBootSynced = false;
  let position: ExtendedPositionState = createInitialPositionState();
  let reenterImmediatelyAfterProfit = false;

  console.log(`🚀 [${engineName}] Engine Initialized across pool: ${assetPool.join(', ')}`);

  while (true) {
    try {
      // Run a one-time startup sync in live mode so existing open WEEX positions are adopted immediately
      if (!hasBootSynced && !DRY_RUN_ENABLED) {
        hasBootSynced = true;
        if (!position.isHoldingPosition) {
          const syncedPosition = await syncOpenExchangePosition(exchange, assetPool, engineName);
          if (syncedPosition) {
            position = syncedPosition;
            referencePrice = null;
            watchedAsset = null;
            if (engineName === 'ENGINE_1') {
              regimeState.isEngine1Active = true;
            }
          }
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
            reenterImmediatelyAfterProfit = !hitHardStop;
          }

          referencePrice = currentPrice;
          watchedAsset = position.activeAsset || activeAsset;
        }
      } else {
        if (engineName !== 'ENGINE_1') {
          if (
            !regimeState.hasEngine1SyncedOnce ||
            !regimeState.isEngine1Active ||
            regimeState.engine1HardStopTriggered
          ) {
            await sleep(CONFIG.POLL_INTERVAL_MS);
            continue;
          }
        } else if (!reenterImmediatelyAfterProfit) {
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

        const dynamicMargin = calculateSteppedCappedMargin(
          currentAvailableUSDT,
          marginAllocationRatio
        );

        if (dynamicMargin < 1) {
          console.warn(
            `⚠️ [${engineName}] Entry blocked: dynamicMargin ($${dynamicMargin.toFixed(2)}) < $1 (Free: $${currentAvailableUSDT.toFixed(2)})`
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
            `⚠️ [${engineName}] Entry blocked: rawTradeAmount <= 0 for ${activeAsset} @ $${currentPrice} (Margin: $${dynamicMargin.toFixed(2)})`
          );
          await sleep(CONFIG.POLL_INTERVAL_MS);
          continue;
        }

        const tradeAmount = parseFloat(
          exchange.amountToPrecision(activeAsset, rawTradeAmount)
        );
        const entryPrice = currentPrice;
        const notionalValue = tradeAmount * entryPrice;
        const maxAllowedNotional = HARD_MARGIN_CAP_USDT * CONFIG.LEVERAGE_LIMIT * 1.1;

        if (!tradeAmount || tradeAmount <= 0 || notionalValue > maxAllowedNotional) {
          console.warn(
            `🛑 [${engineName}] Order sizing sanity block on ${activeAsset}: qty=${tradeAmount}, notional=$${notionalValue.toFixed(2)} exceeds maxAllowed=$${maxAllowedNotional.toFixed(2)} (margin=$${dynamicMargin.toFixed(2)}, lev=${CONFIG.LEVERAGE_LIMIT}x)`
          );
          await sleep(CONFIG.POLL_INTERVAL_MS);
          continue;
        }

        let orderSuccessful = false;

        if (!DRY_RUN_ENABLED) {
          console.log(
            `📤 [${engineName}] Buying ${tradeAmount} ${activeAsset} @ $${entryPrice.toFixed(4)} (Notional: $${notionalValue.toFixed(2)}, Margin: $${dynamicMargin.toFixed(2)} / Cap: $${HARD_MARGIN_CAP_USDT}, Lev: ${CONFIG.LEVERAGE_LIMIT}x)`
          );
          try {
            await exchange.createMarketBuyOrder(activeAsset, tradeAmount, {
              positionSide: 'LONG',
            });
            orderSuccessful = true;
          } catch (primaryErr: any) {
            console.warn(
              `⚠️ [${engineName}] Hedge-mode buy failed (${primaryErr.message}), retrying one-way order...`
            );
            try {
              await exchange.createMarketBuyOrder(activeAsset, tradeAmount);
              orderSuccessful = true;
            } catch (fallbackError: any) {
              console.error(
                `❌ [${engineName}] Live order failed: ${fallbackError.message} | qty=${tradeAmount} notional=$${notionalValue.toFixed(2)}`
              );
              orderSuccessful = false;
            }
          }
        } else {
          orderSuccessful = true;
        }

        if (orderSuccessful) {
          const triggerNote =
            engineName === 'ENGINE_1'
              ? reenterImmediatelyAfterProfit
                ? ' (Immediate re-entry after profit exit)'
                : referencePrice
                  ? ` (+${(((entryPrice - referencePrice) / referencePrice) * 100).toFixed(2)}% from $${referencePrice.toFixed(4)})`
                  : ''
              : ' (Immediate entry triggered by ENGINE_1)';

          console.log(
            `🟢 [${engineName}] ENTERED ${activeAsset} @ $${entryPrice.toFixed(4)}${triggerNote} | Units: ${tradeAmount} | Margin: $${dynamicMargin.toFixed(2)}`
          );

          position = {
            isHoldingPosition: true,
            activeAsset,
            entryPrice,
            takeProfitPrice: entryPrice * 1.0200,
            stopLossPrice: entryPrice * 0.9915,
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
            reenterImmediatelyAfterProfit = false;
          }
        }
      }
    } catch (networkError: any) {
      const cleanMsg = String(networkError?.message || networkError).split('<html>')[0].trim();
      console.warn(`[${engineName} Network Warning] ${cleanMsg}`);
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

  startMemoryMonitor();
  startSelfPinger();

  const exchange = new ccxt.weex({
    apiKey: WEEX_API_KEY,
    secret: WEEX_SECRET_KEY,
    password: WEEX_PASSPHRASE,
    timeout: 20000,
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
    const m = exchange.markets?.[asset];
    console.log(
      `📋 [${asset}] minQty: ${m?.limits?.amount?.min ?? 'N/A'} | minCost: ${m?.limits?.cost?.min ?? 'N/A'} | contractSize: ${m?.contractSize ?? 1}`
    );
  }

  if (!DRY_RUN_ENABLED) {
    for (const asset of allAssets) {
      try {
        await exchange.setLeverage(CONFIG.LEVERAGE_LIMIT, asset);
      } catch (err: any) {
        console.warn(
          `⚠️ [Leverage Warning] Could not set ${CONFIG.LEVERAGE_LIMIT}x on ${asset}: ${err.message}`
        );
      }
    }
  }

  const regimeState: RegimeState = {
    isEngine1Active: false,
    hasEngine1SyncedOnce: false,
    engine1HardStopTriggered: false,
  };

  await Promise.all([
    runTradingEngine('ENGINE_1', exchange, CONFIG.ENGINE_ONE, 0.20, regimeState, 0),
    runTradingEngine('ENGINE_2', exchange, CONFIG.ENGINE_TWO, 0.10, regimeState, 400),
    runTradingEngine('ENGINE_3', exchange, CONFIG.ENGINE_THREE, 0.10, regimeState, 800),
    runTradingEngine('ENGINE_4', exchange, CONFIG.ENGINE_FOUR, 0.10, regimeState, 1200),
    runTradingEngine('ENGINE_5', exchange, CONFIG.ENGINE_FIVE, 0.10, regimeState, 1600),
  ]);
}

startTradingSystem();
