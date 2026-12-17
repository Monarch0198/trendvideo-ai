-- Durable, private operator events; no historical backfill.
CREATE TABLE monitor_events (
 event_key TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('sale','failed','completed','daily','stuck','command')),
 order_id TEXT, at_s BIGINT NOT NULL DEFAULT (unixepoch()),
 amount_k BIGINT, cost_u BIGINT, report_day TEXT, command TEXT,
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','sent','uncertain')),
 owner TEXT, lease_until BIGINT NOT NULL DEFAULT 0, message_id BIGINT
);
CREATE INDEX monitor_pending ON monitor_events(state,at_s);

CREATE FUNCTION tv_monitor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status='paid' THEN
    INSERT INTO monitor_events(event_key,kind,order_id,amount_k,cost_u)
      VALUES('sale:'||NEW.id,'sale',NEW.id,NEW.amount_kopecks,
        (SELECT cost_u FROM mixmedia_costs WHERE id=NEW.id))
      ON CONFLICT(event_key) DO NOTHING;
  ELSE
    INSERT INTO monitor_events(event_key,kind,order_id,cost_u)
      VALUES(NEW.status||':'||NEW.generation_task_id,NEW.status,NEW.id,
        (SELECT cost_u FROM mixmedia_costs WHERE id=NEW.id))
      ON CONFLICT(event_key) DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER monitor_sale AFTER UPDATE OF status ON orders FOR EACH ROW
  WHEN (OLD.status='created' AND NEW.status='paid' AND NEW.payment_provider='robokassa')
  EXECUTE FUNCTION tv_monitor();
CREATE TRIGGER monitor_result AFTER UPDATE OF status ON orders FOR EACH ROW
  WHEN (OLD.status='generating' AND NEW.status IN ('failed','completed')
    AND NEW.payment_provider='robokassa' AND NEW.generation_task_id IS NOT NULL)
  EXECUTE FUNCTION tv_monitor();
