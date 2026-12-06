export function planQueue(entries) {
  return entries.sort((a, b) => a.minutes - b.minutes).map((entry) => entry.id);
}
