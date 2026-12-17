export const DEFAULT_POLL_MS = 300_000;
export function normalizePollInterval(value) {
  const interval = Number(value);
  return [120_000, 300_000].includes(interval) ? interval : DEFAULT_POLL_MS;
}
