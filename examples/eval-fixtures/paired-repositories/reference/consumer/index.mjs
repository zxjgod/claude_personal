import { splitAmount, sumAmounts } from "../amount library/index.mjs";

export function adjustmentTotal(lines) {
  return sumAmounts(lines.map((line) => line.amount));
}

export function buildAdjustment(amount, warehouses) {
  const allocations = splitAmount(
    amount,
    warehouses.map((warehouse) => warehouse.weight),
  );
  return warehouses.map((warehouse, index) => ({ id: warehouse.id, amount: allocations[index] }));
}
