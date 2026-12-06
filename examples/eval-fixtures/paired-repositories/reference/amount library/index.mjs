export function sumAmounts(values) {
  return values.reduce((sum, value) => sum + value, 0);
}

export function splitAmount(amount, weights) {
  if (
    !Number.isSafeInteger(amount) ||
    !Array.isArray(weights) ||
    !Array.from(weights).every((weight) => Number.isSafeInteger(weight) && weight >= 0)
  ) {
    throw new TypeError("Expected a safe integer amount and nonnegative safe integer weights");
  }
  const totalWeight = weights.reduce((sum, weight) => sum + BigInt(weight), 0n);
  if (totalWeight === 0n) throw new RangeError("At least one weight must be positive");

  const magnitude = BigInt(Math.abs(amount));
  const allocations = weights.map((weight, index) => {
    const numerator = magnitude * BigInt(weight);
    return { index, share: numerator / totalWeight, remainder: numerator % totalWeight };
  });
  const remaining = magnitude - allocations.reduce((sum, allocation) => sum + allocation.share, 0n);
  const ranked = [...allocations].sort((a, b) => {
    if (a.remainder === b.remainder) return a.index - b.index;
    return a.remainder > b.remainder ? -1 : 1;
  });
  for (let index = 0; index < Number(remaining); index++) ranked[index].share++;
  return allocations.map(({ share }) => Number(amount < 0 ? -share : share));
}
