import { PositionState } from './types';
import { CONFIG } from './config';
import { logAIDecision, ExecutionRecord } from './utils/logger';

export interface ExtendedPositionState extends PositionState {
  hasTakenPartialProfit?: boolean;
  highestPriceSinceEntry?: number;
  lastExitReason?: string;
  tierTargetLocked?: boolean;
  lockedProfitPct?: number;
}

function formatDuration(ms: number): string {
  if (ms <= 0) return '0m 0s';
  const seconds = Math.floor((ms / 1000) % 60);
  const minutes = Math.floor((ms / (1000 * 60)) % 60);
  const hours = Math.floor(ms / (1000 * 60 * 60));

  return hours > 0 ? `${hours}h ${minutes}m ${seconds}s` : `${minutes}m ${seconds}s`;
}

export function createInitialPositionState(): ExtendedPositionState {
  return {
    isHoldingPosition: false,
    activeAsset: '',
    entryPrice: 0,
    takeProfitPrice: 0,
    stopLossPrice: 0,
    tradeAmountUnits: 0,
    entryTime: 0,
    hasTakenPartialProfit: false,
    highestPriceSinceEntry: 0,
    lastExitReason: undefined,
    tierTargetLocked: false,
    lockedProfitPct: 0,
  };
}

export async function processActivePosition(
  exchange: any,
  position: ExtendedPositionState,
  currentPrice: number,
  _io?: any,
  engineName?: string
): Promise<ExtendedPositionState> {
  const {
    activeAsset,
    stopLossPrice,
    tradeAmountUnits,
    entryTime,
    entryPrice,
    hasTakenPartialProfit = false,
    highestPriceSinceEntry = 0,
    tierTargetLocked = false,
    lockedProfitPct = 0,
  } = position;

  const cleanAsset = activeAsset.split(':')[0];
  const elapsedTimeMs = Date.now() - entryTime;
  const timeHeldFormatted = formatDuration(elapsedTimeMs);
  const priceChangePct = ((currentPrice - entryPrice) / entryPrice) * 100;
  const approxRoePct = priceChangePct * (CONFIG.LEVERAGE_LIMIT || 1);

  const currentHighestPrice = Math.max(highestPriceSinceEntry, currentPrice, entryPrice);
  const peakPriceChangePct = ((currentHighestPrice - entryPrice) / entryPrice) * 100;

  console.log(
    `[TRADE ACTIVE: ${cleanAsset}] Price: $${currentPrice} | Peak: +${peakPriceChangePct.toFixed(2)}% | ` +
    `SL/TS: $${stopLossPrice.toFixed(4)} | PnL: ${priceChangePct.toFixed(2)}% (~${approxRoePct.toFixed(1)}% ROE) | Held: ${timeHeldFormatted}`
  );

  let updatedStopLoss = stopLossPrice;
  let updatedTierTargetLocked = tierTargetLocked;
  let updatedLockedProfitPct = lockedProfitPct;

  // 1. HARD CUT / HARD STOP LOSS CHECK (-0.85% price ≈ -25.5% ROE at 30x before fees)
  const hardStopPriceTrigger =
    stopLossPrice > 0 && stopLossPrice < entryPrice ? stopLossPrice : entryPrice * 0.9915;

  if (currentPrice <= hardStopPriceTrigger || priceChangePct <= -0.85) {
    const slReason = engineName === 'ENGINE_1' ? 'ENGINE_1_MINUS_1_PCT_CUT' : 'HARD_STOP_LOSS_HIT';
    console.log(
      `\n🛑 🚨 [HARD STOP LOSS] ${cleanAsset} hit hard stop (${priceChangePct.toFixed(2)}% / $${currentPrice}). Executing immediate exit!`
    );

    const soldSuccessfully = await executeSell(
      exchange,
      activeAsset,
      tradeAmountUnits,
      currentPrice,
      slReason
    );
    if (!soldSuccessfully) return position;

    const resetState = createInitialPositionState();
    resetState.lastExitReason = slReason;
    return resetState;
  }

  // 2. DYNAMIC STEP-UP PROFIT LOCKS (Scaling from +0.50%)
  if (!hasTakenPartialProfit && peakPriceChangePct >= 0.50) {
    const stepCount = Math.floor((peakPriceChangePct - 0.50) / 0.20);
    const targetLockPct = 0.30 + stepCount * 0.20;

    if (targetLockPct > updatedLockedProfitPct) {
      const calculatedSL = entryPrice * (1 + targetLockPct / 100);

      if (calculatedSL > updatedStopLoss && currentPrice > calculatedSL) {
        updatedStopLoss = calculatedSL;
        updatedLockedProfitPct = targetLockPct;
        updatedTierTargetLocked = true;

        console.log(
          `\n🔒 [STEP-UP LOCK] Peak hit +${peakPriceChangePct.toFixed(2)}%! Lock level adjusted: ` +
          `SL moved to +${targetLockPct.toFixed(2)}% ($${calculatedSL.toFixed(4)}).`
        );
      }
    }
  }

  // 3. PARTIAL TAKE PROFIT (+2.00% Move -> Sell 50% & Enable Trailing)
  const partialTpPrice = entryPrice * 1.0200;

  if (!hasTakenPartialProfit && currentPrice >= partialTpPrice) {
    const rawHalfUnits = tradeAmountUnits / 2;
    const halfUnits =
      exchange?.amountToPrecision && !CONFIG.DRY_RUN
        ? parseFloat(exchange.amountToPrecision(activeAsset, rawHalfUnits))
        : rawHalfUnits;

    if (halfUnits > 0 && halfUnits < tradeAmountUnits) {
      console.log(
        `\n🎯 [PARTIAL TP HIT] Partial TP (+2.00% Gain) Hit! Executing 50% sale of ${cleanAsset} ` +
        `at $${currentPrice}. Moving SL to breakeven.`
      );

      const soldSuccessfully = await executeSell(
        exchange,
        activeAsset,
        halfUnits,
        currentPrice,
        'PARTIAL_TP_50_PERCENT'
      );

      if (soldSuccessfully) {
        const remainingUnits = parseFloat((tradeAmountUnits - halfUnits).toFixed(8));
        const nextStopLoss = Math.max(updatedStopLoss, entryPrice);

        return {
          ...position,
          tradeAmountUnits: remainingUnits,
          stopLossPrice: nextStopLoss,
          hasTakenPartialProfit: true,
          highestPriceSinceEntry: currentHighestPrice,
          tierTargetLocked: updatedTierTargetLocked,
          lockedProfitPct: updatedLockedProfitPct,
          lastExitReason: 'PARTIAL_TP_50_PERCENT',
        };
      }
    }
  }

  // 4. DYNAMIC TRAILING STOP ADJUSTMENT (After Partial TP)
  if (hasTakenPartialProfit) {
    const TRAILING_DISTANCE = 0.005; // 0.50% trailing distance
    const calculatedTrailingStop = currentHighestPrice * (1 - TRAILING_DISTANCE);

    if (calculatedTrailingStop > updatedStopLoss) {
      updatedStopLoss = calculatedTrailingStop;
      console.log(
        `📈 [TRAILING STOP UPDATED] Trailing stop updated to $${updatedStopLoss.toFixed(4)} ` +
        `following peak of $${currentHighestPrice.toFixed(4)}.`
      );
    }
  }

  // 5. TRAILING / STEP-UP LOCKED PROFIT EXIT EXECUTION
  if (updatedStopLoss > 0 && currentPrice <= updatedStopLoss) {
    let slReason = 'TRAILING_STOP_HIT';

    if (updatedTierTargetLocked) {
      slReason = `STEP_UP_LOCKED_PROFIT_HIT_${updatedLockedProfitPct.toFixed(2).replace('.', '_')}_PCT`;
    }

    console.log(
      `\n🛑 [POSITION EXIT] Closing position on ${cleanAsset} via ${slReason} at $${currentPrice}.`
    );

    const soldSuccessfully = await executeSell(
      exchange,
      activeAsset,
      tradeAmountUnits,
      currentPrice,
      slReason
    );
    if (!soldSuccessfully) return position;

    const resetState = createInitialPositionState();
    resetState.lastExitReason = slReason;
    return resetState;
  }

  return {
    ...position,
    stopLossPrice: updatedStopLoss,
    highestPriceSinceEntry: currentHighestPrice,
    tierTargetLocked: updatedTierTargetLocked,
    lockedProfitPct: updatedLockedProfitPct,
  };
}

function createExecutionRecord(
  mode: string,
  asset: string,
  action: string,
  executionPrice: number,
  status: string
): ExecutionRecord {
  return {
    mode,
    asset,
    action,
    executionPrice,
    status,
  };
}

export async function executeSell(
  exchange: any,
  asset: string,
  rawUnits: number,
  executionPrice: number,
  reason: string
): Promise<boolean> {
  const mode = CONFIG.DRY_RUN ? 'DRY_RUN' : 'LIVE';

  if (CONFIG.DRY_RUN) {
    console.log(`🧪 [DRY_RUN] Simulated sell of ${rawUnits} units of ${asset}. Reason: ${reason}`);
    logAIDecision(
      reason,
      `Simulated exit for ${asset} (${rawUnits} units)`,
      createExecutionRecord(mode, asset, 'SELL', executionPrice, 'SIMULATED_SUCCESS')
    );
    return true;
  }

  try {
    if (!exchange.markets || Object.keys(exchange.markets).length === 0) {
      await exchange.loadMarkets();
    }

    const market = exchange.market(asset);
    const precisionString = exchange.amountToPrecision(asset, rawUnits);
    const validUnits = parseFloat(precisionString);
    const minAmount = market.limits?.amount?.min || 0;

    if (!validUnits || validUnits <= 0 || (minAmount > 0 && validUnits < minAmount)) {
      console.warn(
        `⚠️ [QUANTITY CHECK] Sell amount (${validUnits}) for ${asset} is below minimum (${minAmount}). Skipping order.`
      );
      return false;
    }

    console.log(`📡 [SENDING ORDER] Selling ${validUnits} units of ${asset} (Requested: ${rawUnits})`);

    try {
      await exchange.createMarketSellOrder(asset, validUnits, {
        reduceOnly: true,
        positionSide: 'LONG',
      });
    } catch (_hedgeModeErr: any) {
      try {
        await exchange.createMarketSellOrder(asset, validUnits, {
          reduceOnly: true,
        });
      } catch (_reduceOnlyErr: any) {
        await exchange.createMarketSellOrder(asset, validUnits);
      }
    }

    console.log(`✅ [LIVE SELL SUCCESS] Executed ${validUnits} units on ${asset}. Exit Reason: ${reason}`);
    logAIDecision(
      reason,
      `Executed sell for ${asset} (${validUnits} units)`,
      createExecutionRecord(mode, asset, 'SELL', executionPrice, 'FILLED')
    );
    return true;
  } catch (exitError: any) {
    console.error(`❌ Critical: Failed to execute sell order on ${asset}: ${exitError.message}`);
    logAIDecision(
      'SELL_ORDER_FAILED',
      `Failed sell attempt on ${asset}: ${exitError.message}`,
      createExecutionRecord(mode, asset, 'SELL', executionPrice, 'FAILED')
    );
    return false;
  }
}
