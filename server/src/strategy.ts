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

  if (exchange?.amountToPrecision) {
    const precisionAmountStr = exchange.amountToPrecision(asset, rawTokenAmount);
    const parsed = parseFloat(precisionAmountStr);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  return rawTokenAmount;
}
