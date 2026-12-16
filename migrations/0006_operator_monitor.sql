-- Durable, private operator events; no historical backfill.
CREATE TABLE monitor_events (
 event_key TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('sale','failed','completed','daily','stuck','command')),
 order_id TEXT, at_s INTEGER NOT NULL DEFAULT (unixepoch()),
 amount_k INTEGER, cost_u INTEGER, report_day TEXT, command TEXT,
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','sent','uncertain')),
 owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0, message_id INTEGER
);
-- statement
CREATE INDEX monitor_pending ON monitor_events(state,at_s);
-- statement
CREATE TRIGGER monitor_sale AFTER UPDATE OF status ON orders
WHEN OLD.status='created' AND NEW.status='paid' AND NEW.payment_provider='robokassa'
BEGIN
 INSERT OR IGNORE INTO monitor_events(event_key,kind,order_id,amount_k,cost_u)
 VALUES('sale:'||NEW.id,'sale',NEW.id,NEW.amount_kopecks,
 (SELECT cost_u FROM mixmedia_costs WHERE id=NEW.id));
END;
-- statement
CREATE TRIGGER monitor_result AFTER UPDATE OF status ON orders
WHEN OLD.status='generating' AND NEW.status IN ('failed','completed')
 AND NEW.payment_provider='robokassa' AND NEW.generation_task_id IS NOT NULL
BEGIN
 INSERT OR IGNORE INTO monitor_events(event_key,kind,order_id,cost_u)
 VALUES(NEW.status||':'||NEW.generation_task_id,NEW.status,NEW.id,
 (SELECT cost_u FROM mixmedia_costs WHERE id=NEW.id));
END;
