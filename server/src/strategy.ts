import { CONFIG } from './config';

export function calculateDynamicAmount(
  exchange: any,
  asset: string,
  currentPrice: number,
  targetMarginUSD: number,
  leverage: number
): number {
  if (!currentPrice || currentPrice <= 0 || !targetMarginUSD || targetMarginUSD <= 0) {
    return 0;
  }

  const effectiveLeverage = leverage > 0 ? leverage : 1;
  const totalBuyingPower = targetMarginUSD * effectiveLeverage;
  const rawTokenAmount = totalBuyingPower / currentPrice;

  if (!Number.isFinite(rawTokenAmount) || rawTokenAmount <= 0) {
    return 0;
  }

  const market = exchange?.markets?.[asset];
  const baseSymbol = asset.split('/')[0];
  const assetRule = CONFIG.ASSET_RULES?.[baseSymbol] || CONFIG.ASSET_RULES?.['DEFAULT'];
  const minExchangeLot = Number(market?.limits?.amount?.min) || 0;
  const minLot = Math.max(assetRule?.minLot || 0, minExchangeLot);

  let finalAmount = rawTokenAmount;

  if (assetRule?.integerOnly) {
    finalAmount = Math.floor(finalAmount);
  } else if (exchange?.amountToPrecision) {
    const precisionAmountStr = exchange.amountToPrecision(asset, finalAmount);
    const parsed = parseFloat(precisionAmountStr);
    if (Number.isFinite(parsed) && parsed > 0) {
      finalAmount = parsed;
    } else if (minLot > 0 && rawTokenAmount >= minLot) {
      finalAmount = minLot;
    } else {
      finalAmount = rawTokenAmount;
    }
  }

  if (finalAmount <= 0 || (minLot > 0 && finalAmount < minLot)) {
    return 0;
  }

  return finalAmount;
}
