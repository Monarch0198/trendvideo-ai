# Operator Telegram monitor
Draft, disabled by default. Apply migration 0006 only after review. No production changes.
Set TELEGRAM_MONITOR_ENABLED=true only after migration and private chat verification.
Use worker secrets TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID; never commit them.
Set MONITOR_FEE_PERCENT and MONITOR_TAX_PERCENT to confirmed decimal percentages.
Uses MIXMEDIA_USD_RUB. Estimates are planned payment-cohort costs, not actual settled profits;
refunds, retries, actual FX, other expenses and tax adjustments are not reconciled.
Daily report: previous Moscow calendar day, first successful scheduled tick at or after 09:00.
No historical backfill or missed-day catchup. First report may cover a partial day.
Existing balance warnings remain independent. Completed events are recorded for reporting only.
Ambiguous Telegram delivery is quarantined as uncertain; inspect manually, never auto replay.
Explicit provider rejections are also quarantined in this conservative first version.
Monitor events are retained for audit; retention policy, operator commands, stuck-job alerts,
actual cost/refund reconciliation and operator review tooling remain follow-up work.
Test migrations, concurrent claims, duplicate callbacks, failed delivery, report boundaries,
test-order exclusion, disabled flag, and D1 integration before enabling.
