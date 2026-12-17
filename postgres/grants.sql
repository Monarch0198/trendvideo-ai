-- Run as the schema owner after migration. Provision tv_runtime separately
-- with LOGIN, no elevated privileges or inherited memberships.
BEGIN;
GRANT USAGE ON SCHEMA trendvideo TO tv_runtime;
GRANT SELECT ON ALL TABLES IN SCHEMA trendvideo TO tv_runtime;
GRANT INSERT ON trendvideo.users,trendvideo.order_access_tokens,
  trendvideo.order_consents,trendvideo.payment_events TO tv_runtime;
GRANT INSERT,UPDATE ON trendvideo.orders,trendvideo.mm_tasks,
  trendvideo.mixmedia_holds,trendvideo.monitor_events,trendvideo.mm_pause TO tv_runtime;
GRANT UPDATE ON trendvideo.mixmedia_state TO tv_runtime;
GRANT INSERT,DELETE ON trendvideo.mm_slots,trendvideo.support_attempts TO tv_runtime;
GRANT INSERT,UPDATE,DELETE ON trendvideo.mm_queue TO tv_runtime;
GRANT INSERT ON trendvideo.mm_parts TO tv_runtime;
COMMIT;
