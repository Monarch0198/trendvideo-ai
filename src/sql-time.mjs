// Legacy D1 columns have INTEGER affinity, but older Workers write UTC
// datetime() strings. Compare seconds on both sides. Unsupported values
// produce NULL, so neither access nor manual reconciliation is granted.
const timestamps = new Set([
  'expires_at', 'a.expires_at', 'updated_at', 'submission_started_at', 'generation_started_at'
]);

export function epochSeconds(column) {
  if (!timestamps.has(column)) throw new Error('Unknown timestamp column');
  return `(CASE typeof(${column})
    WHEN 'integer' THEN unixepoch(${column}, 'unixepoch')
    WHEN 'text' THEN CASE WHEN ${column} GLOB '????-??-??[ T]??:??:??*'
      THEN unixepoch(${column}) END
  END)`;
}
